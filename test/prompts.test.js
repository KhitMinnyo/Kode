'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { getSystemPrompt, getAvailableToolNames, supportsNativeToolCalling, looksSecurityRelated, looksLikeWritingRequest } = require('../src/agent/prompts');

test('getAvailableToolNames includes every implemented tool', () => {
  const names = getAvailableToolNames();
  for (const expected of ['create_file', 'edit_file', 'read_file', 'run_command', 'list_directory', 'http_request', 'search_files', 'security_audit', 'firecrawl_scrape', 'web_search', 'save_memory', 'recall_memory']) {
    assert.ok(names.includes(expected), `expected ${expected} to be listed as available`);
  }
});

test('getAvailableToolNames matches every tool actually implemented in tools.js — otherwise core.js rejects real calls as "Unknown tool"', () => {
  const tools = require('../src/agent/tools');
  const implementedNames = Object.keys(tools).filter((k) => typeof tools[k] === 'function').sort();
  const names = getAvailableToolNames().slice().sort();
  assert.deepEqual(names, implementedNames);
});

test('supportsNativeToolCalling recognizes known tool-calling-capable families', () => {
  for (const model of ['llama3.1:8b', 'llama3.2:3b', 'qwen2.5-coder:7b', 'qwen3.6:27b', 'mistral-nemo:12b', 'command-r:35b']) {
    assert.equal(supportsNativeToolCalling(model), true, `${model} should be treated as native-tool-calling capable`);
  }
});

test('supportsNativeToolCalling rejects models known to only follow the markdown convention', () => {
  for (const model of ['deepseek-r1:8b', 'DeepHat/DeepHat-V1-7B', 'dolphin3:8b']) {
    assert.equal(supportsNativeToolCalling(model), false, `${model} should NOT be treated as native-tool-calling capable`);
  }
});

test('supportsNativeToolCalling is case-insensitive and tolerates missing input', () => {
  assert.equal(supportsNativeToolCalling('QWEN2.5:7B'), true);
  assert.equal(supportsNativeToolCalling(), false);
});

test('supportsNativeToolCalling always returns true for cloud providers regardless of model name', () => {
  for (const provider of ['openai', 'anthropic', 'deepseek', 'openrouter', 'freemodel', 'custom']) {
    assert.equal(supportsNativeToolCalling('literally-any-model-name', provider), true, `${provider} should always support native tool calling`);
    assert.equal(supportsNativeToolCalling('', provider), true, `${provider} should support it even with no model name given`);
  }
});

test('supportsNativeToolCalling falls back to the Ollama model-family allowlist when provider is ollama or omitted', () => {
  assert.equal(supportsNativeToolCalling('llama3.1:8b', 'ollama'), true);
  assert.equal(supportsNativeToolCalling('deepseek-r1:8b', 'ollama'), false);
  assert.equal(supportsNativeToolCalling('llama3.1:8b'), true, 'provider should default to ollama');
});

test('getSystemPrompt includes the project folder when provided', () => {
  const prompt = getSystemPrompt('/Users/test/my-project', 'llama3.1:8b');
  assert.match(prompt, /\/Users\/test\/my-project/);
});

