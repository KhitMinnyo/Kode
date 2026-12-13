'use strict';

const { app, BrowserWindow, ipcMain, dialog, nativeImage, shell, safeStorage } = require('electron');
const path = require('path');
const { fileURLToPath } = require('url');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const OllamaClient = require('./src/ollama/client');
const DeepSeekClient = require('./src/deepseek/client');
const OpenAIClient = require('./src/openai/client');
const AnthropicClient = require('./src/anthropic/client');
const CustomClient = require('./src/custom/client');
const AgentCore = require('./src/agent/core');
const multiAgent = require('./src/agent/multiAgent');
const agentTools = require('./src/agent/tools'); // reused directly for reading file/folder attachments — see "Attachment Handlers" below

// OpenRouter (https://openrouter.ai) is just an OpenAI-compatible aggregator — it's
// wired up as a dedicated Settings tab (instead of making users configure the
// generic "Custom" provider by hand) purely because getting a key there is quick
// and it fronts a huge range of models. Under the hood it's the same CustomClient,
// just pre-pointed at OpenRouter's base URL so only an API key is needed.
// Where Kode itself is published — used only for the lightweight "update available"
// check below, not for anything user-configurable.
const GITHUB_REPO = 'KhitMinnyo/Kode';

const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
const FREEMODEL_BASE_URL = 'https://freemodel.in/v1';

// LM Studio (https://lmstudio.ai) runs a local OpenAI-compatible server — same wire
// shape as Ollama, just OpenAI-style — so it's a dedicated provider fronted by the
// generic CustomClient, pre-pointed at LM Studio's default local endpoint. No API key
// (it's a local server); the base URL is user-editable because LM Studio's server port
// is configurable. Unlike the always-native cloud providers, its tool-calling is
// decided by the same model-family heuristic as Ollama (see supportsNativeToolCalling)
// since it runs the same kind of local GGUF models.
const { LMSTUDIO_BASE_URL, LMSTUDIO_DEFAULT_CONTEXT_SIZE, normalizeLmStudioUrl } = require('./src/shared/lmstudio');
// OpenRouter fronts models with wildly different context windows (8K to 2M+); this
// is a single reasonable guess used for history-budgeting when the exact model's
// real limit isn't otherwise known — same tradeoff OpenAIClient/AnthropicClient
// already make with their own fixed per-provider guesses.
const OPENROUTER_DEFAULT_CONTEXT_SIZE = 128000;
const memoryStore = require('./src/agent/memory');
const processManager = require('./src/agent/processManager');

// ─── Globals ─────────────────────────────────────────────────────────────────

let mainWindow = null;
let projects = [];         // Array of { path, name }
let activeProjectIndex = -1;

// Outstanding "please confirm this risky command" round-trips to the renderer, keyed
// by requestId. See the 'confirm-command-request'/'confirm-command-response' pair
// below and src/agent/tools.js's run_command.
const pendingCommandConfirmations = new Map(); // requestId -> { tabId, resolve(approved: boolean) }
let commandConfirmationCounter = 0;
const CONFIRM_COMMAND_TIMEOUT_MS = 2 * 60 * 1000; // fail safe (deny) if nobody answers

// Outstanding "ask_user" round-trips to the renderer, same shape as the command-
// confirmation pair above — keyed by requestId. See the 'ask-user-request'/
// 'ask-user-response' pair below and src/agent/tools.js's ask_user.
const pendingAskUserRequests = new Map(); // requestId -> { tabId, resolve(answer: string|null) }
let askUserRequestCounter = 0;
const ASK_USER_TIMEOUT_MS = 5 * 60 * 1000; // longer than command-confirm — answering a real question takes more thought than approve/block
const approvedAttachmentPaths = new Set();
const approvedAttachmentRoots = new Set();

// ─── Settings ────────────────────────────────────────────────────────────────
const SETTINGS_FILE = path.join(app.getPath('userData'), 'kode-settings.json');

// These hold API keys, so they're encrypted at rest rather than written to disk
// as plaintext JSON.
//
// This used to go through Electron's safeStorage (OS keychain on macOS, libsecret/
// kwallet on Linux, DPAPI on Windows), which scopes its encryption key to the OS's
// trust in the app's code signature. Kode isn't code-signed (no paid Apple
// Developer ID — see README), so on macOS specifically there's no stable signed
// identity for Keychain to scope that trust to: it would silently refuse to
// release a previously-stored key back to the (unsigned/ad-hoc-signed) app on a
// later launch, decryptString() would throw, and the code below would catch that
// and return '' — which is exactly the "API key has to be re-entered every time
// Kode restarts" bug this replaces. safeStorage still works fine for a properly
// signed/notarized build, but Kode doesn't ship as one right now.
//
// Instead, generate our own local encryption key once and keep it in userData
// (see KEY_FILE below). This still keeps keys out of plain sight in
// kode-settings.json, but persistence now only depends on that key file still
// being on disk — not on macOS's opinion of a code signature Kode doesn't have.
const SECRET_FIELDS = ['deepseekApiKey', 'openaiApiKey', 'anthropicApiKey', 'openrouterApiKey', 'freemodelApiKey', 'customApiKey', 'firecrawlApiKey', 'braveSearchApiKey'];
const KEY_FILE = path.join(app.getPath('userData'), '.kode-key');

let _cachedLocalKey = null;

/** Loads the local AES key from disk, generating and persisting one on first use. */
function getOrCreateLocalKey() {
  if (_cachedLocalKey) return _cachedLocalKey;
  if (fs.existsSync(KEY_FILE)) {
    try {
      const key = fs.readFileSync(KEY_FILE);
      if (key.length === 32) {
        _cachedLocalKey = key;
        return key;
      }
      throw new Error('Stored settings encryption key has an invalid length');
    } catch (err) {
      throw new Error(`Could not read the stored settings encryption key: ${err.message}`);
    }
  }

  const key = crypto.randomBytes(32);
  try {
    fs.writeFileSync(KEY_FILE, key, { mode: 0o600 });
  } catch (err) {
    throw new Error(`Could not persist the settings encryption key: ${err.message}`);
  }
  _cachedLocalKey = key;
  return key;
}

/**
 * Encrypts a secret for on-disk storage using a locally-generated AES-256-GCM key
 * (see KEY_FILE above). Fail closed so an encryption error can never write plaintext.
 */
function encryptSecret(value) {
  if (!value) return '';
  const key = getOrCreateLocalKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(value, 'utf-8'), cipher.final()]);
  return {
    __enc2: true,
    iv: iv.toString('base64'),
    data: data.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
  };
}

/** Reverses encryptSecret(); also transparently accepts old plaintext- and safeStorage-format settings files. */
function decryptSecret(stored) {
  if (!stored) return '';
  if (typeof stored === 'string') return stored; // legacy plaintext, or the plaintext fallback above
  if (stored.__enc2 && stored.data && stored.iv && stored.tag) {
    try {
      const key = getOrCreateLocalKey();
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(stored.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(stored.tag, 'base64'));
      const data = Buffer.concat([decipher.update(Buffer.from(stored.data, 'base64')), decipher.final()]);
      return data.toString('utf-8');
    } catch (err) {
      console.warn('[Settings] Failed to decrypt a stored API key (may need to be re-entered):', err.message);
      return '';
    }
  }
  // Legacy entry from before this fix, encrypted via safeStorage — try once to
  // read it back (works if the OS keychain still trusts this launch); if not,
  // this is exactly the bug being fixed here, so it only affects keys saved
  // before the update. Re-saving it goes through the new scheme above.
  if (stored.__enc && stored.data) {
    try {
      return safeStorage.decryptString(Buffer.from(stored.data, 'base64'));
    } catch (err) {
      console.warn('[Settings] Failed to decrypt a legacy stored API key — re-enter it once to fix this permanently:', err.message);
      return '';
    }
  }
  return '';
}

function loadSettings() {
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const data = fs.readFileSync(SETTINGS_FILE, 'utf-8');
      const onDisk = JSON.parse(data);
      const decrypted = { ...onDisk };
      for (const field of SECRET_FIELDS) {
        decrypted[field] = decryptSecret(onDisk[field]);
      }
      return { ...getDefaultSettings(), ...decrypted };
    }
  } catch (err) {
    console.error('Failed to load settings:', err.message);
  }
  return getDefaultSettings();
}

