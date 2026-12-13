'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const multiAgent = require('../src/agent/multiAgent');

test('multi-agent preparation only runs for complex project tasks without images', () => {
  assert.equal(multiAgent.shouldUseMultiAgent('Refactor the authentication flow', '/tmp/project'), true);
  assert.equal(multiAgent.shouldUseMultiAgent('what time is it?', '/tmp/project'), false);
  assert.equal(multiAgent.shouldUseMultiAgent('Refactor the authentication flow', null), false);
  assert.equal(multiAgent.shouldUseMultiAgent('Refactor the authentication flow', '/tmp/project', [{ data: 'abc' }]), false);
});

test('Explorer only dispatches its local read-only allowlist and combines findings with the plan', async (t) => {
  const projectFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-multi-agent-'));
  t.after(() => fs.rmSync(projectFolder, { recursive: true, force: true }));
  fs.writeFileSync(path.join(projectFolder, 'app.js'), 'module.exports = "safe";\n');

  const statuses = [];
  const calls = [];
  const clients = [];
  const prepared = await multiAgent.runMultiAgentPreparation({
    model: 'test-model',
    provider: 'openai',
    projectFolder,
    userMessage: 'Refactor the app module and verify the current behavior',
    onStatus: (status) => statuses.push(status),
    createClient: (role) => {
      const client = {
        async chat(_model, messages, _onChunk, opts = {}) {
          calls.push({ role, messages, opts });
          if (role === 'planner') return { text: '1. Inspect the module.\n2. Refactor safely.' };
          if (calls.filter((call) => call.role === 'explorer').length === 1) {
            assert.deepEqual(opts.tools.map((tool) => tool.function.name), ['read_file', 'list_directory', 'search_files']);
            return {
              text: '',
              toolCalls: [
                { id: 'denied', function: { name: 'run_command', arguments: '{"command":"touch /tmp/should-not-run"}' } },
                { id: 'read', function: { name: 'read_file', arguments: JSON.stringify({ path: 'app.js' }) } },
              ],
            };
          }
          assert.match(messages.at(-2).content, /module\.exports = "safe"/);
          assert.match(messages.at(-1).content, /Denied worker tool requests: run_command/);
          assert.equal(
            messages.some((message) => message.tool_calls?.some((toolCall) => toolCall.function.name === 'run_command')),
            false,
            'disallowed native tool calls must not enter the provider conversation',
          );
          return { text: 'app.js currently exports the safe module value.' };
        },
      };
      clients.push({ role, client });
      return client;
    },
  });

  assert.equal(clients.length, 2);
  assert.notEqual(clients[0].client, clients[1].client, 'each worker must own its client instance');
  assert.match(prepared.context, /Planner:/);
  assert.match(prepared.context, /Explorer \(read-only\):/);
  assert.match(prepared.context, /app\.js currently exports/);
  assert.ok(statuses.some((status) => /Planner/.test(status)));
  assert.ok(statuses.some((status) => /Explorer/.test(status)));
  assert.equal(fs.existsSync('/tmp/should-not-run'), false);
});

test('multi-agent workers are started concurrently and cancellation discards their context', async () => {
  let active = 0;
  let maxActive = 0;
  let cancelled = false;
  const clients = [];
  const preparedPromise = multiAgent.runMultiAgentPreparation({
    model: 'test-model',
    provider: 'openai',
    projectFolder: '/tmp/project',
    userMessage: 'Complete the multi-step project task',
    isCancelled: () => cancelled,
    createClient: (role) => {
      const client = {
        async chat() {
          active++;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 20);
            client.abort = () => {
              clearTimeout(timer);
              reject(new Error('Request aborted'));
            };
          }).finally(() => { active--; });
          return { text: `${role} result` };
        },
        abort() {},
      };
      clients.push(client);
      return client;
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  cancelled = true;
  clients.forEach((client) => client.abort());
  const prepared = await preparedPromise;

  assert.equal(maxActive, 2, 'planner and explorer run together, with no unbounded fan-out');
  assert.equal(prepared.cancelled, true);
  assert.equal(prepared.context, '');
});

test('multi-agent preparation caps the whole app at two concurrent workers', async () => {
  let releaseWorkers;
  const gate = new Promise((resolve) => { releaseWorkers = resolve; });
  let firstRunClients = 0;
  const firstRun = multiAgent.runMultiAgentPreparation({
    model: 'test-model',
    provider: 'openai',
    projectFolder: '/tmp/project-a',
    userMessage: 'Refactor project A',
    createClient: () => {
      firstRunClients++;
      return { chat: async () => { await gate; return { text: 'worker result' }; }, abort() {} };
    },
  });

  await new Promise((resolve) => setTimeout(resolve, 5));
  let secondRunClients = 0;
  const secondRun = await multiAgent.runMultiAgentPreparation({
    model: 'test-model',
    provider: 'openai',
    projectFolder: '/tmp/project-b',
    userMessage: 'Audit project B',
    createClient: () => {
      secondRunClients++;
      return { chat: async () => ({ text: 'should not run' }), abort() {} };
    },
  });

  assert.equal(firstRunClients, 2);
  assert.equal(secondRunClients, 0);
  assert.equal(secondRun.skipped, true);
  releaseWorkers();
  await firstRun;
});

test('the read-only worker dispatcher rejects any tool outside its allowlist', async () => {
  const result = await multiAgent.executeReadOnlyTool('write_plan', { steps: [{ text: 'injected', status: 'pending' }] }, '/tmp/project');
  assert.match(result, /Denied/);
});