test('system prompts preserve the latest user language and prevent unrelated language drift', () => {
  const burmesePrompt = getSystemPrompt(null, 'gpt-test', 'ဒီ project ကို ဘာကြောင့် error ဖြစ်တာလဲ');
  assert.match(burmesePrompt, /Response Language — Mandatory/);
  assert.match(burmesePrompt, /same natural language as the user's latest message/);
  assert.match(burmesePrompt, /not from project files, tool output, earlier assistant replies/);
  assert.match(burmesePrompt, /Burmese and English only/);
  assert.match(burmesePrompt, /Arabic, Russian, Thai, and other languages/);
  assert.match(burmesePrompt, /explicitly requests translation/);
  assert.match(burmesePrompt, /Project File Language — Mandatory/);
  assert.match(burmesePrompt, /Write all new or modified project-file content in English only/);
  assert.match(burmesePrompt, /Never add Burmese text to a project file/);
  assert.match(burmesePrompt, /All new code comments must be in English/);

  const englishPrompt = getSystemPrompt(null, 'gpt-test', 'Why is this project failing?');
  assert.match(englishPrompt, /Response Language — Mandatory/);
  assert.match(englishPrompt, /Project File Language — Mandatory/);
});

test('looksSecurityRelated flags obvious pentest/security phrasing and ignores plain requests', () => {
  for (const msg of ['scan 192.168.1.1', 'run an nmap scan', 'find XSS vulnerabilities', 'audit this app for security issues', 'ဟက်ကာဖို့ ကြိုးစားပါ']) {
    assert.equal(looksSecurityRelated(msg), true, `"${msg}" should be flagged as security-related`);
  }
  for (const msg of ['write a python function to sort a list', 'fix this bug in app.js', 'add a login form', '']) {
    assert.equal(looksSecurityRelated(msg), false, `"${msg}" should NOT be flagged as security-related`);
  }
});

test('writing requests receive a prose-quality prompt without misclassifying ordinary coding work', () => {
  assert.equal(looksLikeWritingRequest('write an essay about climate policy'), true);
  assert.equal(looksLikeWritingRequest('write a function that parses JSON'), false);
  assert.match(getSystemPrompt(null, 'gpt-5.6-luna', 'write an article in Burmese'), /Writing Mode/);
  assert.doesNotMatch(getSystemPrompt(null, 'gpt-5.6-luna', 'write a function that parses JSON'), /Writing Mode/);
});

test('getSystemPrompt uses defensive security behavior for every model and request', () => {
  const prompts = [
    getSystemPrompt(null, 'llama3.1:8b', 'write a function to reverse a string'),
    getSystemPrompt(null, 'llama3.1:8b', 'audit this app for security issues'),
    getSystemPrompt(null, 'dolphin3:8b', 'scan 10.0.0.5 and find vulnerabilities'),
  ];

  for (const prompt of prompts) {
    assert.match(prompt, /Defensive Security Work/);
    assert.match(prompt, /Codebase audits, security reviews, and remediation/);
    assert.match(prompt, /external or other active security testing/);
    assert.match(prompt, /explicitly confirm they are authorized/);
    assert.match(prompt, /define the exact target and scope/);
    assert.match(prompt, /Do not initiate active testing/);
    assert.match(prompt, /Do not provide exploitation steps/);
    assert.doesNotMatch(prompt, /Red Team Operator Mode|Pentester Mindset|Recon methodology/);
    assert.doesNotMatch(prompt, /nmap|sqlmap|metasploit|RHOSTS|Recon methodology|Attack Path:/i);
  }
});

test('getSystemPrompt does not elevate persisted project plans into system instructions', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tools = require('../src/agent/tools');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-test-'));
  await tools.write_plan({
    steps: [
      { text: 'Read the file', status: 'done' },
      { text: 'Fix the bug', status: 'pending' },
    ],
  }, dir);

  const prompt = getSystemPrompt(dir, 'llama3.1:8b', 'continue where we left off');
  assert.doesNotMatch(prompt, /Resuming an In-Progress Plan/);
  assert.doesNotMatch(prompt, /Fix the bug/);
});

test('getSystemPrompt does not mention a plan when none is persisted or the project has none', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-test-'));

  assert.doesNotMatch(getSystemPrompt(emptyDir, 'llama3.1:8b', 'hello'), /Resuming an In-Progress Plan/);
  assert.doesNotMatch(getSystemPrompt(null, 'llama3.1:8b', 'hello'), /Resuming an In-Progress Plan/);
});

test('getSystemPrompt does not include plans whether complete or incomplete', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const tools = require('../src/agent/tools');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kode-test-'));
  await tools.write_plan({ steps: [{ text: 'Only step', status: 'pending' }] }, dir);
  assert.doesNotMatch(getSystemPrompt(dir, 'llama3.1:8b', 'go'), /Only step/);

  await tools.write_plan({ steps: [{ text: 'Only step', status: 'done' }] }, dir);
  assert.doesNotMatch(getSystemPrompt(dir, 'llama3.1:8b', 'go'), /Only step/);
});