function getDefaultSettings() {
  return {
    provider: 'ollama',          // 'ollama' | 'lmstudio' | 'deepseek' | 'openai' | 'anthropic' | 'openrouter' | 'freemodel' | 'custom'
    ollamaHost: 'localhost',     // Ollama server hostname/IP
    ollamaPort: 11434,           // Ollama server port
    deepseekApiKey: '',          // DeepSeek API key
    openaiApiKey: '',            // OpenAI (ChatGPT) API key
    anthropicApiKey: '',         // Anthropic (Claude) API key
    openrouterApiKey: '',        // OpenRouter API key (openrouter.ai) — base URL is fixed, see OPENROUTER_BASE_URL
    freemodelApiKey: '',         // FreeModel API key (freemodel.in) — base URL is fixed, see FREEMODEL_BASE_URL
    freemodelContextSize: 32768, // Assumed model context window; configurable because FreeModel models vary
    customApiKey: '',            // API key for the custom OpenAI-compatible provider (optional — many self-hosted servers don't need one)
    customBaseUrl: '',           // Base URL for the custom provider, e.g. https://api.groq.com/openai/v1
    customContextSize: 32768,    // Assumed context window for the custom provider — not auto-detectable, see src/custom/client.js
    lmstudioBaseUrl: LMSTUDIO_BASE_URL,   // LM Studio local server base URL (port is user-configurable in LM Studio)
    lmstudioContextSize: LMSTUDIO_DEFAULT_CONTEXT_SIZE, // Assumed context window for LM Studio — set to match the loaded model
    maxContextTokens: 16384,     // Context-size ceiling; raise for large-context models (e.g. Qwen3.6)
    maxToolIterations: 50,       // Per-turn safety cap on model↔tool round-trips (see AgentCore). Raise for long multi-file tasks; a cloud model can run much longer than a local one.
    reasoningEffort: 'medium',   // OpenAI reasoning-model effort: low | medium | high; ignored by providers that do not support it.
    confirmRiskyCommands: true,  // Pause run_command's "risky but allowed" tier (curl|sh, base64->sh, etc.) for user approval — see src/agent/tools.js
    firecrawlApiKey: '',         // Firecrawl API key, used by the firecrawl_scrape tool (falls back to FIRECRAWL_API_KEY env var if unset)
    braveSearchApiKey: '',       // Brave Search API key, used by the web_search tool (falls back to BRAVE_SEARCH_API_KEY env var if unset)
  };
}

/**
 * Persists settings to disk with API keys encrypted. Takes a plain (all-string)
 * settings object and does NOT mutate it — callers keep holding plaintext keys in
 * memory (needed to pass to the client constructors / show in the Settings UI);
 * only the on-disk copy is transformed.
 */
function saveSettings(newSettings) {
  const toDisk = { ...newSettings };
  for (const field of SECRET_FIELDS) {
    toDisk[field] = encryptSecret(newSettings[field]);
  }
  const tempFile = `${SETTINGS_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tempFile, JSON.stringify(toDisk, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tempFile, SETTINGS_FILE);
  } catch (err) {
    try { fs.unlinkSync(tempFile); } catch { /* no temporary file to clean up */ }
    throw err;
  }
}

function buildOllamaUrl(host, port) {
  return `http://${host || 'localhost'}:${port || 11434}`;
}

/**
 * Compares two dotted version strings numerically, part by part (so "1.10.0" is
 * correctly greater than "1.9.0" — a plain string/lexicographic compare would get
 * that backwards). Missing parts count as 0, so "1.2" === "1.2.0".
 * @returns {number} 1 if a > b, -1 if a < b, 0 if equal.
 */
function compareVersions(a, b) {
  const partsA = String(a).split('.').map((n) => parseInt(n, 10) || 0);
  const partsB = String(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const numA = partsA[i] || 0;
    const numB = partsB[i] || 0;
    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }
  return 0;
}

/**
 * Recursively builds a { name, path, type, children?/size? } tree for a directory,
 * depth-limited and skipping hidden files/node_modules/etc. Shared by the project
 * sidebar's 'list-file-tree' IPC handler and the "attach a folder" feature below
 * (get-attachment-content), so both present the exact same view of a folder.
 */
function buildFileTree(dirPath, depth, maxDepth) {
  if (depth > maxDepth) return [];
  try {
    const entries = fs.readdirSync(dirPath, { withFileTypes: true });
    const filtered = entries.filter(e => !e.name.startsWith('.') && e.name !== 'node_modules' && e.name !== '__pycache__' && e.name !== '.git');
    filtered.sort((a, b) => {
      if (a.isDirectory() && !b.isDirectory()) return -1;
      if (!a.isDirectory() && b.isDirectory()) return 1;
      return a.name.localeCompare(b.name);
    });
    return filtered.map(entry => {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        return { name: entry.name, path: fullPath, type: 'directory', children: buildFileTree(fullPath, depth + 1, maxDepth) };
      }
      try {
        const stats = fs.statSync(fullPath);
        return { name: entry.name, path: fullPath, type: 'file', size: stats.size };
      } catch {
        return { name: entry.name, path: fullPath, type: 'file', size: 0 };
      }
    });
  } catch {
    return [];
  }
}

/**
 * Image formats that can be sent to a vision-capable model. Anything else attached
 * still goes down the normal read-as-text path.
 */
const MEDIA_TYPE_EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
};
const IMAGE_EXTENSIONS = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * Ceiling on a single attached image. Images are sent inline as base64, which is ~33%
 * larger than the file itself and counts against the model's context — a 20MB photo
 * would blow the request up (and most providers reject it outright) long before it
 * ever helped anyone.
 */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024; // 10MB

function isImagePath(filePath) {
  return Object.prototype.hasOwnProperty.call(IMAGE_EXTENSIONS, path.extname(filePath).toLowerCase());
}

function imageMediaType(filePath) {
  return IMAGE_EXTENSIONS[path.extname(filePath).toLowerCase()] || 'image/png';
}

/** Renders a buildFileTree() result as an indented plain-text tree, for injecting a folder attachment's contents as text context for the model. */
function formatFileTreeAsText(tree, indent = '') {
  return tree.map((entry) => {
    if (entry.type === 'directory') {
      const childText = entry.children && entry.children.length > 0
        ? '\n' + formatFileTreeAsText(entry.children, indent + '  ')
        : '';
      return `${indent}📁 ${entry.name}/${childText}`;
    }
    const sizeLabel = entry.size < 1024 ? `${entry.size} B` : `${(entry.size / 1024).toFixed(1)} KB`;
    return `${indent}📄 ${entry.name} (${sizeLabel})`;
  }).join('\n');
}

let appSettings = loadSettings();
let ollamaClient = new OllamaClient(buildOllamaUrl(appSettings.ollamaHost, appSettings.ollamaPort));
let deepseekClient = new DeepSeekClient(appSettings.deepseekApiKey || '');
let openaiClient = new OpenAIClient(appSettings.openaiApiKey || '');
let anthropicClient = new AnthropicClient(appSettings.anthropicApiKey || '');
let openrouterClient = new CustomClient(appSettings.openrouterApiKey || '', OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_CONTEXT_SIZE);
let freemodelClient = new CustomClient(appSettings.freemodelApiKey || '', FREEMODEL_BASE_URL, appSettings.freemodelContextSize || 32768);
let customClient = new CustomClient(appSettings.customApiKey || '', appSettings.customBaseUrl || '', appSettings.customContextSize || 32768);
let lmstudioClient = new CustomClient('', normalizeLmStudioUrl(appSettings.lmstudioBaseUrl), appSettings.lmstudioContextSize || LMSTUDIO_DEFAULT_CONTEXT_SIZE);

// Active client depends on provider setting
function getActiveClient() {
  switch (appSettings.provider) {
    case 'deepseek': return deepseekClient;
    case 'openai': return openaiClient;
    case 'anthropic': return anthropicClient;
    case 'openrouter': return openrouterClient;
    case 'freemodel': return freemodelClient;
    case 'lmstudio': return lmstudioClient;
    case 'custom': return customClient;
    default: return ollamaClient;
  }
}

// ─── Per-Tab Agent Registry ──────────────────────────────────────────────────
// "True parallel tabs": each open tab gets its OWN AgentCore + its OWN LLM client
// instance, so N tabs can generate / run tools fully concurrently without racing
// on shared mutable state. This matters because both AgentCore (_isGenerating,
// _toolAbortController, context-size caches) and every LLM client class (a single
// mutable this._abortController field, reassigned per chat() call and nulled by
// abort() — see e.g. src/ollama/client.js) are NOT safe for two callers to share
// at once: two tabs sharing one instance would stomp each other's abort/stop and
// corrupt each other's in-flight state. The module-level clients above remain
// exactly as before and are still used for quick, one-shot, non-concurrent calls
// that don't need isolation (list-models, check-connection, warm-model,
// test-connection) — only actual message generation goes through a tab's own pair.
const tabAgents = new Map(); // tabId -> { agentCore, client, provider }
const activeMultiAgentRuns = new Map(); // tabId -> { clients: Set<client>, cancelled: boolean }

function cancelMultiAgentRun(tabId) {
  const run = activeMultiAgentRuns.get(tabId);
  if (!run) return;
  run.cancelled = true;
  for (const client of run.clients) {
    try { client.abort(); } catch { /* best-effort; the worker may already be idle */ }
  }
}

function cancelAllMultiAgentRuns() {
  for (const tabId of activeMultiAgentRuns.keys()) cancelMultiAgentRun(tabId);
}

/** Builds a brand-new client instance for whichever provider is currently active. */
function createClientForActiveProvider() {
  switch (appSettings.provider) {
    case 'deepseek': return new DeepSeekClient(appSettings.deepseekApiKey || '');
    case 'openai': return new OpenAIClient(appSettings.openaiApiKey || '');
    case 'anthropic': return new AnthropicClient(appSettings.anthropicApiKey || '');
    case 'openrouter': return new CustomClient(appSettings.openrouterApiKey || '', OPENROUTER_BASE_URL, OPENROUTER_DEFAULT_CONTEXT_SIZE);
    case 'freemodel': return new CustomClient(appSettings.freemodelApiKey || '', FREEMODEL_BASE_URL, appSettings.freemodelContextSize || 32768);
    case 'custom': return new CustomClient(appSettings.customApiKey || '', appSettings.customBaseUrl || '', appSettings.customContextSize || 32768);
    case 'lmstudio': return new CustomClient('', normalizeLmStudioUrl(appSettings.lmstudioBaseUrl), appSettings.lmstudioContextSize || LMSTUDIO_DEFAULT_CONTEXT_SIZE);
    default: return new OllamaClient(buildOllamaUrl(appSettings.ollamaHost, appSettings.ollamaPort));
  }
}

/** Applies the current appSettings to an EXISTING client instance in place (same fields the 6 module-level clients get updated with in save-settings below). */
function applySettingsToClient(client, provider) {
  switch (provider) {
    case 'deepseek': client.updateApiKey(appSettings.deepseekApiKey || ''); break;
    case 'openai': client.updateApiKey(appSettings.openaiApiKey || ''); break;
    case 'anthropic': client.updateApiKey(appSettings.anthropicApiKey || ''); break;
    case 'openrouter': client.updateApiKey(appSettings.openrouterApiKey || ''); break;
    case 'freemodel':
      client.updateApiKey(appSettings.freemodelApiKey || '');
      client.updateContextSize(appSettings.freemodelContextSize || 32768);
      break;
    case 'custom':
      client.updateApiKey(appSettings.customApiKey || '');
      client.updateBaseUrl(appSettings.customBaseUrl || '');
      client.updateContextSize(appSettings.customContextSize || 32768);
      break;
    case 'lmstudio':
      client.updateBaseUrl(normalizeLmStudioUrl(appSettings.lmstudioBaseUrl));
      client.updateContextSize(appSettings.lmstudioContextSize || LMSTUDIO_DEFAULT_CONTEXT_SIZE);
      break;
    default: client.updateBaseUrl(buildOllamaUrl(appSettings.ollamaHost, appSettings.ollamaPort));
  }
}

/** Gets (lazily creating) the { agentCore, client } pair for a given tab. */
function getOrCreateTabAgent(tabId) {
  let entry = tabAgents.get(tabId);
  if (!entry) {
    const client = createClientForActiveProvider();
    const agentCore = new AgentCore(client, appSettings.maxContextTokens, appSettings.provider, appSettings.maxToolIterations);
    agentCore.setGenerationOptions(appSettings);
    agentCore.setToolApiKeys(appSettings);
    entry = { agentCore, client, provider: appSettings.provider };
    tabAgents.set(tabId, entry);
  }
  return entry;
}

/** Stops any in-flight generation for a tab and discards its agent/client. Call when a tab is closed. */
function removeTabAgent(tabId) {
  cancelMultiAgentRun(tabId);
  const entry = tabAgents.get(tabId);
  if (entry) {
    try { entry.agentCore.stopGeneration(); } catch { /* already idle */ }
    tabAgents.delete(tabId);
  }
  cancelPendingInteractions(tabId);
}

function cancelPendingInteractions(tabId) {
  for (const [requestId, pending] of pendingCommandConfirmations.entries()) {
    if (pending.tabId !== tabId) continue;
    pendingCommandConfirmations.delete(requestId);
    try { if (!pending.sender.isDestroyed()) pending.sender.send('confirm-command-cancelled', { requestId }); } catch { /* renderer closed during cancellation */ }
    pending.resolve(false);
  }
  for (const [requestId, pending] of pendingAskUserRequests.entries()) {
    if (pending.tabId !== tabId) continue;
    pendingAskUserRequests.delete(requestId);
    try { if (!pending.sender.isDestroyed()) pending.sender.send('ask-user-cancelled', { requestId }); } catch { /* renderer closed during cancellation */ }
    pending.resolve(null);
  }
}

function stopAllTabAgents() {
  cancelAllMultiAgentRuns();
  for (const { agentCore } of tabAgents.values()) {
    try { agentCore.stopGeneration(); } catch { /* ignore — already idle */ }
  }
  tabAgents.clear();
  for (const [requestId, pending] of pendingCommandConfirmations.entries()) {
    try { if (!pending.sender.isDestroyed()) pending.sender.send('confirm-command-cancelled', { requestId }); } catch { /* renderer closed during cancellation */ }
    pending.resolve(false);
  }
  pendingCommandConfirmations.clear();
  for (const [requestId, pending] of pendingAskUserRequests.entries()) {
    try { if (!pending.sender.isDestroyed()) pending.sender.send('ask-user-cancelled', { requestId }); } catch { /* renderer closed during cancellation */ }
    pending.resolve(null);
  }
  pendingAskUserRequests.clear();
}

/**
 * Called from the save-settings handler: propagates the (possibly changed)
 * provider/keys/context-cap to every currently-open tab's own AgentCore + client,
 * mirroring what previously happened to the single shared instance. A tab whose
 * provider didn't change gets its existing client reconfigured in place (so a
 * mid-flight generation keeps running against the same object); a tab whose
 * provider DID change gets a fresh client + AgentCore for the new provider.
 */
function reconfigureTabAgentsOnSettingsChange() {
  cancelAllMultiAgentRuns();
  for (const [tabId, entry] of tabAgents.entries()) {
    if (entry.provider === appSettings.provider) {
      applySettingsToClient(entry.client, entry.provider);
      entry.agentCore.setMaxContextCap(appSettings.maxContextTokens);
      entry.agentCore.setMaxToolIterations(appSettings.maxToolIterations);
      entry.agentCore.setGenerationOptions(appSettings);
      entry.agentCore.setToolApiKeys(appSettings);
    } else {
      try { entry.agentCore.stopGeneration(); } catch { /* ignore — already idle */ }
      cancelPendingInteractions(tabId);
      const client = createClientForActiveProvider();
      const agentCore = new AgentCore(client, appSettings.maxContextTokens, appSettings.provider, appSettings.maxToolIterations);
      agentCore.setGenerationOptions(appSettings);
      agentCore.setToolApiKeys(appSettings);
      tabAgents.set(tabId, { agentCore, client, provider: appSettings.provider });
    }
  }
}

// ─── Chat Storage ────────────────────────────────────────────────────────────
const CHATS_FILE = path.join(app.getPath('userData'), 'kode-chats.json');
let chats = [];        // Array of { id, title, model, messages, createdAt, updatedAt }
let activeChatId = null;

function loadChats() {
  try {
    if (fs.existsSync(CHATS_FILE)) {
      const data = fs.readFileSync(CHATS_FILE, 'utf-8');
      const saved = JSON.parse(data);
      if (Array.isArray(saved)) {
        chats = saved;
        try { saveChats(); } catch (err) { console.warn('[Chats] Could not migrate legacy history:', err.message); }
      } else if (saved && saved.encryptedChats) {
        const decrypted = JSON.parse(decryptSecret(saved.encryptedChats));
        if (!Array.isArray(decrypted)) throw new Error('Stored chat data has an invalid format');
        chats = decrypted;
      } else {
        throw new Error('Stored chat data has an invalid format');
      }
    }
  } catch (err) {
    console.error('Failed to load chats:', err.message);
    chats = [];
  }
}

function saveChats() {
  const tempFile = `${CHATS_FILE}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const saved = { version: 1, encryptedChats: encryptSecret(JSON.stringify(chats)) };
    fs.writeFileSync(tempFile, JSON.stringify(saved, null, 2), { encoding: 'utf-8', mode: 0o600 });
    fs.renameSync(tempFile, CHATS_FILE);
  } catch (err) {
    try { fs.unlinkSync(tempFile); } catch { /* no temporary file to clean up */ }
    throw new Error(`Failed to save chats: ${err.message}`);
  }
}

// ─── Project Storage ─────────────────────────────────────────────────────────
const PROJECTS_FILE = path.join(app.getPath('userData'), 'kode-projects.json');

function loadProjects() {
  try {
    if (fs.existsSync(PROJECTS_FILE)) {
      const data = fs.readFileSync(PROJECTS_FILE, 'utf-8');
      const saved = JSON.parse(data);
      projects = saved.projects || [];
      activeProjectIndex = saved.activeIndex >= 0 ? saved.activeIndex : -1;
      // Validate that project folders still exist
      projects = projects.filter(p => {
        try { return fs.existsSync(p.path); } catch { return false; }
      });
      if (activeProjectIndex >= projects.length) {
        activeProjectIndex = projects.length > 0 ? 0 : -1;
      }
    }
  } catch (err) {
    console.error('Failed to load projects:', err.message);
    projects = [];
    activeProjectIndex = -1;
  }
}

function saveProjects() {
  try {
    fs.writeFileSync(PROJECTS_FILE, JSON.stringify({ projects, activeIndex: activeProjectIndex }, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to save projects:', err.message);
  }
}

function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

/** Returns the currently active project's folder path, or null if none is active. */
function getActiveProjectFolder() {
  return activeProjectIndex >= 0 && projects[activeProjectIndex]
    ? projects[activeProjectIndex].path
    : null;
}

function isPathWithin(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

function canonicalExistingPath(candidate) {
  if (typeof candidate !== 'string' || !candidate.trim()) return null;
  try { return fs.realpathSync(path.resolve(candidate)); } catch { return null; }
}

function authorizeLocalReadPath(candidate) {
  const canonical = canonicalExistingPath(candidate);
  if (!canonical) return null;
  if (approvedAttachmentPaths.has(canonical)) return canonical;

  const roots = [...approvedAttachmentRoots];
  for (const project of projects) {
    const root = canonicalExistingPath(project.path);
    if (root) roots.push(root);
  }
  return roots.some((root) => isPathWithin(root, canonical)) ? canonical : null;
}

function isTrustedAppFrame(event) {
  try {
    const frameUrl = event.senderFrame?.url;
    return !!frameUrl && new URL(frameUrl).protocol === 'file:' &&
      path.resolve(fileURLToPath(frameUrl)) === path.resolve(__dirname, 'src', 'renderer', 'index.html');
  } catch {
    return false;
  }
}

/**
 * Builds the onConfirmCommand callback threaded into AgentCore.processMessage for a
 * single send-message call, or null when the user has turned the safety toggle off
 * (in which case run_command's risky-but-allowed tier runs exactly as before —
 * auto-allowed with just a warning label).
 *
 * Sends a 'confirm-command-request' event to the renderer and waits for the matching
 * 'confirm-command-response' IPC call (see registerIPCHandlers below). If the window
 * is gone or nobody responds within CONFIRM_COMMAND_TIMEOUT_MS, fails safe by denying
 * the command rather than hanging the agent loop forever.
 */
function makeConfirmCommandCallback(sender, tabId, force = false) {
  if (!force && !appSettings.confirmRiskyCommands) return null;

  return (command, label) => {
    if (sender.isDestroyed()) return Promise.resolve(false);

    const requestId = String(++commandConfirmationCounter);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingCommandConfirmations.delete(requestId);
        resolve(false);
      }, CONFIRM_COMMAND_TIMEOUT_MS);

      pendingCommandConfirmations.set(requestId, {
        tabId,
        sender,
        resolve: (approved) => {
          clearTimeout(timer);
          resolve(approved);
        },
      });

      sender.send('confirm-command-request', { requestId, command, label, tabId });
    });
  };
}

/**
 * Builds the onAskUser callback threaded into AgentCore.processMessage for a single
 * send-message call. Unlike makeConfirmCommandCallback, this isn't gated behind a
 * Settings toggle — asking a question when genuinely blocked isn't an opt-in safety
 * feature the way risky-command confirmation is, it's just how the agent talks to
 * the user for a real blocker.
 *
 * Sends an 'ask-user-request' event to the renderer and waits for the matching
 * 'ask-user-response' IPC call (see registerIPCHandlers below). If the window is
 * gone or nobody responds within ASK_USER_TIMEOUT_MS, resolves null rather than
 * hanging the agent loop forever — ask_user (tools.js) turns that into a "no
 * response, use your best judgment" tool result.
 */
function makeAskUserCallback(sender, tabId) {
  return (question, options) => {
    if (sender.isDestroyed()) return Promise.resolve(null);

    const requestId = String(++askUserRequestCounter);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingAskUserRequests.delete(requestId);
        resolve(null);
      }, ASK_USER_TIMEOUT_MS);

      pendingAskUserRequests.set(requestId, {
        tabId,
        sender,
        resolve: (answer) => {
          clearTimeout(timer);
          resolve(answer);
        },
      });

      sender.send('ask-user-request', { requestId, question, options, tabId });
    });
  };
}

// ─── Window Creation ─────────────────────────────────────────────────────────

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    frame: process.platform !== 'darwin' ? true : undefined,
    backgroundColor: '#0a0a1a',
    icon: path.join(__dirname, 'icon.png'),
    show: false, // Show when ready to prevent visual flash
    webPreferences: {
      preload: path.join(__dirname, 'src', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      // Electron's OS-level renderer sandbox. Safe to enable here: preload.js only
      // touches contextBridge/ipcRenderer (both sandbox-compatible), and the renderer
      // itself never uses Node APIs directly — everything goes through the
      // window.kode bridge. See https://www.electronjs.org/docs/latest/tutorial/sandbox
      sandbox: true,
      // Enables the <webview> tag used by the Preview panel to render a running dev
      // server / built page. It's off by default; every webview that actually attaches
      // is stripped of Node access and any preload in will-attach-webview below, so
      // the previewed page (potentially the user's own in-progress, buggy, or
      // untrusted-dependency-laden app) runs with no privileged surface.
      webviewTag: true,
    },
  });

  // Harden every <webview> the renderer creates before it loads anything. The Preview
  // panel points a webview at the user's dev server or built files — code the agent
  // may have just written and never vetted — so it must run with the same "no Node,
  // no preload, its own process" posture as an ordinary browser tab, never with any
  // access back into Kode.
  mainWindow.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    delete webPreferences.preload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    // A previewed page must never be able to spawn a new Electron window or navigate
    // the host; allowpopups is stripped so window.open is inert inside the preview.
    delete params.allowpopups;
  });

  // Load the renderer HTML
  mainWindow.loadFile(path.join(__dirname, 'src', 'renderer', 'index.html'));

  // Security: rendered assistant messages can contain links from arbitrary web
  // content (firecrawl_scrape/web_search results), and DOMPurify forces them to
  // target="_blank". Without these guards, Electron would either try to open a new
  // BrowserWindow pointed at attacker-controlled content, or (for a same-window
  // link) navigate the whole app away from index.html. Route link clicks to the
  // user's real browser instead, and block any other in-app navigation entirely.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  const guardNavigation = (event, url) => {
    let isAppDocument = false;
    try {
      isAppDocument = new URL(url).protocol === 'file:' &&
        path.resolve(fileURLToPath(url)) === path.resolve(__dirname, 'src', 'renderer', 'index.html');
    } catch { /* malformed and non-file URLs are blocked below */ }
    if (isAppDocument) return;

    event.preventDefault();
    if (url.startsWith('https://') || url.startsWith('http://')) {
      shell.openExternal(url);
    }
  };
  mainWindow.webContents.on('will-navigate', guardNavigation);
  mainWindow.webContents.on('will-redirect', guardNavigation);

  // Show window when content is ready
  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.on('closed', () => {
    stopAllTabAgents();
    mainWindow = null;
  });

  // Open DevTools in development
  if (process.env.NODE_ENV === 'development') {
    mainWindow.webContents.openDevTools();
  }
}

// ─── IPC Handlers ────────────────────────────────────────────────────────────

function registerIPCHandlers() {
  /**
   * Background/server process visibility (see src/agent/processManager.js). Forward
   * live log chunks and exit events to the renderer so a "Processes" panel can show
   * a running dev server's output in real time instead of it vanishing once the
   * run_command tool call returns.
   */
  processManager.on('log', ({ pid, chunk }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('process-log', { pid, chunk });
    }
  });
  processManager.on('exit', ({ pid, code }) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('process-exit', { pid, code });
    }
  });
  processManager.on('start', (entry) => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('process-start', entry);
    }
  });

  /**
   * List background processes (servers) started via run_command, running or recently exited.
   */
  ipcMain.handle('list-processes', async () => {
    return { success: true, processes: processManager.list() };
  });

  /**
   * Open a URL in the user's real browser — used by the Preview panel's "open in
   * browser" button. Restricted to http/https/file so a crafted value can't reach
   * shell handlers for other schemes (e.g. a `file://` is fine, a `javascript:` or
   * custom-scheme URL is refused).
   */
  ipcMain.handle('open-external', async (event, url) => {
    const u = String(url || '');
    if (/^(https?:|file:)/i.test(u)) {
      shell.openExternal(u);
      return { success: true };
    }
    return { success: false, error: 'Refused to open a non-web URL' };
  });

  /**
   * Get the full buffered log for a background process by PID.
   */
  ipcMain.handle('get-process-log', async (event, pid) => {
    return { success: true, log: processManager.getLog(pid) };
  });

  /**
   * Stop a running background process (and its process group) by PID.
   */
  ipcMain.handle('stop-process', async (event, pid) => {
    const ok = processManager.stop(pid);
    return { success: ok };
  });

  /**
   * List available Ollama models
   */
  ipcMain.handle('list-models', async () => {
    try {
      const client = getActiveClient();
      const models = await client.listModels();
      return { success: true, models, provider: appSettings.provider };
    } catch (err) {
      console.error('[IPC:list-models] Error:', err.message);
      return { success: false, error: err.message, models: [], provider: appSettings.provider };
    }
  });

  /**
   * Check Ollama connection status
   */
  ipcMain.handle('check-connection', async () => {
    try {
      const client = getActiveClient();
      const status = await client.checkConnection();
      return { ...status, provider: appSettings.provider };
    } catch (err) {
      console.error('[IPC:check-connection] Error:', err.message);
      return { connected: false, error: err.message, provider: appSettings.provider };
    }
  });

  /**
   * List saved long-term memory entries for the active project.
   */
  ipcMain.handle('list-memory', async () => {
    const activeFolder = getActiveProjectFolder();
    if (!activeFolder) return { success: false, error: 'No active project', entries: [] };
    try {
      const data = memoryStore.loadMemory(activeFolder);
      return { success: true, entries: data.entries || [], projectPath: activeFolder };
    } catch (err) {
      console.error('[IPC:list-memory] Error:', err.message);
      return { success: false, error: err.message, entries: [] };
    }
  });

  /**
   * Delete a single memory entry by key from the active project's memory store.
   */
  ipcMain.handle('delete-memory', async (event, key) => {
    const activeFolder = getActiveProjectFolder();
    if (!activeFolder) return { success: false, error: 'No active project' };
    try {
      const ok = memoryStore.deleteMemoryEntry(activeFolder, key);
      return { success: ok };
    } catch (err) {
      console.error('[IPC:delete-memory] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  /**
   * Send a message to the agent with streaming support.
   * Streams tokens and tool executions back to the renderer via events.
   *
   * `tabId` selects which tab's independent AgentCore+client instance handles this
   * message (see the "Per-Tab Agent Registry" section above) — this is what makes
   * multiple tabs able to generate fully in parallel. Every streamed event carries
   * the same `tabId` back so the renderer can route it to the right tab even if a
   * different tab is currently focused. `projectPath` is the calling tab's own
   * active project folder; it's passed explicitly (rather than read from the old
   * single global "active project") because with multiple tabs open at once, the
   * globally-focused project and the project THIS message is actually for can
   * differ. Falls back to the legacy global active project only if omitted, for
   * safety.
   */
  ipcMain.handle('send-message', async (event, { tabId, model, message, history, projectPath, images }) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const sender = event.sender;
    const effectiveTabId = tabId || 'default';
    const { agentCore } = getOrCreateTabAgent(effectiveTabId);

    // Deep-clone history to avoid mutation issues with IPC serialization
    const conversationHistory = Array.isArray(history)
      ? history.map((msg) => ({ role: msg.role, content: msg.content }))
      : [];

    try {
        // Prefer the calling tab's own project folder; fall back to the legacy
        // global "active project" only when the caller didn't pass one.
        const activeFolder = projectPath === undefined ? getActiveProjectFolder() : projectPath;
        if (activeFolder && !projects.some((project) => path.resolve(project.path) === path.resolve(activeFolder))) {
          throw new Error('The selected project is no longer registered in Kode. Reopen it and try again.');
        }
        const messageImages = Array.isArray(images) ? images : [];
        if (messageImages.length > 8) throw new Error('A message can include at most 8 images.');
        let totalImageBytes = 0;
        for (const image of messageImages) {
          if (!image || typeof image.data !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.data) || !Object.hasOwn(MEDIA_TYPE_EXTENSIONS, image.mediaType)) {
            throw new Error('An attached image has invalid data or media type.');
          }
          const imageBytes = Buffer.from(image.data, 'base64').length;
          if (imageBytes > MAX_IMAGE_BYTES) throw new Error('An attached image exceeds the 10 MB limit.');
          totalImageBytes += imageBytes;
        }
        if (totalImageBytes > 20 * 1024 * 1024) throw new Error('Combined attached images exceed the 20 MB limit.');

        let delegatedContext = '';
        if (multiAgent.shouldUseMultiAgent(message, activeFolder, messageImages)) {
          if (activeMultiAgentRuns.has(effectiveTabId)) {
            throw new Error('A multi-agent preparation is already running in this tab.');
          }
          const workerRun = { clients: new Set(), cancelled: false };
          activeMultiAgentRuns.set(effectiveTabId, workerRun);
          if (!sender.isDestroyed()) {
            sender.send('agent-status', {
              tabId: effectiveTabId,
              status: 'thinking',
              message: 'Multi-agent: Planner and read-only Explorer are preparing context...',
            });
          }
          try {
            const prepared = await multiAgent.runMultiAgentPreparation({
              model,
              provider: appSettings.provider,
              projectFolder: activeFolder,
              userMessage: message,
              createClient: () => {
                const workerClient = createClientForActiveProvider();
                workerRun.clients.add(workerClient);
                return workerClient;
              },
              onStatus: (statusMessage) => {
                if (!workerRun.cancelled && !sender.isDestroyed()) {
                  sender.send('agent-status', { tabId: effectiveTabId, status: 'thinking', message: `Multi-agent: ${statusMessage}` });
                }
              },
              isCancelled: () => workerRun.cancelled,
            });
            delegatedContext = prepared.context;
          } catch (err) {
            console.warn('[MultiAgent] Preparation failed; continuing with the primary agent:', err.message);
            for (const workerClient of workerRun.clients) {
              try { workerClient.abort(); } catch { /* best-effort */ }
            }
          } finally {
            if (activeMultiAgentRuns.get(effectiveTabId) === workerRun) activeMultiAgentRuns.delete(effectiveTabId);
            workerRun.clients.clear();
          }

          if (workerRun.cancelled) {
            if (!sender.isDestroyed()) {
              const stoppedMessage = 'Stopped before the primary agent started.';
              sender.send('stream-token', { tabId: effectiveTabId, token: stoppedMessage });
              sender.send('stream-end', { tabId: effectiveTabId, response: stoppedMessage, toolResults: [] });
              sender.send('agent-status', { tabId: effectiveTabId, status: 'idle', message: '' });
            }
            return { success: true, response: 'Stopped before the primary agent started.', toolResults: [] };
          }
        }

        const result = await agentCore.processMessage(
          message,
          model,
          conversationHistory,
          // onToken callback — stream each token to the renderer
          (token) => {
            if (!sender.isDestroyed()) {
              sender.send('stream-token', { tabId: effectiveTabId, token });
            }
          },
          // onToolExecution callback — notify renderer of tool usage
          (toolExecution) => {
            if (!sender.isDestroyed()) {
              sender.send('tool-execution', {
                tabId: effectiveTabId,
                tool: toolExecution.tool,
                params: toolExecution.params,
                result: toolExecution.result,
              });
            }
          },
          activeFolder,
          // onStatus callback — forward agent status to renderer
          (statusUpdate) => {
            if (!sender.isDestroyed()) {
              sender.send('agent-status', { tabId: effectiveTabId, ...statusUpdate });
            }
          },
          // onConfirmCommand callback — ask the renderer to approve/block a risky
          // run_command pattern before it executes (null/skipped when the user has
          // turned the Settings → Safety toggle off).
          makeConfirmCommandCallback(sender, effectiveTabId),
          // onAskUser callback — ask the renderer to show the ask_user tool's
          // question inline and wait for the person's answer.
          makeAskUserCallback(sender, effectiveTabId),
          // Images attached to THIS message (pasted screenshots, dropped/attached
          // image files). Sent as real image content to vision-capable models — see
          // src/shared/messageContent.js.
          messageImages,
          makeConfirmCommandCallback(sender, effectiveTabId, true),
          delegatedContext,
        );

      // Notify renderer that streaming is complete
      if (!sender.isDestroyed()) {
        sender.send('stream-end', {
          tabId: effectiveTabId,
          response: result.response,
          toolResults: result.toolResults,
          // Lets the renderer auto-continue a task that was cut off by the per-turn
          // safety limit while still actively progressing, instead of requiring the
          // user to notice and retype "continue" themselves — see app.js's
          // maybeAutoContinue(). Not set (falsy) for a finished task, a user Stop, or
          // a stall/connection give-up.
          hitIterationCeiling: result.hitIterationCeiling === true,
        });
      }

      if (!sender.isDestroyed()) {
        sender.send('agent-status', { tabId: effectiveTabId, status: 'idle', message: '' });
      }

      return {
        success: true,
        response: result.response,
        toolResults: result.toolResults,
        history: conversationHistory,
      };
    } catch (err) {
      console.error('[IPC:send-message] Error:', err.message);

      // Map technical errors to user-friendly messages
      let userMessage = err.message;
      if (err.message === 'aborted' || err.message === 'Request aborted') {
        userMessage = '⏱️ Model took too long to respond. This can happen with large context. Try sending a shorter message or use a faster model.';
      } else if (err.message.includes('does not support chat')) {
        userMessage = '⚠️ This model does not support chat. Please select a different model (e.g., llama, deepseek, qwen).';
      } else if (err.message.includes('ECONNREFUSED')) {
        userMessage = '🔌 Cannot connect to Ollama. Please make sure Ollama is running.';
      } else if (Array.isArray(images) && images.length > 0 && /image|vision|multimodal|content.{0,20}type/i.test(err.message)) {
        // Providers word this a dozen different ways ("invalid content type",
        // "model does not support images", a bare 400 mentioning image_url). Rather
        // than let any of them reach the user as raw API noise, name the one thing
        // they can act on: this model can't look at pictures, another one can.
        userMessage = `🖼️ This model can't accept images. Pick a vision-capable model (GPT-5, Claude, Gemini, or a vision Ollama model like llava/qwen2.5-vl) and try again.

${err.message}`;
      }

      if (!sender.isDestroyed()) {
        sender.send('stream-error', { tabId: effectiveTabId, error: userMessage });
        sender.send('agent-status', { tabId: effectiveTabId, status: 'idle', message: '' });
      }

      return {
        success: false,
        error: err.message,
        history: conversationHistory,
      };
    }
  });

  /**
   * Preload (warm up) a model into Ollama's memory ahead of the first real message,
   * so the user doesn't pay full disk-load latency on their first prompt. Best-effort:
   * failures are non-fatal since generation will still trigger a load anyway.
   */
  ipcMain.handle('warm-model', async (event, model) => {
    try {
      if (appSettings.provider !== 'ollama' || !model) {
        return { success: false, skipped: true };
      }
      const ok = await ollamaClient.warmup(model);
      return { success: ok };
    } catch (err) {
      console.error('[IPC:warm-model] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  /**
   * Stop the current generation for a specific tab (see the Per-Tab Agent
   * Registry above) — other tabs keep generating uninterrupted.
   */
  ipcMain.handle('stop-generation', async (event, tabId) => {
    try {
      const effectiveTabId = tabId || 'default';
      cancelMultiAgentRun(effectiveTabId);
      const entry = tabAgents.get(effectiveTabId);
      if (entry) entry.agentCore.stopGeneration();
      cancelPendingInteractions(effectiveTabId);
      return { success: true };
    } catch (err) {
      console.error('[IPC:stop-generation] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  /**
   * Close a tab: stops any in-flight generation for it and discards its
   * AgentCore + client instance so they can be garbage-collected.
   */
  ipcMain.handle('close-tab', (event, tabId) => {
    removeTabAgent(tabId);
    return { success: true };
  });

  /**
   * Renderer's answer to a 'confirm-command-request' event (see
   * makeConfirmCommandCallback above) — resolves the matching pending Promise that
   * run_command is awaiting before it runs a risky-but-allowed command.
   */
  ipcMain.handle('confirm-command-response', (event, { requestId, approved }) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const pending = pendingCommandConfirmations.get(requestId);
    if (!pending) return { success: false, error: 'No pending confirmation for this requestId (it may have already timed out).' };
    pendingCommandConfirmations.delete(requestId);
    pending.resolve(!!approved);
    return { success: true };
  });

  /**
   * Renderer's answer to an 'ask-user-request' event (see makeAskUserCallback
   * above) — resolves the matching pending Promise that ask_user is awaiting.
   * `answer` should be a non-empty string (a clicked option's label, or free text);
   * anything else is treated the same as no response.
   */
  ipcMain.handle('ask-user-response', (event, { requestId, answer }) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const pending = pendingAskUserRequests.get(requestId);
    if (!pending) return { success: false, error: 'No pending question for this requestId (it may have already timed out).' };
    pendingAskUserRequests.delete(requestId);
    pending.resolve(typeof answer === 'string' && answer.trim() ? answer.trim() : null);
    return { success: true };
  });

  // ─── Chat History Handlers ──────────────────────────────────────────────────

  /**
   * Get all chats (metadata only, no messages)
   */
  ipcMain.handle('get-chats', (event, { projectPath } = {}) => {
    let filtered = chats;
    if (projectPath) {
      filtered = chats.filter(c => c.projectPath === projectPath);
    }
    return {
      chats: filtered.map(c => ({
        id: c.id,
        title: c.title,
        model: c.model,
        projectPath: c.projectPath || null,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
        messageCount: c.messages ? c.messages.length : 0,
      })),
      activeChatId,
    };
  });

  /**
   * Get a specific chat with full messages
   */
  ipcMain.handle('get-chat', (event, chatId) => {
    const chat = chats.find(c => c.id === chatId);
    if (!chat) return { success: false, error: 'Chat not found' };
    return { success: true, chat };
  });

  /**
   * Create a new chat
   */
  ipcMain.handle('create-chat', (event, { title, model, projectPath }) => {
    const chat = {
      id: generateId(),
      title: title || 'New Chat',
      model: model || '',
      projectPath: projectPath || null,
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    chats.unshift(chat);  // Add to beginning
    activeChatId = chat.id;
    saveChats();
    return { success: true, chat: { id: chat.id, title: chat.title, model: chat.model, projectPath: chat.projectPath, createdAt: chat.createdAt, updatedAt: chat.updatedAt, messageCount: 0 } };
  });

  /**
   * Update chat title
   */
  ipcMain.handle('update-chat-title', (event, { chatId, title }) => {
    const chat = chats.find(c => c.id === chatId);
    if (!chat) return { success: false, error: 'Chat not found' };
    chat.title = title;
    chat.updatedAt = Date.now();
    saveChats();
    return { success: true };
  });

  /**
   * Delete a chat
   */
  ipcMain.handle('delete-chat', (event, chatId) => {
    const idx = chats.findIndex(c => c.id === chatId);
    if (idx < 0) return { success: false, error: 'Chat not found' };
    chats.splice(idx, 1);
    if (activeChatId === chatId) {
      activeChatId = chats.length > 0 ? chats[0].id : null;
    }
    saveChats();
    return { success: true, activeChatId };
  });

  /**
   * Save/sync chat messages and metadata
   */
  ipcMain.handle('save-chat', (event, { chatId, messages, model, title }) => {
    const chat = chats.find(c => c.id === chatId);
    if (!chat) return { success: false, error: 'Chat not found' };
    if (messages) chat.messages = messages;
    if (model) chat.model = model;
    if (title) chat.title = title;
    chat.updatedAt = Date.now();
    saveChats();
    return { success: true };
  });

  /**
   * Set active chat
   */
  ipcMain.handle('set-active-chat', (event, chatId) => {
    const chat = chats.find(c => c.id === chatId);
    if (!chat) return { success: false, error: 'Chat not found' };
    activeChatId = chatId;
    return { success: true, chat };
  });

  // ─── Multi-Project Handlers ───────────────────────────────────────────────

  /**
   * Add a new project folder via native dialog
   */
  ipcMain.handle('add-project', async () => {
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory', 'createDirectory'],
      title: 'Open Project Folder',
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }
    const folderPath = result.filePaths[0];
    // Check if already added
    const existing = projects.findIndex(p => p.path === folderPath);
    if (existing >= 0) {
      activeProjectIndex = existing;
      saveProjects();
      return { success: true, projects, activeIndex: activeProjectIndex };
    }
    const name = path.basename(folderPath);
    projects.push({ path: folderPath, name });
    activeProjectIndex = projects.length - 1;
    saveProjects();
    return { success: true, projects, activeIndex: activeProjectIndex };
  });

  /**
   * Remove a project by index
   */
  ipcMain.handle('remove-project', (event, index) => {
    if (index < 0 || index >= projects.length) {
      return { success: false, error: 'Invalid index' };
    }
    projects.splice(index, 1);
    // Adjust active index
    if (projects.length === 0) {
      activeProjectIndex = -1;
    } else if (activeProjectIndex >= projects.length) {
      activeProjectIndex = projects.length - 1;
    } else if (activeProjectIndex > index) {
      activeProjectIndex--;
    } else if (activeProjectIndex === index) {
      activeProjectIndex = Math.min(index, projects.length - 1);
    }
    saveProjects();
    return { success: true, projects, activeIndex: activeProjectIndex };
  });

  /**
   * Get all projects and active index
   */
  ipcMain.handle('get-projects', () => {
    return { projects, activeIndex: activeProjectIndex };
  });

  /**
   * Set the active project by index
   */
  ipcMain.handle('set-active-project', (event, index) => {
    if (!Number.isInteger(index) || index < -1 || index >= projects.length) {
      return { success: false, error: 'Invalid index' };
    }
    activeProjectIndex = index;
    saveProjects();
    return { success: true, activeIndex: activeProjectIndex };
  });

  /**
   * List file tree for a given path (recursive, limited depth)
   */
  ipcMain.handle('list-file-tree', async (event, rootPath, maxDepth = 3) => {
    if (!rootPath) return { success: false, error: 'No path provided' };
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const canonicalRoot = canonicalExistingPath(rootPath);
    const isRegisteredProject = canonicalRoot && projects.some((project) => canonicalExistingPath(project.path) === canonicalRoot);
    if (!isRegisteredProject) return { success: false, error: 'File tree is limited to registered projects.' };
    return { success: true, tree: buildFileTree(canonicalRoot, 0, maxDepth), root: canonicalRoot };
  });

  // ─── Attachment Handlers ────────────────────────────────────────────────────
  // "Attach file(s)" / "Attach folder" in the chat input (renderer: attach-file-btn /
  // attach-folder-btn) — like Claude's own file-attachment UI, but reading straight
  // off the local filesystem instead of an upload. The picked path(s) are read here
  // and the renderer injects the returned text into that turn's message before
  // sending — see setupAttachmentListeners()/sendMessage() in app.js.

  /**
   * Native multi-file picker for attachments.
   */
  ipcMain.handle('pick-attachment-files', async (event) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile', 'multiSelections'],
      title: 'Attach File(s)',
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }
    for (const filePath of result.filePaths) {
      const canonical = canonicalExistingPath(filePath);
      if (canonical) approvedAttachmentPaths.add(canonical);
    }
    return { success: true, paths: result.filePaths };
  });

  /**
   * Native folder picker for attachments.
   */
  ipcMain.handle('pick-attachment-folder', async (event) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    const result = await dialog.showOpenDialog(mainWindow, {
      properties: ['openDirectory'],
      title: 'Attach Folder',
    });
    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, canceled: true };
    }
    const canonical = canonicalExistingPath(result.filePaths[0]);
    if (!canonical) return { success: false, error: 'Selected folder is not accessible.' };
    approvedAttachmentRoots.add(canonical);
    return { success: true, path: canonical };
  });

  ipcMain.handle('register-dropped-attachment', (event, filePath) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    try {
      const canonical = canonicalExistingPath(filePath);
      if (!canonical || !fs.statSync(canonical).isFile()) return { success: false, error: 'Dropped item is not an accessible file.' };
      approvedAttachmentPaths.add(canonical);
      return { success: true, path: canonical };
    } catch {
      return { success: false, error: 'Dropped item is not an accessible file.' };
    }
  });

  /**
   * Reads an attached path — a file's content (via agent/tools.js's own read_file,
   * so behavior — the 50KB cap, the "📄 path (size):" header — exactly matches what
   * the agent itself sees when it calls read_file) or, for a folder, a text file
   * tree (via buildFileTree/formatFileTreeAsText above, capped at depth 3 like the
   * project sidebar) — so the model gets an overview without every file's full
   * content being dumped in at once.
   */
  ipcMain.handle('get-attachment-content', async (event, attachedPath) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    if (!attachedPath) return { success: false, error: 'No path provided' };
    try {
      const authorizedPath = authorizeLocalReadPath(attachedPath);
      if (!authorizedPath) return { success: false, error: 'Attachment path was not selected by the user or is outside an approved project/folder.' };
      const stats = fs.statSync(authorizedPath);
      if (stats.isDirectory()) {
        const tree = buildFileTree(authorizedPath, 0, 3);
        const text = tree.length > 0 ? formatFileTreeAsText(tree) : '(empty folder)';
        return { success: true, type: 'folder', content: `[Attached folder: ${authorizedPath}]\n${text}` };
      }
      // Images can't go down the read_file path at all — it would hand the model a
      // screenshot decoded as UTF-8 garbage. They're returned as base64 instead and
      // travel to the model as real image content (see src/shared/messageContent.js).
      if (isImagePath(authorizedPath)) {
        const stat = fs.statSync(authorizedPath);
        if (stat.size > MAX_IMAGE_BYTES) {
          return { success: false, error: `Image is ${(stat.size / 1024 / 1024).toFixed(1)}MB — the limit is ${MAX_IMAGE_BYTES / 1024 / 1024}MB` };
        }
        return {
          success: true,
          type: 'image',
          path: authorizedPath,
          name: path.basename(authorizedPath),
          mediaType: imageMediaType(authorizedPath),
          data: fs.readFileSync(authorizedPath).toString('base64'),
        };
      }

      const content = await agentTools.read_file({ path: authorizedPath }, null);
      return { success: true, type: 'file', content: `[Attached file: ${authorizedPath}]\n${content}` };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  /** Reads a Markdown document for the renderer's local, sanitized preview pane. */
  ipcMain.handle('get-markdown-preview', async (event, markdownPath) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    if (!markdownPath || !/\.(md|markdown|mdown|mkdn)$/i.test(markdownPath)) {
      return { success: false, error: 'Only Markdown files can be previewed.' };
    }
    try {
      const authorizedPath = authorizeLocalReadPath(markdownPath);
      if (!authorizedPath) return { success: false, error: 'Markdown preview is limited to approved attachments and registered projects.' };
      const stats = fs.statSync(authorizedPath);
      if (!stats.isFile()) return { success: false, error: 'Selected Markdown path is not a file.' };
      const MAX_MARKDOWN_PREVIEW_BYTES = 2 * 1024 * 1024;
      if (stats.size > MAX_MARKDOWN_PREVIEW_BYTES) {
        return { success: false, error: `Markdown file is too large to preview (limit: ${MAX_MARKDOWN_PREVIEW_BYTES / 1024 / 1024}MB).` };
      }
      return { success: true, path: authorizedPath, content: fs.readFileSync(authorizedPath, 'utf-8') };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  /**
   * Saves an image pasted (or dropped) into the chat box.
   *
   * Clipboard images have no file on disk anywhere — they're raw bytes — so they're
   * written into the app's own data folder rather than the user's project: a pasted
   * screenshot is a message attachment, not part of their codebase, and dropping
   * stray PNGs into a git repo they're actively working in would be rude. Keeping the
   * file (rather than holding bytes in memory for one turn) also means the agent's
   * own tools can still reach it by path afterwards.
   */
  ipcMain.handle('save-pasted-image', async (event, { bytes, mediaType, name }) => {
    if (!isTrustedAppFrame(event)) return { success: false, error: 'Untrusted renderer frame.' };
    try {
      const buffer = Buffer.from(bytes);
      if (buffer.length === 0) return { success: false, error: 'Empty image' };
      if (buffer.length > MAX_IMAGE_BYTES) {
        return { success: false, error: `Image is ${(buffer.length / 1024 / 1024).toFixed(1)}MB — the limit is ${MAX_IMAGE_BYTES / 1024 / 1024}MB` };
      }

      const dir = path.join(app.getPath('userData'), 'pasted-attachments');
      fs.mkdirSync(dir, { recursive: true });

      const ext = MEDIA_TYPE_EXTENSIONS[mediaType] || '.png';
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safeName = (name || 'pasted-image').replace(/[^\w.-]/g, '_').replace(/\.[^.]*$/, '');
      const fullPath = path.join(dir, `${stamp}-${safeName}${ext}`);
      fs.writeFileSync(fullPath, buffer);

      return {
        success: true,
        path: fullPath,
        name: path.basename(fullPath),
        mediaType: mediaType || 'image/png',
        data: buffer.toString('base64'),
      };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  // ─── Settings Handlers ──────────────────────────────────────────────────────

  /**
   * Get current settings
   */
  ipcMain.handle('get-settings', () => {
    return appSettings;
  });

  /**
   * Get the app's version (from package.json, via Electron's app.getVersion()).
   */
  ipcMain.handle('get-app-version', () => {
    return app.getVersion();
  });

  /**
   * Check GitHub Releases for a newer version than the one currently running, so the
   * UI can show a lightweight "update available" notice. This is a manual-download
   * pointer, not a real silent auto-update: Kode ships unsigned (see the README's
   * `xattr -cr` note), and macOS auto-update (electron-updater/Squirrel.Mac) requires
   * the app to be code-signed — without paying for an Apple Developer ID to sign and
   * notarize builds, an actual in-place auto-update wouldn't reliably work anyway.
   * Fails silently (returns { error }) on any network issue — this should never block
   * or nag the user, just quietly skip the notice.
   */
  ipcMain.handle('check-for-updates', () => {
    return new Promise((resolve) => {
      const options = {
        hostname: 'api.github.com',
        path: `/repos/${GITHUB_REPO}/releases/latest`,
        method: 'GET',
        headers: {
          'User-Agent': 'Kode-App-Update-Check',
          'Accept': 'application/vnd.github+json',
        },
        timeout: 8000,
      };

      const req = https.request(options, (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          try {
            if (res.statusCode !== 200) {
              resolve({ error: `GitHub returned HTTP ${res.statusCode}` });
              return;
            }
            const data = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const latestVersion = String(data.tag_name || '').replace(/^v/i, '').trim();
            const currentVersion = app.getVersion();
            const updateAvailable = !!latestVersion && compareVersions(latestVersion, currentVersion) > 0;
            resolve({
              updateAvailable,
              currentVersion,
              latestVersion: latestVersion || null,
              releaseUrl: data.html_url || `https://github.com/${GITHUB_REPO}/releases/latest`,
            });
          } catch (err) {
            resolve({ error: err.message });
          }
        });
      });

      req.on('error', (err) => resolve({ error: err.message }));
      req.on('timeout', () => { req.destroy(); resolve({ error: 'Request timed out' }); });
      req.end();
    });
  });

  /**
   * Save settings and reconfigure clients
   */
  ipcMain.handle('save-settings', async (event, newSettings) => {
    try {
      const nextSettings = { ...getDefaultSettings(), ...newSettings };
      saveSettings(nextSettings);
      appSettings = nextSettings;

      // Reconfigure Ollama client with new host
      ollamaClient.updateBaseUrl(buildOllamaUrl(appSettings.ollamaHost, appSettings.ollamaPort));

      // Reconfigure cloud clients with their (possibly new) API keys
      deepseekClient.updateApiKey(appSettings.deepseekApiKey || '');
      openaiClient.updateApiKey(appSettings.openaiApiKey || '');
      anthropicClient.updateApiKey(appSettings.anthropicApiKey || '');
      openrouterClient.updateApiKey(appSettings.openrouterApiKey || '');
      freemodelClient.updateApiKey(appSettings.freemodelApiKey || '');
      freemodelClient.updateContextSize(appSettings.freemodelContextSize || 32768);
      customClient.updateApiKey(appSettings.customApiKey || '');
      customClient.updateBaseUrl(appSettings.customBaseUrl || '');
      customClient.updateContextSize(appSettings.customContextSize || 32768);
      lmstudioClient.updateBaseUrl(normalizeLmStudioUrl(appSettings.lmstudioBaseUrl));
      lmstudioClient.updateContextSize(appSettings.lmstudioContextSize || LMSTUDIO_DEFAULT_CONTEXT_SIZE);

      // Propagate the (possibly changed) provider/keys/context-cap to every open
      // tab's own AgentCore + client — see the Per-Tab Agent Registry above.
      reconfigureTabAgentsOnSettingsChange();

      return { success: true, settings: appSettings };
    } catch (err) {
      console.error('[IPC:save-settings] Error:', err.message);
      return { success: false, error: err.message };
    }
  });

  /**
   * Test connection to a specific host (without saving)
   */
  ipcMain.handle('test-connection', async (event, { provider, ollamaHost, ollamaPort, deepseekApiKey, openaiApiKey, anthropicApiKey, openrouterApiKey, freemodelApiKey, customApiKey, customBaseUrl, lmstudioBaseUrl }) => {
    try {
      let testClient;
      switch (provider) {
        case 'deepseek': testClient = new DeepSeekClient(deepseekApiKey || ''); break;
        case 'openai': testClient = new OpenAIClient(openaiApiKey || ''); break;
        case 'anthropic': testClient = new AnthropicClient(anthropicApiKey || ''); break;
        case 'openrouter': testClient = new CustomClient(openrouterApiKey || '', OPENROUTER_BASE_URL); break;
        case 'freemodel': testClient = new CustomClient(freemodelApiKey || '', FREEMODEL_BASE_URL); break;
        case 'custom': testClient = new CustomClient(customApiKey || '', customBaseUrl || ''); break;
        case 'lmstudio': testClient = new CustomClient('', normalizeLmStudioUrl(lmstudioBaseUrl)); break;
        default: testClient = new OllamaClient(buildOllamaUrl(ollamaHost, ollamaPort));
      }
      return await testClient.checkConnection();
    } catch (err) {
      return { connected: false, error: err.message };
    }
  });
}

// ─── App Lifecycle ───────────────────────────────────────────────────────────

/**
 * Resolves the user's real login-shell PATH and merges it into process.env so
 * child processes (run_command / run_tests / quickSyntaxCheck / server spawns)
 * can find tools like node, npm, python3, nmap, etc.
 *
 * Why this exists: when Kode is launched from Finder (or any GUI context), macOS
 * gives it a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin:...) that does NOT
 * include what the user's shell profile (.zshrc / .zprofile / .bashrc / nvm /
 * volta / homebrew etc.) appends — so a command that works perfectly in Terminal
 * ("node", "npm test", "nmap") fails inside Kode with "command not found". A
 * login shell has sourced those profiles, so asking it to echo $PATH recovers
 * the same environment the user actually works in.
 *
 * Deliberately best-effort and cached (once per launch): if the login shell
 * can't be started or times out, we keep whatever PATH we already had — degraded
 * behavior, never a crash. The current PATH is always prepended so any dirs the
 * app was launched with (e.g. PATH additions from `electron . --dev`) win over
 * the shell's, matching normal shell semantics where earlier entries take
 * precedence.
 */
function mergeLoginShellPathIntoEnv() {
  try {
    const shell = process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
    const shellPath = execFileSync(shell, ['-ilc', 'echo "$PATH"'], {
      timeout: 8000,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const shellPathTrimmed = shellPath.trim().split('\n').pop() || ''; // ignore any motd/banner lines
    if (!shellPathTrimmed) return;
    const merged = `${process.env.PATH || ''}${process.env.PATH ? ':' : ''}${shellPathTrimmed}`;
    // De-duplicate while preserving order — /usr/bin and /bin must stay ahead of
    // /opt/homebrew/bin or the system's older tools would shadow homebrew's.
    const seen = new Set();
    const cleaned = merged.split(':').filter((p) => p && !seen.has(p) && (seen.add(p), true));
    process.env.PATH = cleaned.join(':');
  } catch (err) {
    console.warn('[Main] Could not read login-shell PATH (using default):', err.message);
  }
}

app.whenReady().then(() => {
  mergeLoginShellPathIntoEnv();
  loadChats();
  loadProjects();
  registerIPCHandlers();
  createMainWindow();

  // Set macOS dock icon
  if (process.platform === 'darwin') {
    const iconPath = path.join(__dirname, 'icon.png');
    if (fs.existsSync(iconPath)) {
      app.dock.setIcon(nativeImage.createFromPath(iconPath));
    }
  }

  // macOS: re-create window when dock icon is clicked and no windows exist
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

// Quit when all windows are closed (except on macOS)
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// Graceful shutdown — stop generation in every open tab, not just one.
app.on('before-quit', () => {
  stopAllTabAgents();
});
