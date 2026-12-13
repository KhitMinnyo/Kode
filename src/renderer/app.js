/* ============================================================
   Kode — AI Agent  |  Main Application Controller
   ============================================================ */

(() => {
  'use strict';

  const { createMessageElement, createToolCard, createTypingIndicator,
          createWelcomeScreen, createModelOption, renderMarkdown,
          createFileTree } = window.KodeComponents;

  /* ==========================================================
     State
     ========================================================== */
  // "True parallel tabs" (OpenCode-style): each open tab is an independent
  // conversation with its own AgentCore on the main-process side (see main.js's
  // "Per-Tab Agent Registry"), so N tabs can be generating simultaneously in the
  // background while only ONE tab's content is ever rendered into the DOM at a
  // time (the "active"/focused tab) — see renderTabMessages()/switchTab() below.
  // Everything that used to be a single flat state field for "the current
  // conversation" now lives on a per-tab object (see createTabState()); only
  // things that are genuinely app-wide (the model dropdown's live selection, the
  // shared project list, the shared chat list) stay directly on `state`.
  const state = {
    currentModel: null,
    tabs: [],                  // Array of per-tab conversation state — see createTabState()
    activeTabIndex: -1,
    projects: [],              // Array of { path, name } — shared across all tabs
    activeChatId: null,        // mirrors the focused tab's chatId (sidebar "active" highlight)
    activeProjectIndex: -1,    // mirrors the focused tab's projectIndex (sidebar highlight + the
                               // Memory/Processes panels, which aren't tab-aware — see switchTab())
    chatList: [],              // Array of { id, title, model, createdAt, updatedAt, messageCount }
    _statusTimer: null,        // ONE shared interval; redraws the header from the focused tab's timer fields
  };

  let _tabIdCounter = 0;

  /**
   * One entry per open tab — an independent conversation that can keep
   * generating in the background while a different tab is focused. Everything
   * a single conversation needs to track (history, in-flight streaming state,
   * staged attachments, its own elapsed-time/token counters) lives here instead
   * of on the shared `state` object, so two tabs never race on the same fields.
   */
  function createTabState({ projectIndex = -1, projectPath = null, projectName = null } = {}) {
    return {
      id: `tab_${Date.now().toString(36)}_${(_tabIdCounter++).toString(36)}`,
      projectIndex,
      projectPath,
      projectName,
      chatId: null,
      model: null,
      conversationHistory: [],   // { role, content }
      draft: '',                 // Unsent composer text, isolated per tab
      isGenerating: false,
      currentAssistantMessage: '',
      currentAssistantEl: null,  // DOM element — detached while backgrounded, live in #messages-container once focused
      toolResults: [],           // accumulates during a single response
      attachments: [],           // Staged files/folders for the next message: { id, path, name, type, content, status, error }
      _attachmentIdCounter: 0,
      userHasScrolled: false,
      planProgressResult: null, // raw write_plan result text, re-applied to the right panel on focus
      lastError: null,          // set when a background tab's generation fails; surfaced once the user focuses it
      _statusStartTime: null,
      _lastStatusKind: null,     // 'thinking' | 'tool' | 'generating' — lets updateAgentStatus() detect a new step
      _tokenCount: 0,
      autoContinueCount: 0,      // consecutive safety-limit auto-continues so far — see maybeAutoContinue()
    };
  }

  /** The tab currently shown in #messages-container, or null before any tab exists. */
  function activeTab() {
    return state.tabs[state.activeTabIndex] || null;
  }

  /** Looks up a tab by id — used to route a tabId-tagged stream event to the right (possibly backgrounded) tab. */
  function findTabById(tabId) {
    return state.tabs.find((t) => t.id === tabId) || null;
  }

  /** Human-readable label per provider — shared by the connection status pill and Settings. */
  const PROVIDER_LABELS = { ollama: 'Ollama', lmstudio: 'LM Studio', deepseek: 'DeepSeek', openai: 'OpenAI', anthropic: 'Claude', openrouter: 'OpenRouter', freemodel: 'FreeModel', custom: 'Custom API' };

  /**
   * Basic debounce — delays invoking `fn` until `wait` ms have passed without
   * another call. Used to avoid firing a model-warmup request for every model the
   * user's mouse passes over while scrubbing through the dropdown.
   */
  function debounce(fn, wait) {
    let timer = null;
    return (...args) => {
      clearTimeout(timer);
      timer = setTimeout(() => fn(...args), wait);
    };
  }

  const warmModelDebounced = debounce((model) => {
    window.kode.warmModel(model).catch(() => {});
  }, 500);

  // Model-name substrings known to support a much larger context window than Kode's
  // default 16K cap. This is a best-effort local heuristic (not queried from Ollama,
  // since num_ctx capability isn't reliably reported) — used only to surface a hint
  // pointing the user at Settings, never to change anything automatically.
  const KNOWN_LARGE_CONTEXT_MODELS = [
    { match: /qwen3\.6/i, tokens: 262144, label: '256K' },
    { match: /qwen2\.5|qwen3/i, tokens: 131072, label: '128K' },
    { match: /llama3\.1|llama3\.2|llama3\.3/i, tokens: 131072, label: '128K' },
    { match: /mistral-nemo/i, tokens: 131072, label: '128K' },
    { match: /command-r/i, tokens: 131072, label: '128K' },
  ];

  /**
   * Show a small, dismiss-by-navigating hint when the selected model is known to
   * support far more context than the current Settings cap — points the user at
   * Settings rather than silently changing anything on their behalf.
   */
  async function updateContextHint() {
    const hintEl = document.getElementById('context-hint');
    if (!hintEl) return;

    const known = state.currentModel && KNOWN_LARGE_CONTEXT_MODELS.find(k => k.match.test(state.currentModel));
    if (!known) {
      hintEl.hidden = true;
      return;
    }

    try {
      const settings = await window.kode.getSettings();
      const currentCap = settings.maxContextTokens || 16384;
      if (currentCap >= known.tokens) {
        hintEl.hidden = true;
        return;
      }
      hintEl.innerHTML = `💡 This model supports up to <strong>${known.label}</strong> context — Kode is capped at <strong>${currentCap.toLocaleString()}</strong>. Click to raise it in Settings.`;
      hintEl.hidden = false;
    } catch {
      hintEl.hidden = true;
    }
  }

  /* ==========================================================
     DOM References
     ========================================================== */
  const $ = (sel) => document.querySelector(sel);
  const messagesContainer = () => $('#messages-container');
  const modelSelect       = () => $('#model-select');
  const messageInput      = () => $('#message-input');
  const sendBtn           = () => $('#send-btn');
  const stopBtn           = () => $('#stop-btn');
  const statusDot         = () => $('#status-dot');
  const statusLabel       = () => $('#status-label');
  const chatTitle         = () => $('#chat-title');
  const newChatBtn        = () => $('#new-chat-btn');
  const openFolderBtn     = () => $('#open-folder-btn');
  const rightPanelFiles   = () => $('#right-panel-files');
  const attachmentsRow    = () => $('#attachments-row');
  const attachFileBtn     = () => $('#attach-file-btn');
  const attachFolderBtn   = () => $('#attach-folder-btn');

  /* ==========================================================
     Initialisation
     ========================================================== */
  document.addEventListener('DOMContentLoaded', init);

  async function init() {
    showWelcome();
    setupInputListeners();
    setupStreamListeners();
    setupSettingsListeners();
    setupMemoryListeners();
    setupProcessesListeners();
    setupCommandConfirmListener();
    setupAskUserListener();
    setupAttachmentListeners();
    setupPanelResizers();
    setupPreview();
    loadAppVersion();
    setupUpdateBanner();
    checkForUpdates();
    await checkConnection();
    await loadModels();
    await loadProjectFolder();
    setupFolderListeners();
    await loadChatList();

    // Create the initial tab, bound to whichever project was active last
    // session (loadProjectFolder() above restores state.activeProjectIndex
    // from disk) — matches the pre-tabs app's startup behavior of showing the
    // welcome screen with the last-used project already selected in the sidebar.
    const restoredProject = state.activeProjectIndex >= 0 ? state.projects[state.activeProjectIndex] : null;
    const initialTab = createTabState({
      projectIndex: state.activeProjectIndex,
      projectPath: restoredProject ? restoredProject.path : null,
      projectName: restoredProject ? restoredProject.name : null,
    });
    initialTab.model = state.currentModel;
    state.tabs.push(initialTab);
    state.activeTabIndex = 0;
    renderTabBar();

    // Retry connection check every 5 seconds
    setInterval(checkConnection, 5000);
  }

  /**
   * Fetch and display the app version next to the "Kode" logo text.
   * Sourced live from package.json (via Electron's app.getVersion()), so it
   * always stays correct as the version bumps — never hardcode it here.
   */
  async function loadAppVersion() {
    try {
      const version = await window.kode.getAppVersion();
      const el = document.getElementById('app-version');
      if (el && version) el.textContent = `v${version}`;
    } catch {
      // Non-critical — just leave the badge empty if this fails.
    }
  }

  /**
   * Wires up the two dismiss actions on the update-available banner (see index.html):
   * "Not now" just hides it for this session — nothing is remembered, so it shows
   * again next launch as long as this version is still the latest. "Skip this
   * version" remembers the version so it never nags about that SAME release again,
   * but still shows up once an even newer one is published.
   */
  function setupUpdateBanner() {
    const banner = () => document.getElementById('update-banner');

    document.getElementById('update-banner-not-now')?.addEventListener('click', () => {
      const b = banner();
      if (b) b.hidden = true;
    });

    document.getElementById('update-banner-skip')?.addEventListener('click', () => {
      const b = banner();
      if (!b) return;
      try { localStorage.setItem('kode-dismissed-update-version', b.dataset.version || ''); } catch { /* ignore */ }
      b.hidden = true;
    });
  }

  /**
   * Check GitHub Releases for a newer version and, if one exists and the user hasn't
   * already dismissed that exact version, show the update banner with a link to it.
   * Not a silent auto-update — see main.js's check-for-updates handler for why.
   */
  async function checkForUpdates() {
    try {
      const result = await window.kode.checkForUpdates();
      if (!result || !result.updateAvailable || !result.latestVersion) return;

      let dismissedVersion = '';
      try { dismissedVersion = localStorage.getItem('kode-dismissed-update-version') || ''; } catch { /* ignore */ }
      if (dismissedVersion === result.latestVersion) return;

      const banner = document.getElementById('update-banner');
      const text = document.getElementById('update-banner-text');
      const link = document.getElementById('update-banner-link');
      if (!banner || !text || !link) return;

      text.textContent = `🔔 v${result.latestVersion} available`;
      link.href = result.releaseUrl;
      banner.dataset.version = result.latestVersion;
      banner.hidden = false;
    } catch {
      // Non-critical — GitHub unreachable, rate-limited, offline, etc. Fail silently;
      // never block startup or bother the user over a check that couldn't complete.
    }
  }

  /**
   * Wires up the two thin draggable dividers (see index.html's .panel-resizer
   * elements) that let the user resize the left sidebar and the right project-files
   * panel by dragging — the middle chat column just fills whatever space is left
   * (it's `flex: 1`), so widening one side naturally narrows it back down.
   * Widths are stored as CSS custom properties (--sidebar-width / --right-panel-width)
   * on <html> and persisted to localStorage so they stick across restarts; falls back
   * to the CSS defaults if localStorage is unavailable or empty.
   */
  function setupPanelResizers() {
    const DEFAULT_MIN = 200;
    const DEFAULT_MAX = 560;

    const configs = [
      { id: 'sidebar-resizer', cssVar: '--sidebar-width', storageKey: 'kode-sidebar-width', invert: false },
      { id: 'right-panel-resizer', cssVar: '--right-panel-width', storageKey: 'kode-right-panel-width', invert: true },
      // The preview shows a whole app, so it gets a wider ceiling than the text panels.
      { id: 'preview-resizer', cssVar: '--preview-panel-width', storageKey: 'kode-preview-width', invert: true, min: 320, max: 900 },
    ];

    configs.forEach(({ id, cssVar, storageKey, invert, min, max }) => {
      const MIN_WIDTH = min || DEFAULT_MIN;
      const MAX_WIDTH = max || DEFAULT_MAX;
      const handle = document.getElementById(id);
      if (!handle) return;

      // Restore a previously-saved width, if any.
      try {
        const saved = parseInt(localStorage.getItem(storageKey), 10);
        if (Number.isFinite(saved) && saved >= MIN_WIDTH && saved <= MAX_WIDTH) {
          document.documentElement.style.setProperty(cssVar, `${saved}px`);
        }
      } catch { /* ignore — just use the CSS default */ }

      let startX = 0;
      let startWidth = 0;

      function onMouseMove(e) {
        const delta = invert ? startX - e.clientX : e.clientX - startX;
        const newWidth = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + delta));
        document.documentElement.style.setProperty(cssVar, `${newWidth}px`);
      }

      function onMouseUp() {
        document.removeEventListener('mousemove', onMouseMove);
        document.removeEventListener('mouseup', onMouseUp);
        handle.classList.remove('dragging');
        document.body.classList.remove('resizing-panel');

        const finalWidth = parseInt(
          getComputedStyle(document.documentElement).getPropertyValue(cssVar),
          10
        );
        try {
          if (Number.isFinite(finalWidth)) localStorage.setItem(storageKey, String(finalWidth));
        } catch { /* non-critical — resizing still works this session */ }
      }

      handle.addEventListener('mousedown', (e) => {
        e.preventDefault();
        startX = e.clientX;
        startWidth = parseInt(
          getComputedStyle(document.documentElement).getPropertyValue(cssVar),
          10
        ) || 0;
        handle.classList.add('dragging');
        document.body.classList.add('resizing-panel');
        document.addEventListener('mousemove', onMouseMove);
        document.addEventListener('mouseup', onMouseUp);
      });

      // Double-click to reset back to the CSS default.
      handle.addEventListener('dblclick', () => {
        document.documentElement.style.removeProperty(cssVar);
        try { localStorage.removeItem(storageKey); } catch { /* ignore */ }
      });
    });
  }

  /* ==========================================================
     Connection
     ========================================================== */
  async function checkConnection() {
    try {
      const result = await window.kode.checkConnection();
      updateConnectionUI(result.connected, result.provider);
      return result.connected;
    } catch {
      updateConnectionUI(false);
      return false;
    }
  }

  function updateConnectionUI(connected, provider) {
    const dot = statusDot();
    const label = statusLabel();
    if (!dot || !label) return;

    const providerLabel = PROVIDER_LABELS[provider] || 'Ollama';

    if (connected) {
      dot.classList.add('connected');
      label.textContent = `${providerLabel} Connected`;
    } else {
      dot.classList.remove('connected');
      label.textContent = `${providerLabel} Disconnected`;
    }
  }

  /* ==========================================================
     Models
     ========================================================== */
  async function loadModels() {
    const select = modelSelect();
    if (!select) return;

    try {
      const result = await window.kode.listModels();
      let models = result?.models || result || [];
      const previousModel = state.currentModel;
      select.innerHTML = '';

      // Filter out embedding models that don't support chat
      const embedPatterns = ['embed', 'nomic-embed', 'all-minilm', 'bge-', 'e5-', 'gte-'];
      models = models.filter(m => {
        const name = m.name.toLowerCase();
        return !embedPatterns.some(p => name.includes(p));
      });

      if (!models || models.length === 0) {
        const opt = document.createElement('option');
        opt.textContent = 'No models found';
        opt.disabled = true;
        select.appendChild(opt);
        return;
      }

      models.forEach((m) => {
        select.appendChild(createModelOption(m));
      });

      const selectedModel = models.find((model) => model.name === previousModel) || models[0];
      state.currentModel = selectedModel.name;
      select.value = selectedModel.name;
      const tab = activeTab();
      if (tab) tab.model = selectedModel.name;
      updateChatTitle();
      updateContextHint();

      // Speculatively warm the default model so the first message doesn't pay
      // full disk-load latency. Fire-and-forget — failures are non-fatal.
      window.kode.warmModel(state.currentModel).catch(() => {});
    } catch (err) {
      console.error('Failed to load models:', err);
      const opt = document.createElement('option');
      opt.textContent = 'Error loading models';
      opt.disabled = true;
      select.innerHTML = '';
      select.appendChild(opt);
    }
  }

  function updateChatTitle() {
    const el = chatTitle();
    if (!el) return;
    if (!state.currentModel) {
      el.textContent = 'No model selected';
      return;
    }
    const modelLower = state.currentModel.toLowerCase();
    const isSecModel = ['deephat', 'dolphin', 'uncensored', 'abliterated', 'evil'].some(k => modelLower.includes(k));
    el.replaceChildren(document.createTextNode('Model: '));
    const modelName = document.createElement('strong');
    modelName.textContent = state.currentModel;
    el.append(modelName);
    if (isSecModel) {
      const badge = document.createElement('span');
      badge.textContent = ' Red Team';
      badge.style.cssText = 'background:linear-gradient(135deg,#ff4444,#cc0000);color:#fff;padding:2px 8px;border-radius:10px;font-size:11px;margin-left:8px;';
      el.append(badge);
    }
  }

  /* ==========================================================
     Welcome Screen
     ========================================================== */
  function showWelcome() {
    const container = messagesContainer();
    if (!container) return;
    container.innerHTML = '';
    const welcome = createWelcomeScreen();
    container.appendChild(welcome);

    // Attach prompt-card click handlers
    welcome.querySelectorAll('.prompt-card').forEach((card) => {
      card.addEventListener('click', () => {
        const prompt = card.dataset.prompt;
        if (prompt) {
          const input = messageInput();
          if (input) input.value = prompt;
          sendMessage();
        }
      });
    });
  }

  function removeWelcome() {
    const el = $('#welcome-screen');
    if (el) el.remove();
  }

  /* ==========================================================
     Tabs — one independent conversation per tab, any number of which can be
     generating in the background at once. Only switchTab()/closeTab()/newTab()
     ever touch #messages-container directly; everything else that streams in
     for a tab (see setupStreamListeners()) updates that tab's own state and
     only touches the DOM when that tab happens to be the focused one.
     ========================================================== */

  /** Rebuilds #messages-container from a tab's own history — the "load a conversation into view" step shared by switchTab()/loadChatIntoTab(). */
  function renderTabMessages(tab) {
    const container = messagesContainer();
    if (!container) return;
    container.innerHTML = '';

    if (tab.conversationHistory.length === 0 && !tab.isGenerating) {
      showWelcome();
      return;
    }

    tab.conversationHistory.forEach((msg) => {
      const el = createMessageElement(msg.role, msg.role === 'assistant' ? '' : msg.content);
      if (msg.role === 'assistant') {
        const bubble = el.querySelector('.message-bubble');
        if (bubble) {
          const md = renderMarkdown(msg.content);
          bubble.innerHTML = '';
          bubble.appendChild(md);
        }
      }
      container.appendChild(el);
    });

    if (tab.isGenerating && tab.currentAssistantEl) {
      // Re-attach the in-progress element that was being kept up to date while
      // this tab was in the background — the user sees exactly where it's at.
      container.appendChild(tab.currentAssistantEl);
    } else if (tab.isGenerating) {
      container.appendChild(createTypingIndicator());
    }

    scrollToBottom();
  }

  /** Re-applies a tab's cached plan-progress (from its last write_plan call) to the right panel, or hides the section if it never had one. */
  function restorePlanProgress(tab) {
    if (!tab.planProgressResult) {
      resetPlanProgress();
      return;
    }
    updatePlanProgressFromResult(tab.planProgressResult);
  }

  /** Draws the tab strip above the chat header. Re-render this any time a tab is added/removed/renamed or its busy state changes. */
  function renderTabBar() {
    const bar = document.getElementById('tab-bar');
    if (!bar) return;
    bar.innerHTML = '';

    state.tabs.forEach((tab, index) => {
      const pill = document.createElement('div');
      pill.className = 'tab-pill' + (index === state.activeTabIndex ? ' active' : '');

      const icon = document.createElement('span');
      icon.className = 'tab-pill-icon';
      icon.textContent = tab.projectIndex >= 0 ? '📁' : '💬';

      const label = document.createElement('span');
      label.className = 'tab-pill-label';
      const chatMeta = tab.chatId ? state.chatList.find((c) => c.id === tab.chatId) : null;
      label.textContent = tab.projectName || (chatMeta && chatMeta.title) || 'New Tab';
      label.title = tab.projectPath || '';

      const busy = document.createElement('span');
      busy.className = 'tab-pill-busy';
      busy.hidden = !tab.isGenerating;
      busy.title = 'Generating…';

      const close = document.createElement('button');
      close.className = 'tab-pill-close';
      close.textContent = '✕';
      close.title = 'Close tab';

      pill.append(icon, label, busy, close);

      pill.addEventListener('click', (e) => {
        if (e.target === close) return;
        switchTab(index);
      });
      close.addEventListener('click', (e) => {
        e.stopPropagation();
        closeTab(index);
      });

      bar.appendChild(pill);
    });

    const addBtn = document.createElement('button');
    addBtn.className = 'tab-bar-add-btn';
    addBtn.title = 'New tab';
    addBtn.textContent = '＋';
    addBtn.addEventListener('click', () => newTab());
    bar.appendChild(addBtn);
  }

  /**
   * Focuses a different (already-open) tab: swaps which tab's state drives the
   * DOM, without touching any other tab's in-flight generation.
   */
  async function switchTab(index) {
    if (index === state.activeTabIndex) return;
    if (index < 0 || index >= state.tabs.length) return;

    const previousTab = activeTab();
    const input = messageInput();
    if (previousTab && input) previousTab.draft = input.value;

    state.activeTabIndex = index;
    const tab = activeTab();
    if (!tab) return;

    if (input) {
      input.value = tab.draft || '';
      autoResize();
    }

    // Mirror onto the legacy globals a few panels still read directly.
    state.activeChatId = tab.chatId;
    state.activeProjectIndex = tab.projectIndex;

    if (tab.model) {
      state.currentModel = tab.model;
      const select = modelSelect();
      if (select && Array.from(select.options).some((option) => option.value === tab.model)) select.value = tab.model;
    }
    updateChatTitle();

    // The Memory/Processes panels and a few other bits key off main.js's single
    // global "active project" (they were never made tab-aware) — keep it synced
    // to whichever tab now has focus so those panels show the right project.
    try { await window.kode.setActiveProject(tab.projectIndex); } catch { /* non-critical */ }

    renderAttachments();
    setGeneratingUI(tab, tab.isGenerating);
    renderTabMessages(tab);
    restorePlanProgress(tab);
    refreshRightPanelFiles();
    renderTabBar();

    document.querySelectorAll('.chat-item').forEach((el) => {
      el.classList.toggle('active', el.dataset.chatId === tab.chatId);
    });
    document.querySelectorAll('.project-item').forEach((el, i) => {
      el.classList.toggle('active', i === tab.projectIndex);
    });

    if (tab.lastError) {
      const err = tab.lastError;
      tab.lastError = null;
      appendError(err);
    }
  }

  /** Opens a brand-new tab (optionally bound to a project and/or an existing chat) and focuses it. */
  async function newTab({ projectIndex = -1, chatId = null } = {}) {
    const project = projectIndex >= 0 ? state.projects[projectIndex] : null;
    const tab = createTabState({
      projectIndex,
      projectPath: project ? project.path : null,
      projectName: project ? project.name : null,
    });
    tab.model = state.currentModel;
    state.tabs.push(tab);

    // The new tab's index is always different from whatever's currently
    // focused (it was just pushed onto the end), so switchTab()'s
    // already-there guard never fires here — no special-casing needed.
    await switchTab(state.tabs.length - 1);

    if (chatId) {
      await loadChatIntoTab(tab, chatId);
    }
    renderTabBar();
    return tab;
  }

  /** Loads a saved chat's messages into a given tab (which may or may not currently be focused) and refreshes the DOM only if it is. */
  async function loadChatIntoTab(tab, chatId) {
    try {
      const result = await window.kode.setActiveChat(chatId);
      if (!result.success || !result.chat) return;

      tab.chatId = result.chat.id;
      tab.conversationHistory = result.chat.messages || [];
      tab.currentAssistantMessage = '';
      tab.currentAssistantEl = null;
      tab.toolResults = [];
      tab.isGenerating = false;
      tab.attachments = [];
      if (result.chat.model) tab.model = result.chat.model;

      if (result.chat.projectPath) {
        const pIndex = state.projects.findIndex((p) => p.path === result.chat.projectPath);
        if (pIndex >= 0) {
          tab.projectIndex = pIndex;
          tab.projectPath = state.projects[pIndex].path;
          tab.projectName = state.projects[pIndex].name;
        }
      }

      if (tab === activeTab()) {
        state.activeChatId = tab.chatId;
        state.activeProjectIndex = tab.projectIndex;
        renderAttachments();
        setGeneratingUI(tab, false);
        resetPlanProgress();
        renderTabMessages(tab);

        if (tab.model) {
          const select = modelSelect();
          if (select && Array.from(select.options).some((option) => option.value === tab.model)) {
            select.value = tab.model;
            state.currentModel = tab.model;
            updateChatTitle();
          }
        }

        try { await window.kode.setActiveProject(tab.projectIndex); } catch { /* non-critical */ }

        document.querySelectorAll('.chat-item').forEach((el) => {
          el.classList.toggle('active', el.dataset.chatId === chatId);
        });
      }

      renderTabBar();
    } catch (err) {
      console.error('Failed to load chat into tab:', err);
    }
  }

  /** Focuses the tab already open for a project, binds an empty focused tab to it, or opens a new tab — used by the project sidebar's header click. */
  async function openProjectTab(index) {
    const existing = state.tabs.findIndex((t) => t.projectIndex === index);
    if (existing >= 0) {
      await switchTab(existing);
      return;
    }

    const current = activeTab();
    if (current && !current.isGenerating && current.projectIndex === -1 && !current.chatId && current.conversationHistory.length === 0 && !current.draft.trim()) {
      const project = state.projects[index];
      if (!project) return;
      current.projectIndex = index;
      current.projectPath = project.path;
      current.projectName = project.name;
      state.activeProjectIndex = index;
      try { await window.kode.setActiveProject(index); } catch { /* non-critical */ }
      renderTabBar();
      refreshRightPanelFiles();
      return;
    }

    await newTab({ projectIndex: index });
  }

  /** Closes a tab: stops any in-flight generation for it on the main-process side, then focuses a neighboring tab (always keeping at least one tab open). */
  async function closeTab(index) {
    const tab = state.tabs[index];
    if (!tab) return;

    try { await window.kode.closeTab(tab.id); } catch { /* non-critical */ }

    const wasActive = index === state.activeTabIndex;
    state.tabs.splice(index, 1);

    if (state.tabs.length === 0) {
      await newTab();
      return;
    }

    if (wasActive) {
      const nextIndex = Math.min(index, state.tabs.length - 1);
      state.activeTabIndex = -1; // force switchTab() to treat this as a real switch
      await switchTab(nextIndex);
    } else {
      if (index < state.activeTabIndex) state.activeTabIndex--;
      renderTabBar();
    }
  }

  /* ==========================================================
     Input Handling
     ========================================================== */
  function setupInputListeners() {
    // Send button
    const btn = sendBtn();
    if (btn) btn.addEventListener('click', () => sendMessage());

    // Stop button
    const stop = stopBtn();
    if (stop) stop.addEventListener('click', stopGeneration);

    // Textarea: Enter to send, Shift+Enter for newline, auto-resize
    const input = messageInput();
    if (input) {
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          sendMessage();
        }
      });
      input.addEventListener('input', () => {
        autoResize();
        const tab = activeTab();
        if (tab) tab.draft = input.value;
      });
    }

    // New chat
    const nc = newChatBtn();
    if (nc) nc.addEventListener('click', newChat);

    // Context-window hint — click to jump straight to Settings
    const contextHint = document.getElementById('context-hint');
    if (contextHint) contextHint.addEventListener('click', openSettings);

    // Model change
    const ms = modelSelect();
    if (ms) {
      ms.addEventListener('change', (e) => {
        state.currentModel = e.target.value;
        const tab = activeTab();
        if (tab) tab.model = state.currentModel;
        updateChatTitle();
        // Warm the newly selected model in the background so it's ready by the time
        // the user actually sends a message. Debounced so quickly scrubbing through
        // several models in the dropdown doesn't fire a warmup for each one — only
        // the one the user actually settles on.
        warmModelDebounced(state.currentModel);
        updateContextHint();
      });
    }

    // Scroll tracking — detect if user scrolled up (per-tab, since each tab has its own scroll position)
    const mc = messagesContainer();
    if (mc) {
      mc.addEventListener('scroll', () => {
        const tab = activeTab();
        if (!tab) return;
        const { scrollTop, scrollHeight, clientHeight } = mc;
        tab.userHasScrolled = (scrollHeight - scrollTop - clientHeight) > 60;
      });
    }
  }

  function autoResize() {
    const input = messageInput();
    if (!input) return;
    input.style.height = 'auto';
    input.style.height = Math.min(input.scrollHeight, 200) + 'px';
  }

  /* ==========================================================
     Attachments — "attach file(s)" / "attach folder", like Claude's own file
     attachment UI. Staged items show as removable chips above the input; on send,
     their content (read via main.js's get-attachment-content, which reuses
     agent/tools.js's own read_file/folder-tree logic) is appended to what the
     MODEL receives, while the chat itself keeps showing just the user's typed text
     plus small static chips — never the raw file content — so attaching a big file
     doesn't balloon the conversation the way un-collapsed tool cards used to.
     ========================================================== */
  function setupAttachmentListeners() {
    const fileBtn = attachFileBtn();
    if (fileBtn) fileBtn.addEventListener('click', async () => {
      try {
        const result = await window.kode.pickAttachmentFiles();
        if (result.success && result.paths) {
          result.paths.forEach((p) => addAttachment(p));
        }
      } catch (err) {
        console.error('Attach file(s) failed:', err);
      }
    });

    const folderBtn = attachFolderBtn();
    if (folderBtn) folderBtn.addEventListener('click', async () => {
      try {
        const result = await window.kode.pickAttachmentFolder();
        if (result.success && result.path) {
          addAttachment(result.path);
        }
      } catch (err) {
        console.error('Attach folder failed:', err);
      }
    });

    // Event delegation for each chip's remove (✕) button
    const row = attachmentsRow();
    if (row) row.addEventListener('click', (e) => {
      const removeBtn = e.target.closest('.attachment-chip-remove');
      if (removeBtn) removeAttachment(removeBtn.dataset.id);
    });

    setupPasteAndDrop();
  }

  /**
   * Paste and drag-and-drop into the chat box — the other two ways people expect to
   * attach something, neither of which existed: the input had no paste handler at
   * all, so a copied file or a screenshot on the clipboard silently did nothing and
   * only plain text ever made it in.
   *
   * Both routes end up in stageAttachedFile(), because the two cases they produce are
   * the same two: a file that exists on disk (copied in Finder/Explorer, or dragged
   * from a folder) which can be staged by path like any other attachment, and raw
   * image bytes from the clipboard with no path anywhere, which have to be written
   * out before they can be attached at all.
   */
  function setupPasteAndDrop() {
    const inputEl = messageInput();
    if (inputEl) {
      inputEl.addEventListener('paste', async (e) => {
        const items = e.clipboardData ? Array.from(e.clipboardData.items || []) : [];
        const fileItems = items.filter((item) => item.kind === 'file');
        // No files on the clipboard — an ordinary text paste. Left entirely alone, so
        // typing and pasting text behaves exactly as it always has.
        if (fileItems.length === 0) return;

        e.preventDefault();
        for (const item of fileItems) {
          const file = item.getAsFile();
          if (file) await stageAttachedFile(file);
        }
      });
    }

    // Dropping a file anywhere in an Electron window makes the window NAVIGATE to that
    // file by default, replacing the whole app with it. Suppressing that at the window
    // level is what makes drag-and-drop safe to offer at all.
    window.addEventListener('dragover', (e) => e.preventDefault());
    window.addEventListener('drop', (e) => e.preventDefault());

    const dropZone = document.querySelector('.main-content') || document.querySelector('.input-area');
    if (!dropZone) return;

    let dragDepth = 0; // dragenter/dragleave also fire for child elements — count depth
    dropZone.addEventListener('dragenter', (e) => {
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return;
      dragDepth++;
      dropZone.classList.add('drag-over');
    });
    dropZone.addEventListener('dragover', (e) => { e.preventDefault(); });
    dropZone.addEventListener('dragleave', () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) dropZone.classList.remove('drag-over');
    });
    dropZone.addEventListener('drop', async (e) => {
      e.preventDefault();
      dragDepth = 0;
      dropZone.classList.remove('drag-over');
      const files = e.dataTransfer ? Array.from(e.dataTransfer.files || []) : [];
      for (const file of files) await stageAttachedFile(file);
    });
  }

  /**
   * Stages one pasted/dropped File. A file that lives on disk is attached by path, so
   * it behaves identically to one picked with the 📎 button (and the agent's own tools
   * can reach it later); clipboard image data has no path, so it gets written to the
   * app's data folder first — never into the user's project, which is theirs.
   */
  async function stageAttachedFile(file) {
    // Electron 32 removed File.path; webUtils.getPathForFile (exposed in preload) is
    // the only way left to resolve a dropped file to a real path.
    const filePath = window.kode.getPathForFile ? window.kode.getPathForFile(file) : '';
    if (filePath) {
      addAttachment(filePath);
      return;
    }

    if (!file.type || !file.type.startsWith('image/')) {
      appendError(`Couldn't attach "${file.name || 'that item'}" — only files on disk and images can be attached.`);
      return;
    }
    await addPastedImage(file);
  }

  /** Writes clipboard image bytes to disk via main.js and stages the result as a chip. */
  function addPastedImage(file) {
    const tab = activeTab();
    if (!tab) return;

    const id = String(++tab._attachmentIdCounter);
    const name = file.name || 'Pasted image';
    const entry = {
      id, path: null, name, type: 'image', content: null,
      data: null, mediaType: file.type || 'image/png', previewUrl: null,
      status: 'loading', error: null,
    };
    tab.attachments.push(entry);
    renderAttachments();

    entry.pending = (async () => {
      try {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const result = await window.kode.savePastedImage(bytes, file.type || 'image/png', name);
        const current = tab.attachments.find(a => a.id === id);
        if (!current) return; // removed while saving
        if (result.success) {
          current.path = result.path;
          current.name = result.name;
          current.mediaType = result.mediaType;
          current.data = result.data;
          current.previewUrl = `data:${result.mediaType};base64,${result.data}`;
          current.status = 'ready';
        } else {
          current.status = 'error';
          current.error = result.error || 'Failed to save image';
        }
      } catch (err) {
        const current = tab.attachments.find(a => a.id === id);
        if (current) {
          current.status = 'error';
          current.error = err.message || String(err);
        }
      }
      renderAttachments();
    })();
    return entry.pending;
  }

  /* ==========================================================
     Preview panel — a live <webview> of the running project
     ----------------------------------------------------------
     Renders the project the way a browser would (via a hardened Electron
     <webview>, see will-attach-webview in main.js) beside the chat, and closes
     the loop back to the agent: console errors and failed loads from the previewed
     page can be sent into the chat with one click, and the rendered page can be
     screenshotted straight into an image attachment the model can see.
     ========================================================== */

  const preview = {
    open: false,
    mode: 'web',         // 'web' | 'markdown'
    webview: null,      // the <webview> element, created lazily on first open
    url: '',
    markdownPath: '',
    markdownName: '',
    errors: [],         // { kind, text, source, line } captured from the page
    injected: false,    // whether the page-error hook has been installed this load
  };

  const previewPanel   = () => document.getElementById('preview-panel');
  const previewStage   = () => document.getElementById('preview-stage');
  const previewResizer = () => document.getElementById('preview-resizer');

  function setupPreview() {
    const toggle = document.getElementById('preview-toggle-btn');
    if (toggle) toggle.addEventListener('click', () => togglePreview());

    const on = (id, ev, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(ev, fn); };

    on('preview-close', 'click', closePreview);
    on('preview-reload', 'click', () => {
      if (preview.mode === 'markdown') reloadMarkdownPreview();
      else if (preview.webview) { clearPreviewErrors(); preview.webview.reload(); }
    });
    on('preview-back', 'click', () => { if (preview.webview && preview.webview.canGoBack()) preview.webview.goBack(); });
    on('preview-forward', 'click', () => { if (preview.webview && preview.webview.canGoForward()) preview.webview.goForward(); });
    on('preview-open-external', 'click', () => { if (preview.url) window.kode.openExternal(preview.url); });
    on('preview-console', 'click', sendPreviewErrorsToChat);
    on('preview-screenshot', 'click', screenshotPreviewToAttachment);

    on('preview-url', 'keydown', (e) => {
      if (e.key === 'Enter') {
        const raw = e.target.value.trim();
        if (raw) navigatePreview(normalizePreviewUrl(raw));
      }
    });

    on('preview-viewport', 'change', (e) => applyPreviewViewport(e.target.value));
  }

  function togglePreview() {
    if (preview.open) closePreview();
    else openPreview();
  }

  async function openPreview() {
    const wasMarkdown = preview.mode === 'markdown';
    preview.open = true;
    preview.mode = 'web';
    if (wasMarkdown) preview.url = '';
    updatePreviewModeUI();
    const panel = previewPanel();
    const resizer = previewResizer();
    if (panel) panel.hidden = false;
    if (resizer) resizer.hidden = false;
    const toggle = document.getElementById('preview-toggle-btn');
    if (toggle) toggle.classList.add('active');

    ensureWebview();

    // Only auto-pick a target the first time it's opened with nothing loaded — reopening
    // a panel that already has a page shouldn't yank it back to the dev server.
    if (!preview.url) {
      const target = await resolvePreviewTarget();
      if (target) navigatePreview(target);
    }
  }

  function closePreview() {
    preview.open = false;
    const panel = previewPanel();
    const resizer = previewResizer();
    if (panel) panel.hidden = true;
    if (resizer) resizer.hidden = true;
    const toggle = document.getElementById('preview-toggle-btn');
    if (toggle) toggle.classList.remove('active');
    // The <webview> is left in place (not destroyed) so its page state and history
    // survive a hide/show — a hidden panel costs nothing since the element isn't
    // rendered. It's torn down only if the whole stage is reset.
  }

  /** Opens a project Markdown file in the local sanitized renderer, like a document preview. */
  async function openMarkdownPreview(filePath, fileName) {
    preview.open = true;
    preview.mode = 'markdown';
    preview.markdownPath = filePath;
    preview.markdownName = fileName || filePath.split(/[\\/]/).pop() || 'Markdown';
    const panel = previewPanel();
    const resizer = previewResizer();
    if (panel) { panel.hidden = false; panel.classList.add('markdown-mode'); }
    if (resizer) resizer.hidden = false;
    const toggle = document.getElementById('preview-toggle-btn');
    if (toggle) toggle.classList.add('active');
    updatePreviewModeUI();
    await reloadMarkdownPreview();
  }

  async function reloadMarkdownPreview() {
    if (preview.mode !== 'markdown' || !preview.markdownPath) return;
    const stage = previewStage();
    if (!stage) return;
    const old = stage.querySelector('.markdown-preview-content');
    if (old) old.remove();

    const content = document.createElement('div');
    content.className = 'markdown-preview-content';
    const title = document.createElement('div');
    title.className = 'markdown-preview-title';
    title.textContent = preview.markdownName;
    content.appendChild(title);

    const body = document.createElement('div');
    body.className = 'markdown-preview-body';
    body.textContent = 'Loading Markdown…';
    content.appendChild(body);
    stage.appendChild(content);
    const empty = document.getElementById('preview-empty');
    if (empty) empty.hidden = true;
    if (preview.webview) preview.webview.style.display = 'none';

    try {
      const result = await window.kode.getMarkdownPreview(preview.markdownPath);
      if (!result.success) {
        body.textContent = `⚠️ ${result.error || 'Could not load Markdown.'}`;
        return;
      }
      body.innerHTML = '';
      body.appendChild(renderMarkdown(result.content || ''));
    } catch (err) {
      body.textContent = `⚠️ Markdown preview failed: ${err.message || err}`;
    }
  }

  function updatePreviewModeUI() {
    const panel = previewPanel();
    if (!panel) return;
    panel.classList.toggle('markdown-mode', preview.mode === 'markdown');
    const url = document.getElementById('preview-url');
    if (url && preview.mode === 'markdown') url.value = preview.markdownName;
  }

  /** Creates the <webview> lazily and wires its events. Safe to call repeatedly. */
  function ensureWebview() {
    if (preview.webview) return preview.webview;
    const stage = previewStage();
    if (!stage) return null;

    const wv = document.createElement('webview');
    // No `nodeintegration`, no `preload` — the previewed page (possibly the user's own
    // half-finished, buggy app) runs as an ordinary sandboxed browser tab. Popups are
    // disallowed so window.open can't spawn a real Electron window.
    wv.setAttribute('allowpopups', 'false');
    wv.style.display = 'none'; // shown once it has something to load

    wv.addEventListener('dom-ready', () => { injectErrorHook(); refreshNavState(); });
    wv.addEventListener('did-navigate', (e) => { preview.url = e.url; syncUrlBar(); refreshNavState(); });
    wv.addEventListener('did-navigate-in-page', (e) => { preview.url = e.url; syncUrlBar(); refreshNavState(); });
    wv.addEventListener('did-start-loading', () => { preview.injected = false; });
    wv.addEventListener('did-fail-load', (e) => {
      // errorCode -3 is "aborted" (a normal redirect/cancel), not a real failure.
      if (e.errorCode && e.errorCode !== -3 && e.isMainFrame !== false) {
        recordPreviewError({ kind: 'load', text: `Failed to load ${e.validatedURL || preview.url}: ${e.errorDescription} (${e.errorCode})` });
      }
    });
    wv.addEventListener('console-message', (e) => {
      // Electron console levels: 0 verbose, 1 info, 2 warning, 3 error. Capture
      // warnings and errors — the noise a developer would actually want to see.
      if (e.level >= 2) {
        recordPreviewError({
          kind: e.level === 3 ? 'error' : 'warning',
          text: e.message,
          source: e.sourceId,
          line: e.line,
        });
      }
    });

    const empty = document.getElementById('preview-empty');
    if (empty) empty.hidden = true;
    stage.appendChild(wv);
    preview.webview = wv;
    return wv;
  }

  /**
   * Picks what to preview: a dev server the agent already started (run_command records
   * its port in the main-process ProcessManager), else the project's index.html on
   * disk. This is why "ask the agent to run npm run dev, then open Preview" just works.
   */
  async function resolvePreviewTarget() {
    try {
      const res = await window.kode.listProcesses();
      const procs = (res && res.processes) || [];
      const running = procs.filter(p => p.status === 'running' && p.port);
      if (running.length > 0) {
        // Most-recently-started running server wins — it's the one the user most
        // likely just spun up for this task.
        running.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
        return `http://localhost:${running[0].port}`;
      }
    } catch { /* fall through to the file fallback */ }

    const tab = activeTab();
    if (tab && tab.projectPath) {
      // A static project with no server — point at its index.html if there is one.
      return `file://${tab.projectPath.replace(/\/$/, '')}/index.html`;
    }
    return '';
  }

  function normalizePreviewUrl(raw) {
    if (/^(https?:|file:)/i.test(raw)) return raw;
    if (/^localhost|^127\.0\.0\.1|^\d+$/.test(raw)) {
      // "3000" or "localhost:3000" → a local dev server URL.
      return /^\d+$/.test(raw) ? `http://localhost:${raw}` : `http://${raw}`;
    }
    return `http://${raw}`;
  }

  function navigatePreview(url) {
    preview.mode = 'web';
    preview.markdownPath = '';
    const markdown = previewStage()?.querySelector('.markdown-preview-content');
    if (markdown) markdown.remove();
    updatePreviewModeUI();
    const wv = ensureWebview();
    if (!wv) return;
    clearPreviewErrors();
    preview.url = url;
    syncUrlBar();
    wv.style.display = '';
    // src is set via loadURL after attach when possible; setting the attribute also
    // works and covers the very first navigation before the guest is ready.
    if (typeof wv.loadURL === 'function' && wv.getWebContentsId) {
      try { wv.loadURL(url); return; } catch { /* fall back to src */ }
    }
    wv.setAttribute('src', url);
  }

  function refreshNavState() {
    if (!preview.webview) return;
    const back = document.getElementById('preview-back');
    const fwd = document.getElementById('preview-forward');
    try {
      if (back) back.disabled = !preview.webview.canGoBack();
      if (fwd) fwd.disabled = !preview.webview.canGoForward();
    } catch { /* webview not ready yet */ }
  }

  function syncUrlBar() {
    const bar = document.getElementById('preview-url');
    if (bar && document.activeElement !== bar) bar.value = preview.url;
  }

  function applyPreviewViewport(value) {
    const stage = previewStage();
    const wv = preview.webview;
    if (!stage || !wv) return;
    if (value === 'responsive') {
      stage.classList.remove('fixed-viewport');
      wv.style.width = '100%';
      wv.style.height = '100%';
    } else {
      const [w, h] = value.split('x');
      stage.classList.add('fixed-viewport');
      wv.style.width = `${w}px`;
      wv.style.height = `${h}px`;
    }
  }

  /**
   * Installs window.onerror / unhandledrejection hooks inside the guest page so uncaught
   * runtime errors (not just console.* calls) also reach the panel. Runs in the guest's
   * own world via executeJavaScript; it only calls console.error, which comes straight
   * back through the console-message listener above — no privileged bridge into the page.
   */
  function injectErrorHook() {
    if (preview.injected || !preview.webview) return;
    preview.injected = true;
    const hook = `(function(){
      if (window.__kodeHooked) return; window.__kodeHooked = true;
      window.addEventListener('error', function(e){
        console.error('[uncaught] ' + (e && e.message ? e.message : e) + (e && e.filename ? ' @ ' + e.filename + ':' + e.lineno : ''));
      });
      window.addEventListener('unhandledrejection', function(e){
        var r = e && e.reason; console.error('[unhandledrejection] ' + (r && r.message ? r.message : r));
      });
    })();`;
    try { preview.webview.executeJavaScript(hook); } catch { /* guest not ready — next load will retry */ }
  }

  function recordPreviewError(err) {
    preview.errors.push(err);
    updatePreviewErrorBadge();
  }

  function clearPreviewErrors() {
    preview.errors = [];
    updatePreviewErrorBadge();
  }

  function updatePreviewErrorBadge() {
    const count = document.getElementById('preview-error-count');
    const btn = document.getElementById('preview-console');
    const n = preview.errors.length;
    if (count) count.textContent = String(n);
    if (btn) btn.classList.toggle('has-errors', n > 0);
  }

  /**
   * Drops the captured console errors/warnings into the chat input as a ready-to-send
   * message, and focuses it — the agent can then read and fix them. Left for the user
   * to actually send (rather than auto-sending) so a stray warning doesn't kick off an
   * unwanted turn.
   */
  function sendPreviewErrorsToChat() {
    if (preview.errors.length === 0) {
      appendError('No preview errors captured yet — the page loaded clean, or nothing has run.');
      return;
    }
    const lines = preview.errors.slice(0, 30).map((e, i) => {
      const loc = e.source ? ` (${e.source}${e.line ? ':' + e.line : ''})` : '';
      return `${i + 1}. [${e.kind}] ${e.text}${loc}`;
    });
    const more = preview.errors.length > 30 ? `\n…and ${preview.errors.length - 30} more.` : '';
    const body = `The preview at ${preview.url} reported these console errors/warnings — please investigate and fix:\n\n${lines.join('\n')}${more}`;

    const input = messageInput();
    if (input) {
      input.value = input.value ? `${input.value}\n\n${body}` : body;
      input.style.height = 'auto';
      input.style.height = `${Math.min(input.scrollHeight, 200)}px`;
      input.focus();
    }
  }

  /**
   * Captures the current preview frame and stages it as an image attachment, so the
   * model can see the rendered page (layout, a visual bug) rather than just its DOM.
   * Reuses the same save-to-disk path as a pasted screenshot.
   */
  async function screenshotPreviewToAttachment() {
    const wv = preview.webview;
    if (!wv || typeof wv.capturePage !== 'function') {
      appendError('Preview screenshot is unavailable — open a page in the preview first.');
      return;
    }
    const tab = activeTab();
    if (!tab) return;
    try {
      const image = await wv.capturePage();
      const dataUrl = image.toDataURL(); // data:image/png;base64,...
      const base64 = dataUrl.split(',')[1] || '';
      if (!base64) { appendError('Preview screenshot came back empty.'); return; }

      const bin = atob(base64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

      const result = await window.kode.savePastedImage(bytes, 'image/png', 'preview-screenshot');
      if (!result.success) { appendError(`Couldn't save the preview screenshot: ${result.error || 'unknown error'}`); return; }

      const id = String(++tab._attachmentIdCounter);
      tab.attachments.push({
        id, path: result.path, name: result.name, type: 'image', content: null,
        data: result.data, mediaType: result.mediaType,
        previewUrl: `data:${result.mediaType};base64,${result.data}`,
        status: 'ready', error: null,
      });
      renderAttachments();
    } catch (err) {
      appendError(`Preview screenshot failed: ${err.message || err}`);
    }
  }

  function addAttachment(attachedPath) {
    // Attachments are staged for whichever tab is focused at attach-time.
    const tab = activeTab();
    if (!tab) return;

    // Skip if this exact path is already staged
    if (tab.attachments.some(a => a.path === attachedPath)) return;

    const id = String(++tab._attachmentIdCounter);
    const name = attachedPath.split(/[\\/]/).pop() || attachedPath;
    const entry = { id, path: attachedPath, name, type: null, content: null, status: 'loading', error: null };
    tab.attachments.push(entry);
    renderAttachments();

    entry.pending = (async () => {
      try {
        const result = await window.kode.getAttachmentContent(attachedPath);
        const current = tab.attachments.find(a => a.id === id);
        if (!current) return; // removed while loading
        if (result.success) {
          current.type = result.type;
          if (result.type === 'image') {
            // An image has no text content to inject — it travels to the model as real
            // image content instead (see the send path below).
            current.data = result.data;
            current.mediaType = result.mediaType;
            current.previewUrl = `data:${result.mediaType};base64,${result.data}`;
          } else {
            current.content = result.content;
          }
          current.status = 'ready';
        } else {
          current.status = 'error';
          current.error = result.error || 'Failed to read';
        }
      } catch (err) {
        const current = tab.attachments.find(a => a.id === id);
        if (current) {
          current.status = 'error';
          current.error = err.message || String(err);
        }
      }
      renderAttachments();
    })();
    return entry.pending;
  }

  function removeAttachment(id) {
    const tab = activeTab();
    if (!tab) return;
    tab.attachments = tab.attachments.filter(a => a.id !== id);
    renderAttachments();
  }

  function renderAttachments() {
    const row = attachmentsRow();
    if (!row) return;
    const tab = activeTab();
    const attachments = tab ? tab.attachments : [];
    row.innerHTML = '';
    if (attachments.length === 0) {
      row.hidden = true;
      return;
    }
    row.hidden = false;
    attachments.forEach((a) => row.appendChild(createAttachmentChip(a, true)));
  }

  /** Builds one chip. `removable` controls whether a ✕ button is included (staged tray) or not (static, in a sent message). */
  function createAttachmentChip(attachment, removable) {
    const chip = document.createElement('div');
    chip.className = 'attachment-chip' + (attachment.status === 'loading' ? ' loading' : '') + (attachment.status === 'error' ? ' error' : '');

    // A ready image shows itself — a thumbnail says what you attached far better than
    // a filename like "2026-09-11T10-42-03-Pasted-image.png" ever could.
    let icon;
    if (attachment.status === 'ready' && attachment.type === 'image' && attachment.previewUrl) {
      icon = document.createElement('img');
      icon.className = 'attachment-chip-thumb';
      icon.src = attachment.previewUrl;
      icon.alt = attachment.name;
    } else {
      icon = document.createElement('span');
      icon.className = 'attachment-chip-icon';
      icon.textContent = attachment.status === 'loading' ? '⏳' : attachment.status === 'error' ? '⚠️' : (attachment.type === 'folder' ? '📁' : '📄');
    }

    const name = document.createElement('span');
    name.className = 'attachment-chip-name';
    name.textContent = attachment.name;
    name.title = attachment.status === 'error' ? `${attachment.path} — ${attachment.error}` : attachment.path;

    chip.append(icon, name);

    if (removable) {
      const removeBtn = document.createElement('button');
      removeBtn.className = 'attachment-chip-remove';
      removeBtn.dataset.id = attachment.id;
      removeBtn.title = 'Remove';
      removeBtn.textContent = '✕';
      chip.appendChild(removeBtn);
    }

    return chip;
  }

  /** Static, non-removable chip row appended to an already-sent user message. */
  function createAttachmentChipsDisplay(attachments) {
    const wrap = document.createElement('div');
    wrap.className = 'message-attachments';
    attachments.forEach((a) => wrap.appendChild(createAttachmentChip(a, false)));
    return wrap;
  }

  /* ==========================================================
     Send Message
     ========================================================== */
  // Caps how many consecutive times a single uninterrupted task can be auto-continued
  // past the per-turn tool-call safety limit (see AgentCore's maxToolIterations and
  // hitIterationCeiling) before handing control back to the user. Without a cap, a
  // genuinely stuck task (looping without real progress each turn, or hitting the
  // limit for an unrelated reason) would keep silently re-sending forever — the
  // budget resets the moment the user sends their own message (see sendMessage above).
  const AUTO_CONTINUE_LIMIT = 5;
  const AUTO_CONTINUE_DELAY_MS = 1200; // brief pause so the "stopped" message is readable, and gives the user a moment to redirect instead

  /**
   * Called after a stream-end whose hitIterationCeiling flag is true — the model was
   * still making real progress when it hit AgentCore's per-turn safety limit, so
   * automatically resume the SAME task instead of leaving the user to notice the
   * "⚠️ Stopped after N steps..." message and retype "continue" by hand every time.
   * Only ever acts on the tab that's focused *when the delay fires* (a background
   * tab's own stale "ask me to continue" message is left as-is — the user can resume
   * it manually when they switch to it), and always re-checks that the tab is still
   * open and idle right before sending, since a lot can change in AUTO_CONTINUE_DELAY_MS.
   */
  function maybeAutoContinue(tab) {
    if (tab.autoContinueCount >= AUTO_CONTINUE_LIMIT) return;
    tab.autoContinueCount++;
    const count = tab.autoContinueCount;
    setTimeout(() => {
      if (!state.tabs.includes(tab)) return;   // tab was closed during the delay
      if (tab.isGenerating) return;             // the user already started something else
      if (tab !== activeTab()) return;          // user switched away — don't hijack whatever they're looking at now
      const input = messageInput();
      if (!input) return;
      input.value = `Continue — you were cut off by the per-turn tool-call safety limit before the task was fully done (auto-continuing ${count}/${AUTO_CONTINUE_LIMIT}). Pick up exactly where you left off.`;
      sendMessage(true);
    }, AUTO_CONTINUE_DELAY_MS);
  }

  /**
   * @param {boolean} isAutoContinue - true when this send was triggered automatically
   *   by maybeAutoContinue() rather than typed by the user — suppresses the
   *   autoContinueCount reset below so an auto-continued send doesn't immediately
   *   re-arm its own budget (which would make AUTO_CONTINUE_LIMIT meaningless).
   */
  async function sendMessage(isAutoContinue = false) {
    const input = messageInput();
    if (!input) return;

    // Sending always acts on whichever tab is currently focused — the Send
    // button/Enter key only ever apply to what's on screen.
    const tab = activeTab();
    if (!tab) return;
    if (tab.isPreparingSend) return;

    if (tab === activeTab()) tab.draft = input.value;
    if (tab.isGenerating) return;

    if (tab.attachments.some(a => a.status === 'loading' && a.pending)) {
      tab.isPreparingSend = true;
      try {
        while (tab.attachments.some(a => a.status === 'loading' && a.pending)) {
          const pendingAttachments = tab.attachments
            .filter(a => a.status === 'loading' && a.pending)
            .map(a => a.pending);
          await Promise.all(pendingAttachments);
        }
      } finally {
        tab.isPreparingSend = false;
      }
    }

    if (tab === activeTab()) tab.draft = input.value;
    const text = tab.draft.trim();
    const model = tab.model || state.currentModel;

    const failedAttachments = tab.attachments.filter(a => a.status === 'error');
    if (failedAttachments.length > 0) {
      appendTabError(tab, `Couldn't prepare ${failedAttachments.map(a => `"${a.name}"`).join(', ')}. Remove the failed attachment and try again.`);
      return;
    }

    const readyAttachments = tab.attachments.filter(a => a.status === 'ready');
    if (!text && readyAttachments.length === 0) return;
    if (!model) {
      appendTabError(tab, 'Please select a model first.');
      return;
    }

    // A genuine user-initiated send resets the auto-continue budget — it's meant to
    // cap how many times the safety limit can auto-resume the SAME uninterrupted
    // task, not to limit the whole session.
    if (!isAutoContinue) tab.autoContinueCount = 0;

    // Clear input, reset height, and empty the attachment tray immediately (like
    // Claude's own attach UI) — this turn's attachments are captured in
    // readyAttachments above before the tray is cleared.
    tab.draft = '';
    if (tab === activeTab()) {
      input.value = '';
      input.style.height = 'auto';
    }
    tab.attachments = [];
    if (tab === activeTab()) renderAttachments();

    // Remove welcome if present
    if (tab === activeTab()) removeWelcome();

    const displayText = text || (readyAttachments.length === 1 ? `Check ${readyAttachments[0].name}` : 'Check these attachments');

    // Append user message — clean text only; attachment content is injected into
    // messageToSend below, never shown raw here, so a big attached file doesn't
    // balloon the chat itself. Small static chips show what was attached.
    let container = null;
    if (tab === activeTab()) {
      container = messagesContainer();
      const userMsg = createMessageElement('user', displayText);
      if (readyAttachments.length > 0) {
        const bubble = userMsg.querySelector('.message-bubble');
        if (bubble) bubble.appendChild(createAttachmentChipsDisplay(readyAttachments));
      }
      container.appendChild(userMsg);
      scrollToBottom();
    }

    // Add to history (clean text — matches what's displayed/restored later; the
    // attachment content itself only affects this one turn's request, same
    // one-turn-only scope as core.js's auto-injected project context).
    tab.conversationHistory.push({ role: 'user', content: displayText });

    // Auto-create chat if this tab doesn't have one yet
    if (!tab.chatId) {
      tab.model = model;
      await createNewChat(displayText.substring(0, 40).trim() || 'New Chat', tab);
    }
    // Auto-title if this is the first user message
    if (tab.conversationHistory.filter(m => m.role === 'user').length === 1 && tab.chatId) {
      const autoTitle = displayText.substring(0, 40).trim() + (displayText.length > 40 ? '…' : '');
      await window.kode.updateChatTitle(tab.chatId, autoTitle);
      await loadChatList();
      renderTabBar();
    }

    // Prepare assistant streaming state
    tab.isGenerating = true;
    tab.currentAssistantMessage = '';
    tab.toolResults = [];
    tab.model = model;
    setGeneratingUI(tab, true);
    renderTabBar();

    // Show typing indicator
    if (tab === activeTab()) {
      container = messagesContainer();
      const typingEl = createTypingIndicator();
      container.appendChild(typingEl);
      scrollToBottom();
    }

    // Build what the model actually receives: the user's text plus each ready
    // attachment's content (already formatted with a "[Attached file/folder: ...]"
    // header by main.js's get-attachment-content).
    // Text-ish attachments keep being injected as text; images can't be (that would
    // hand the model a PNG decoded as UTF-8), so they're sent as real image content
    // alongside the message instead — see src/shared/messageContent.js.
    const textAttachments = readyAttachments.filter(a => a.type !== 'image');
    const imageAttachments = readyAttachments.filter(a => a.type === 'image' && a.data);

    let messageToSend = text;
    if (textAttachments.length > 0) {
      const attachmentText = textAttachments.map(a => a.content).join('\n\n');
      messageToSend = text ? `${text}\n\n${attachmentText}` : attachmentText;
    }
    if (imageAttachments.length > 0) {
      // The model sees the image itself; this line tells it where that image also
      // lives on disk, so the agent can still run its own tools against the file —
      // and so a model without vision at least knows what it was given.
      const imageNote = imageAttachments
        .map(a => `[Attached image: ${a.path || a.name}]`)
        .join('\n');
      messageToSend = messageToSend ? `${messageToSend}\n\n${imageNote}` : imageNote;
    }

    const images = imageAttachments.map(a => ({
      data: a.data,
      mediaType: a.mediaType,
      name: a.name,
      path: a.path,
    }));

    // Send to backend — tagged with this tab's id so its independent AgentCore
    // instance handles it (see main.js's Per-Tab Agent Registry), and carrying
    // this tab's own project folder explicitly rather than relying on whatever
    // project happens to be globally "active" (which may differ if the user
    // switches tabs while this send is in flight).
    try {
      await window.kode.sendMessage(
        tab.id,
        model,
        messageToSend,
        tab.conversationHistory.slice(0, -1), // history excludes the new message (already sent as 'message' param)
        tab.projectPath,
        images,
      );
    } catch (err) {
      if (tab === activeTab()) removeTypingIndicator();
      tab.isGenerating = false;
      setGeneratingUI(tab, false);
      renderTabBar();
      // The turn is over — stop its clock. A failed invoke never produces the 'idle'
      // agent-status event that normally resets this, so without it the header kept
      // showing the last status ("Planning and analyzing...") with the elapsed timer
      // still counting up, directly above an error saying the request had failed.
      tab._statusStartTime = null;
      tab._lastStatusKind = null;
      tab._tokenCount = 0;
      if (tab === activeTab()) clearAgentStatus();
      appendTabError(tab, `Failed to send message: ${err.message || err}`);
    }
  }

  /* ==========================================================
     Stream Listeners
     ========================================================== */
  /**
   * Registers the 5 streaming IPC listeners. Every payload is now tagged with a
   * `tabId` (see main.js's Per-Tab Agent Registry) since any number of tabs can
   * be streaming at once — each handler ALWAYS updates that tab's own state
   * (so a backgrounded tab stays current and picks up right where it left off
   * once focused), but only touches the shared DOM/header when the event's tab
   * happens to be the one currently on screen.
   */
  function setupStreamListeners() {
    window.kode.onStreamToken(({ tabId, token }) => {
      const tab = findTabById(tabId);
      if (!tab) return;
      const focused = tab === activeTab();

      if (focused) removeTypingIndicator();

      tab.currentAssistantMessage += token;
      tab._tokenCount++;

      // Create or update the assistant message element. Kept as a real (if
      // detached) DOM node even in the background, so switching to this tab
      // later can just re-attach it instead of reconstructing anything.
      if (!tab.currentAssistantEl) {
        tab.currentAssistantEl = createStreamingAssistantElement();
        if (focused) messagesContainer().appendChild(tab.currentAssistantEl);
      }

      // Keep the (possibly detached) element's content current regardless of
      // focus — otherwise switching to a tab mid-stream would show stale text
      // until the next event happened to arrive for it.
      updateStreamingContent(tab);

      if (focused) {
        updateTokenCounter(tab);
        if (!tab.userHasScrolled) scrollToBottom();
      }
    });

    window.kode.onToolExecution(({ tabId, tool, params, result }) => {
      const tab = findTabById(tabId);
      if (!tab) return;
      const focused = tab === activeTab();
      const toolExec = { tool, params, result };

      if (focused) removeTypingIndicator();

      tab.toolResults.push(toolExec);
      handleToolExecutionForRightPanel(toolExec, tab);

      // Ensure assistant element exists
      if (!tab.currentAssistantEl) {
        tab.currentAssistantEl = createStreamingAssistantElement();
        if (focused) messagesContainer().appendChild(tab.currentAssistantEl);
      }

      // Append tool card
      const bubble = tab.currentAssistantEl.querySelector('.message-bubble');
      if (bubble) {
        bubble.appendChild(createToolCard(toolExec));
      }

      if (focused && !tab.userHasScrolled) scrollToBottom();
    });

    window.kode.onStreamEnd(({ tabId, response, toolResults, hitIterationCeiling }) => {
      const tab = findTabById(tabId);
      if (!tab) return;
      const focused = tab === activeTab();

      if (focused) { clearAgentStatus(); removeTypingIndicator(); }

      // Final content from response (may differ from accumulated tokens)
      const finalContent = response || tab.currentAssistantMessage;

      // Final render with full markdown + highlighting
      if (tab.currentAssistantEl) {
        const bubble = tab.currentAssistantEl.querySelector('.message-bubble');
        if (bubble) {
          // Preserve tool cards
          const toolCards = bubble.querySelectorAll('.tool-card');

          // Re-render markdown
          const md = renderMarkdown(finalContent);
          bubble.innerHTML = '';
          bubble.appendChild(md);

          // Re-attach tool cards
          toolCards.forEach((tc) => bubble.appendChild(tc));

          // Append any new tool results from the end payload
          if (toolResults && toolResults.length) {
            toolResults.forEach((tr) => {
              // Avoid duplicates
              if (!tab.toolResults.find(e => e.tool === tr.tool && JSON.stringify(e.params) === JSON.stringify(tr.params))) {
                bubble.appendChild(createToolCard(tr));
              }
            });
          }
        }
      }

      // Keep a compact record of the tool work in the durable tab history. The live
      // backend loop has the full tool messages, but a safety-limit auto-continue is a
      // fresh IPC request; without this bridge it only receives the last prose line and
      // forgets what it just read/changed. Cap each result so a large test/scan output
      // cannot consume the next turn's entire context.
      if (toolResults && toolResults.length) {
        const toolSummary = toolResults.map((tr) => {
          const result = String(tr.result || '');
          const compact = result.length > 2500 ? `${result.slice(0, 2500)}\n... (tool result trimmed in chat history)` : result;
          return `[Tool Result: ${tr.tool}]\n${compact}`;
        }).join('\n\n---\n\n');
        tab.conversationHistory.push({
          role: 'user',
          content: `[Previous turn tool results — continue from this state]\n${toolSummary}`,
        });
      }

      // Add to conversation history
      tab.conversationHistory.push({ role: 'assistant', content: finalContent });

      // Auto-save chat
      if (tab.chatId) {
        window.kode.saveChat({
          chatId: tab.chatId,
          messages: tab.conversationHistory,
          model: tab.model || state.currentModel,
        });
      }

      // Reset streaming state
      tab.currentAssistantEl = null;
      tab.currentAssistantMessage = '';
      tab.toolResults = [];
      tab.isGenerating = false;
      setGeneratingUI(tab, false);
      renderTabBar();

      if (focused && !tab.userHasScrolled) scrollToBottom();

      if (hitIterationCeiling) maybeAutoContinue(tab);
    });

    window.kode.onStreamError(({ tabId, error }) => {
      const tab = findTabById(tabId);
      if (!tab) return;
      const focused = tab === activeTab();

      if (focused) { clearAgentStatus(); removeTypingIndicator(); }

      // Remove the in-progress assistant element if empty (harmless no-op if it
      // was never attached to the DOM because this tab was backgrounded)
      if (tab.currentAssistantEl && !tab.currentAssistantMessage) {
        tab.currentAssistantEl.remove();
      }

      tab.currentAssistantEl = null;
      tab.currentAssistantMessage = '';
      tab.toolResults = [];
      tab.isGenerating = false;
      setGeneratingUI(tab, false);
      renderTabBar();

      const msg = typeof error === 'string' ? error : (error?.error || error?.message || 'An unexpected error occurred');
      if (focused) {
        appendError(msg);
      } else {
        // Don't steal focus for a background tab's failure — surface it the
        // moment the user switches to that tab instead (see switchTab()).
        tab.lastError = msg;
      }
    });

    // Agent status updates
    window.kode.onAgentStatus(({ tabId, status, message }) => {
      const tab = findTabById(tabId);
      if (!tab) return;
      updateAgentStatus(tab, status, message);
    });
  }

  /* ==========================================================
     Streaming Helpers
     ========================================================== */
  function createStreamingAssistantElement() {
    const msg = document.createElement('div');
    msg.className = 'message assistant';

    const bubble = document.createElement('div');
    bubble.className = 'message-bubble';
    msg.appendChild(bubble);

    return msg;
  }

  function updateStreamingContent(tab) {
    if (!tab.currentAssistantEl) return;
    const bubble = tab.currentAssistantEl.querySelector('.message-bubble');
    if (!bubble) return;

    // Preserve existing tool cards
    const toolCards = bubble.querySelectorAll('.tool-card');

    // Re-render markdown from accumulated text
    const md = renderMarkdown(tab.currentAssistantMessage);
    bubble.innerHTML = '';
    bubble.appendChild(md);

    // Re-attach tool cards
    toolCards.forEach((tc) => bubble.appendChild(tc));
  }

  /* ==========================================================
     UI Helpers
     ========================================================== */
  /** Only touches the send/stop/input DOM when `tab` is the one currently on screen — a background tab's generating state never affects the visible UI. */
  function setGeneratingUI(tab, generating) {
    if (tab !== activeTab()) return;
    const send = sendBtn();
    const stop = stopBtn();
    const input = messageInput();

    if (send)  send.disabled = generating;
    if (send)  send.style.display = generating ? 'none' : 'flex';
    if (stop)  stop.classList.toggle('visible', generating);
    if (input) {
      input.disabled = false;
      input.placeholder = generating ? 'Type a follow-up while this tab works…' : 'Send a message…';
    }
  }

  function removeTypingIndicator() {
    const el = document.getElementById('typing-indicator');
    if (el) el.remove();
  }

  function appendError(text) {
    const container = messagesContainer();
    if (!container) return;
    const msg = createMessageElement('error', `⚠️ ${text}`);
    container.appendChild(msg);
    scrollToBottom();
  }

  function appendTabError(tab, text) {
    if (tab === activeTab()) appendError(text);
    else tab.lastError = text;
  }

  function scrollToBottom() {
    const mc = messagesContainer();
    if (!mc) return;
    requestAnimationFrame(() => {
      mc.scrollTop = mc.scrollHeight;
    });
  }

  /** Stops generation for the FOCUSED tab only — other tabs keep working uninterrupted. */
  function stopGeneration() {
    const tab = activeTab();
    if (!tab) return;
    if (window.kode.stopGeneration) {
      window.kode.stopGeneration(tab.id);
    }
    tab.isGenerating = false;
    setGeneratingUI(tab, false);
    removeTypingIndicator();
    renderTabBar();
  }

  /**
   * "New Chat" button: resets the current tab back to a blank conversation if
   * it's idle (matching the old single-conversation behavior people are used
   * to), or — if the current tab is busy generating — opens a fresh tab instead
   * of discarding that work. Use the tab bar's "+" button to always get a
   * genuinely new tab regardless of what the current one is doing.
   */
  async function newChat() {
    const current = activeTab();
    if (!current || current.isGenerating) {
      await newTab({ projectIndex: current ? current.projectIndex : -1 });
      return;
    }

    current.chatId = null;
    current.conversationHistory = [];
    current.currentAssistantMessage = '';
    current.currentAssistantEl = null;
    current.toolResults = [];
    current.userHasScrolled = false;
    current.attachments = [];
    renderAttachments();
    setGeneratingUI(current, false);
    showWelcome();
    resetPlanProgress();
    state.activeChatId = null;
    renderTabBar();
    // Deselect active chat in list
    document.querySelectorAll('.chat-item').forEach(el => el.classList.remove('active'));
  }

  /* ==========================================================
     Multi-Project Management
     ========================================================== */
  function setupFolderListeners() {
    const btn = openFolderBtn();
    if (btn) btn.addEventListener('click', addProject);
    const rightRefreshBtn = document.getElementById('right-panel-refresh-btn');
    if (rightRefreshBtn) rightRefreshBtn.addEventListener('click', refreshRightPanelFiles);
  }

  async function addProject() {
    try {
      const result = await window.kode.addProject();
      if (result.success) {
        state.projects = result.projects;
        renderProjectsList();
        // Open the newly added project in a tab (reusing the current tab if
        // it's blank) and auto-expand its entry in the sidebar.
        await openProjectTab(result.activeIndex);
        const items = document.querySelectorAll('.project-item');
        const lastItem = items[result.activeIndex];
        if (lastItem && !lastItem.classList.contains('expanded')) {
          lastItem.classList.add('expanded');
          loadProjectTree(result.activeIndex);
        }
      }
    } catch (err) {
      console.error('Failed to add project:', err);
    }
  }

  async function removeProject(index) {
    try {
      const result = await window.kode.removeProject(index);
      if (result.success) {
        state.projects = result.projects;
        state.activeProjectIndex = result.activeIndex;
        // Fix up any tabs bound to the removed project (or to one after it,
        // whose index just shifted down by one).
        state.tabs.forEach((t) => {
          if (t.projectIndex === index) {
            t.projectIndex = -1;
            t.projectPath = null;
            t.projectName = null;
          } else if (t.projectIndex > index) {
            t.projectIndex--;
          }
        });
        renderProjectsList();
        refreshRightPanelFiles();
        renderTabBar();
      }
    } catch (err) {
      console.error('Failed to remove project:', err);
    }
  }

  async function loadProjectFolder() {
    try {
      const result = await window.kode.getProjects();
      if (result.projects && result.projects.length > 0) {
        state.projects = result.projects;
        state.activeProjectIndex = result.activeIndex;
        renderProjectsList();
        refreshRightPanelFiles();
      }
    } catch (err) {
      console.error('Failed to load projects:', err);
    }
  }

  function renderProjectsList() {
    const listEl = document.getElementById('projects-list');
    const emptyEl = document.getElementById('projects-empty');
    if (!listEl) return;

    // Clear existing project items (keep empty placeholder)
    listEl.querySelectorAll('.project-item').forEach(el => el.remove());

    if (state.projects.length === 0) {
      if (emptyEl) emptyEl.style.display = 'flex';
      return;
    }

    if (emptyEl) emptyEl.style.display = 'none';

    state.projects.forEach((project, index) => {
      const item = document.createElement('div');
      item.className = 'project-item' + (index === state.activeProjectIndex ? ' active' : '');
      item.dataset.index = index;

      // Header
      const header = document.createElement('div');
      header.className = 'project-item-header';

      const chevron = document.createElement('span');
      chevron.className = 'project-chevron';
      chevron.textContent = '▶';

      const icon = document.createElement('span');
      icon.className = 'project-icon';
      icon.textContent = '📁';

      const name = document.createElement('span');
      name.className = 'project-name';
      name.textContent = project.name;
      name.title = project.path;

      const activeDot = document.createElement('span');
      activeDot.className = 'project-active-dot';

      const closeBtn = document.createElement('button');
      closeBtn.className = 'project-close-btn';
      closeBtn.textContent = '✕';
      closeBtn.title = 'Remove project';

      header.append(chevron, icon, name, activeDot, closeBtn);

      // File tree container
      const treeContainer = document.createElement('div');
      treeContainer.className = 'project-tree';
      treeContainer.id = `project-tree-${index}`;

      item.append(header, treeContainer);

      // Click header = open/focus this project's tab + toggle expand
      header.addEventListener('click', (e) => {
        if (e.target === closeBtn) return;
        openProjectTab(index);
        item.classList.toggle('expanded');
        icon.textContent = item.classList.contains('expanded') ? '📂' : '📁';
        if (item.classList.contains('expanded') && treeContainer.children.length === 0) {
          loadProjectTree(index);
        }
      });

      // Close button
      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        removeProject(index);
      });

      listEl.appendChild(item);
    });
  }

  async function loadProjectTree(index) {
    const project = state.projects[index];
    if (!project) return;

    const container = document.getElementById(`project-tree-${index}`);
    if (!container) return;

    container.innerHTML = '<div style="padding:8px;font-size:0.7rem;color:var(--text-muted)">Loading...</div>';

    try {
      const result = await window.kode.listFileTree(project.path, 3);
      container.innerHTML = '';

      if (result.success && result.tree && result.tree.length > 0) {
        const tree = createFileTree(result.tree, handleFileClick);
        container.appendChild(tree);
      } else {
        container.innerHTML = '<div style="padding:8px;font-size:0.7rem;color:var(--text-muted)">Empty folder</div>';
      }
    } catch (err) {
      container.innerHTML = '<div style="padding:8px;font-size:0.7rem;color:var(--text-muted)">Failed to load</div>';
      console.error('File tree error:', err);
    }

    // Also render chats for this project
    if (index === state.activeProjectIndex) {
      await loadChatList();
    }
  }

  function handleFileClick(filePath, fileName) {
    if (/\.(md|markdown|mdown|mkdn)$/i.test(fileName || filePath)) {
      openMarkdownPreview(filePath, fileName);
      return;
    }
    const input = messageInput();
    if (input) {
      input.value = `Read the file: ${filePath}`;
      input.focus();
    }
  }

  /* ==========================================================
     Right Panel — plan progress + live project files
     ========================================================== */

  /**
   * Refreshes the right panel's file tree for whichever project is currently
   * active. Called on startup, whenever the active project changes, and (debounced)
   * after any tool call that can change what's on disk (create_file, edit_file,
   * apply_patch, git_revert) — so the list stays live without a manual reload.
   */
  async function refreshRightPanelFiles() {
    const container = rightPanelFiles();
    if (!container) return;

    const project = state.projects[state.activeProjectIndex];
    if (!project) {
      container.innerHTML = '<div class="right-panel-empty" id="right-panel-files-empty">No project open</div>';
      return;
    }

    try {
      const result = await window.kode.listFileTree(project.path, 3);
      if (result.success && result.tree && result.tree.length > 0) {
        container.innerHTML = '';
        container.appendChild(createFileTree(result.tree, handleFileClick));
      } else {
        container.innerHTML = '<div class="right-panel-empty">Empty folder</div>';
      }
    } catch (err) {
      container.innerHTML = '<div class="right-panel-empty">Failed to load files</div>';
      console.error('Right panel file tree error:', err);
    }
  }

  const refreshRightPanelFilesDebounced = debounce(refreshRightPanelFiles, 500);

  // Tool calls that can change what's on disk — worth a file-tree refresh.
  const FILE_MUTATING_TOOLS = new Set(['create_file', 'edit_file', 'apply_patch', 'git_revert']);

  /**
   * Updates the right panel's plan-progress bar from a write_plan tool result, which
   * looks like "📋 Plan (2/5 done):\n[x] step one\n[~] step two\n[ ] step three...".
   * Parsed here rather than passed structured, since write_plan's return value is
   * already a plain string (see agent/tools.js) and duplicating that shape over IPC
   * wasn't worth it just for this display.
   */
  function updatePlanProgressFromResult(resultText) {
    const section = document.getElementById('plan-progress-section');
    const fill = document.getElementById('plan-progress-fill');
    const label = document.getElementById('plan-progress-label');
    const stepsEl = document.getElementById('plan-progress-steps');
    if (!section || !fill || !label || !stepsEl) return;

    const text = String(resultText || '');
    const match = text.match(/Plan \((\d+)\/(\d+) done\)/);
    if (!match) return;

    const done = parseInt(match[1], 10);
    const total = parseInt(match[2], 10);
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;

    fill.style.width = `${pct}%`;
    label.textContent = `${done} of ${total} steps done`;

    stepsEl.innerHTML = '';
    const lines = text.split('\n').slice(1); // drop the "📋 Plan (...)" header line
    lines.forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const li = document.createElement('li');
      if (trimmed.startsWith('[x]')) {
        li.className = 'done';
        li.textContent = trimmed.slice(3).trim();
      } else if (trimmed.startsWith('[~]')) {
        li.className = 'in-progress';
        li.textContent = trimmed.slice(3).trim();
      } else if (trimmed.startsWith('[ ]')) {
        li.textContent = trimmed.slice(3).trim();
      } else {
        li.textContent = trimmed;
      }
      stepsEl.appendChild(li);
    });

    section.hidden = false;
  }

  /** Hides the plan-progress section — called when starting/switching to a chat with no plan of its own yet. */
  function resetPlanProgress() {
    const section = document.getElementById('plan-progress-section');
    if (section) section.hidden = true;
  }

  /** Routes a tool-execution event to whichever right-panel section cares about it. Always updates `tab`'s own cached state; only touches the DOM when `tab` is focused (the right panel only ever shows the focused tab). */
  function handleToolExecutionForRightPanel(toolExec, tab) {
    if (toolExec.tool === 'write_plan') {
      tab.planProgressResult = toolExec.result;
      if (tab === activeTab()) updatePlanProgressFromResult(toolExec.result);
    } else if (FILE_MUTATING_TOOLS.has(toolExec.tool)) {
      if (tab === activeTab()) refreshRightPanelFilesDebounced();
    }
  }

  /* ==========================================================
     Agent Activity Status
     ========================================================== */
  /**
   * Always updates `tab`'s own timer/token bookkeeping (so a backgrounded tab's
   * elapsed time keeps counting correctly); only touches the header's status
   * bar/timer DOM when `tab` is the one currently focused — otherwise a
   * background tab's status would flicker over whatever the focused tab is
   * showing.
   */
  function updateAgentStatus(tab, status, message) {
    if (status === 'idle') {
      tab._statusStartTime = null;
      tab._lastStatusKind = null;
      tab._tokenCount = 0;
      if (tab === activeTab()) clearAgentStatus();
      return;
    }

    const isNewTurn = !tab._statusStartTime;
    // Give each step its own clock: a new phase (thinking -> tool -> generating, ...)
    // or a fresh tool call (even a same-tool retry right after the last one) resets
    // the timer, so the number next to "Running X..." reflects how long THIS step
    // has taken. Without this, a turn that chains several quick, already-finished
    // steps (check git status, a failed test run, a retry) keeps one running clock
    // the whole time, so a step that's actually taken 10 seconds can display several
    // minutes just because earlier steps in the same turn used up that time — reading
    // as "stuck" when nothing is wrong. _tokenCount stays a whole-turn total, so it's
    // only reset at the true start of the turn.
    if (isNewTurn || status === 'tool' || status !== tab._lastStatusKind) {
      tab._statusStartTime = Date.now();
    }
    if (isNewTurn) tab._tokenCount = 0;
    tab._lastStatusKind = status;

    if (tab !== activeTab()) return;

    const bar = document.getElementById('agent-status-bar');
    const indicator = document.getElementById('status-indicator');
    const text = document.getElementById('status-text');
    if (!bar || !indicator || !text) return;

    bar.classList.add('active');
    indicator.className = 'status-indicator ' + status;
    text.textContent = message;
    startElapsedTimer();
  }

  function clearAgentStatus() {
    const bar = document.getElementById('agent-status-bar');
    if (bar) bar.classList.remove('active');

    if (state._statusTimer) {
      clearInterval(state._statusTimer);
      state._statusTimer = null;
    }

    // Blank both readouts too. Leaving them populated is half of what made a finished
    // or failed turn still look live: the clock stopped ticking but kept its last
    // value, next to a token count from a turn that had already ended.
    const timerEl = document.getElementById('elapsed-timer');
    if (timerEl) timerEl.textContent = '';
    const tokenEl = document.getElementById('token-counter');
    if (tokenEl) tokenEl.textContent = '';
  }

  /** ONE shared interval that redraws the header from whichever tab is currently focused — there's only ever one visible timer, so no need for one interval per tab. */
  function startElapsedTimer() {
    if (state._statusTimer) clearInterval(state._statusTimer);
    const timerEl = document.getElementById('elapsed-timer');

    state._statusTimer = setInterval(() => {
      const tab = activeTab();
      if (!tab || !tab._statusStartTime || !timerEl) return;
      const elapsed = Math.floor((Date.now() - tab._statusStartTime) / 1000);
      const mins = Math.floor(elapsed / 60);
      const secs = elapsed % 60;
      timerEl.textContent = mins > 0
        ? `${mins}:${secs.toString().padStart(2, '0')}`
        : `${secs}s`;
    }, 1000);
  }

  function updateTokenCounter(tab) {
    const el = document.getElementById('token-counter');
    if (!el) return;
    // Write even when the count is 0. Skipping the update left the PREVIOUS turn's
    // number frozen on screen for the whole of the next one — so a turn that streams no
    // text at all (a reasoning model thinking, or a tool-only turn) showed a stale count
    // that never moved, which reads as "stuck" when the turn is in fact running. Note
    // this only ever counts tokens streamed to the UI, not prompt or reasoning tokens,
    // so it is a liveness indicator and not a measure of what the turn actually cost.
    el.textContent = tab && tab._tokenCount > 0 ? `${tab._tokenCount} tokens` : '';
  }

  /* ==========================================================
     Chat History Management
     ========================================================== */
  async function loadChatList() {
    try {
      // Load all chats (no project filter — show everything)
      const result = await window.kode.getChats({});
      state.chatList = result.chats || [];
      if (result.activeChatId && !state.activeChatId) {
        state.activeChatId = result.activeChatId;
      }
      renderChatList();
    } catch (err) {
      console.error('Failed to load chats:', err);
    }
  }

  function renderChatList() {
    // 1) Clear old chat items from everywhere
    const generalContainer = document.getElementById('chat-list-container');
    if (generalContainer) generalContainer.innerHTML = '';
    document.querySelectorAll('.project-chat-list').forEach(el => el.remove());

    if (state.chatList.length === 0) return;

    // 2) Split chats: project-linked vs standalone
    const projectChats = {};  // projectPath → [chat, ...]
    const standaloneChats = [];

    state.chatList.forEach(chat => {
      if (chat.projectPath) {
        if (!projectChats[chat.projectPath]) projectChats[chat.projectPath] = [];
        projectChats[chat.projectPath].push(chat);
      } else {
        standaloneChats.push(chat);
      }
    });

    // 3) Render project chats inside each project tree
    state.projects.forEach((project, index) => {
      const chats = projectChats[project.path];
      if (!chats || chats.length === 0) return;

      const projectTree = document.getElementById(`project-tree-${index}`);
      if (!projectTree) return;

      const chatListEl = document.createElement('div');
      chatListEl.className = 'project-chat-list';

      chats.forEach(chat => {
        chatListEl.appendChild(createChatItem(chat));
      });

      projectTree.appendChild(chatListEl);
    });

    // 4) Render standalone chats in the Chats section
    if (generalContainer && standaloneChats.length > 0) {
      standaloneChats.forEach(chat => {
        generalContainer.appendChild(createChatItem(chat));
      });
    }
  }

  /**
   * Creates a single chat item DOM element (shared by project + standalone lists).
   */
  function createChatItem(chat) {
    const item = document.createElement('div');
    item.className = 'chat-item' + (chat.id === state.activeChatId ? ' active' : '');
    item.dataset.chatId = chat.id;

    const icon = document.createElement('span');
    icon.className = 'chat-item-icon';
    icon.textContent = '💬';

    const content = document.createElement('div');
    content.className = 'chat-item-content';

    const title = document.createElement('div');
    title.className = 'chat-item-title';
    title.textContent = chat.title || 'New Chat';

    const meta = document.createElement('div');
    meta.className = 'chat-item-meta';
    meta.textContent = formatTimeAgo(chat.updatedAt);

    content.append(title, meta);

    const actions = document.createElement('div');
    actions.className = 'chat-item-actions';

    const renameBtn = document.createElement('button');
    renameBtn.className = 'chat-action-btn';
    renameBtn.textContent = '✏️';
    renameBtn.title = 'Rename';

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'chat-action-btn delete';
    deleteBtn.textContent = '🗑';
    deleteBtn.title = 'Delete';

    actions.append(renameBtn, deleteBtn);
    item.append(icon, content, actions);

    item.addEventListener('click', (e) => {
      if (e.target === renameBtn || e.target === deleteBtn) return;
      switchChat(chat.id);
    });

    renameBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      startRenameChat(chat.id, title);
    });

    deleteBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteChat(chat.id);
    });

    return item;
  }

  /** Creates a new saved chat and binds it to `tab` (called from sendMessage() the first time a tab's conversation gets its first message). */
  async function createNewChat(title, tab) {
    try {
      const project = tab.projectIndex >= 0 ? state.projects[tab.projectIndex] : null;
      const projectPath = project ? project.path : null;
      const result = await window.kode.createChat({
        title: title || 'New Chat',
        model: tab.model || state.currentModel || '',
        projectPath,
      });
      if (result.success) {
        tab.chatId = result.chat.id;
        if (tab === activeTab()) state.activeChatId = tab.chatId;
        await loadChatList();
        renderTabBar();
      }
    } catch (err) {
      console.error('Failed to create chat:', err);
    }
  }

  /**
   * Sidebar chat click: focuses a tab already showing this chat, reuses the
   * focused tab in place if it's currently blank/idle (so casually clicking
   * around chats doesn't pile up tabs), or otherwise opens a fresh tab for it.
   */
  async function switchChat(chatId) {
    const existingIndex = state.tabs.findIndex((t) => t.chatId === chatId);
    if (existingIndex >= 0) {
      await switchTab(existingIndex);
      return;
    }

    const current = activeTab();
    if (current && !current.isGenerating && !current.chatId && current.conversationHistory.length === 0 && !current.draft.trim()) {
      await loadChatIntoTab(current, chatId);
      renderTabBar();
      return;
    }

    const tab = await newTab();
    await loadChatIntoTab(tab, chatId);
  }

  async function deleteChat(chatId) {
    try {
      const result = await window.kode.deleteChat(chatId);
      if (result.success) {
        // Any tab(s) currently showing this chat go back to a blank conversation.
        state.tabs.forEach((t) => {
          if (t.chatId === chatId) {
            t.chatId = null;
            t.conversationHistory = [];
            t.currentAssistantMessage = '';
            t.currentAssistantEl = null;
            t.toolResults = [];
          }
        });
        const current = activeTab();
        if (current && current.chatId === null && !current.isGenerating) {
          state.activeChatId = null;
          showWelcome();
          resetPlanProgress();
        }
        renderTabBar();
        await loadChatList();
      }
    } catch (err) {
      console.error('Failed to delete chat:', err);
    }
  }

  function startRenameChat(chatId, titleEl) {
    const currentText = titleEl.textContent;
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'chat-item-title-input';
    input.value = currentText;

    titleEl.textContent = '';
    titleEl.appendChild(input);
    input.focus();
    input.select();

    const finishRename = async () => {
      const newTitle = input.value.trim() || currentText;
      titleEl.textContent = newTitle;
      if (newTitle !== currentText) {
        await window.kode.updateChatTitle(chatId, newTitle);
        await loadChatList();
      }
    };

    input.addEventListener('blur', finishRename);
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
      if (e.key === 'Escape') { input.value = currentText; input.blur(); }
    });
  }

  function formatTimeAgo(timestamp) {
    if (!timestamp) return '';
    const diff = Date.now() - timestamp;
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'just now';
    if (mins < 60) return `${mins}m ago`;
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return `${hrs}h ago`;
    const days = Math.floor(hrs / 24);
    if (days < 7) return `${days}d ago`;
    return new Date(timestamp).toLocaleDateString();
  }

  /* ==========================================================
     Memory Modal (per-project long-term memory viewer)
     ========================================================== */
  function setupMemoryListeners() {
    const memoryBtn = document.getElementById('memory-btn');
    const overlay = document.getElementById('memory-overlay');
    const closeBtn = document.getElementById('memory-close-btn');
    const closeBtn2 = document.getElementById('memory-close-btn-2');
    const refreshBtn = document.getElementById('memory-refresh-btn');

    if (memoryBtn) memoryBtn.addEventListener('click', openMemoryPanel);
    if (closeBtn) closeBtn.addEventListener('click', closeMemoryPanel);
    if (closeBtn2) closeBtn2.addEventListener('click', closeMemoryPanel);
    if (refreshBtn) refreshBtn.addEventListener('click', openMemoryPanel);

    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeMemoryPanel();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay && overlay.classList.contains('active')) {
        closeMemoryPanel();
      }
    });
  }

  function closeMemoryPanel() {
    const overlay = document.getElementById('memory-overlay');
    if (overlay) overlay.classList.remove('active');
  }

  async function openMemoryPanel() {
    const overlay = document.getElementById('memory-overlay');
    if (!overlay) return;
    overlay.classList.add('active');

    const listEl = document.getElementById('memory-list');
    if (!listEl) return;
    listEl.textContent = '';

    let result;
    try {
      result = await window.kode.listMemory();
    } catch (err) {
      renderMemoryEmptyState(listEl, `❌ Failed to load memory: ${err.message}`);
      return;
    }

    if (!result || !result.success) {
      renderMemoryEmptyState(listEl, result?.error === 'No active project'
        ? '📁 Open a project folder to view its saved memory.'
        : `❌ ${result?.error || 'Failed to load memory.'}`);
      return;
    }

    renderMemoryList(listEl, result.entries || []);
  }

  function renderMemoryEmptyState(listEl, message) {
    const div = document.createElement('div');
    div.className = 'memory-empty-state';
    div.textContent = message;
    listEl.appendChild(div);
  }

  function renderMemoryList(listEl, entries) {
    if (!entries || entries.length === 0) {
      renderMemoryEmptyState(listEl, '🧠 No memories saved yet for this project. The model will save facts here as it works using save_memory.');
      return;
    }

    // Most recently updated first.
    const sorted = [...entries].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

    for (const entry of sorted) {
      const item = document.createElement('div');
      item.className = 'memory-entry';

      const body = document.createElement('div');
      body.className = 'memory-entry-body';

      const keyEl = document.createElement('div');
      keyEl.className = 'memory-entry-key';
      keyEl.textContent = entry.key;
      body.appendChild(keyEl);

      const valueEl = document.createElement('div');
      valueEl.className = 'memory-entry-value';
      valueEl.textContent = entry.value;
      body.appendChild(valueEl);

      const metaParts = [];
      if (Array.isArray(entry.tags) && entry.tags.length > 0) metaParts.push(`tags: ${entry.tags.join(', ')}`);
      if (entry.updatedAt) metaParts.push(`updated ${formatTimeAgo(entry.updatedAt)}`);
      if (metaParts.length > 0) {
        const metaEl = document.createElement('div');
        metaEl.className = 'memory-entry-meta';
        metaEl.textContent = metaParts.join(' · ');
        body.appendChild(metaEl);
      }

      item.appendChild(body);

      const deleteBtn = document.createElement('button');
      deleteBtn.className = 'memory-entry-delete-btn';
      deleteBtn.textContent = '🗑';
      deleteBtn.title = 'Delete this memory';
      deleteBtn.addEventListener('click', async () => {
        deleteBtn.disabled = true;
        try {
          await window.kode.deleteMemoryEntry(entry.key);
        } catch (err) {
          console.error('Failed to delete memory entry:', err);
        }
        openMemoryPanel();
      });
      item.appendChild(deleteBtn);

      listEl.appendChild(item);
    }
  }

  /* ==========================================================
     Processes Modal (background servers started via run_command)
     ========================================================== */
  // run_command detaches server-type commands (npm start, flask run, ...) so they
  // keep running after the tool call returns; processManager on the main-process
  // side buffers their stdout/stderr so this panel can show it live. Track which
  // process's log is currently expanded so incoming 'process-log' events know
  // whether to append directly to the DOM.
  let expandedProcessPid = null;

  function setupProcessesListeners() {
    const btn = document.getElementById('processes-btn');
    const overlay = document.getElementById('processes-overlay');
    const closeBtn = document.getElementById('processes-close-btn');
    const closeBtn2 = document.getElementById('processes-close-btn-2');
    const refreshBtn = document.getElementById('processes-refresh-btn');

    if (btn) btn.addEventListener('click', openProcessesPanel);
    if (closeBtn) closeBtn.addEventListener('click', closeProcessesPanel);
    if (closeBtn2) closeBtn2.addEventListener('click', closeProcessesPanel);
    if (refreshBtn) refreshBtn.addEventListener('click', openProcessesPanel);

    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeProcessesPanel();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay && overlay.classList.contains('active')) {
        closeProcessesPanel();
      }
    });

    // Live log streaming — only touch the DOM for the entry currently expanded,
    // and only while the panel is open.
    if (window.kode.onProcessLog) {
      window.kode.onProcessLog(({ pid, chunk }) => {
        if (pid !== expandedProcessPid) return;
        const overlayEl = document.getElementById('processes-overlay');
        if (!overlayEl || !overlayEl.classList.contains('active')) return;
        const logEl = document.querySelector(`.process-entry[data-pid="${pid}"] .process-entry-log`);
        if (logEl) {
          logEl.textContent += chunk;
          logEl.scrollTop = logEl.scrollHeight;
        }
      });
    }

    // Start/exit change a process's status badge — cheap enough to just re-render
    // the whole (small) list when the panel is open.
    const refreshIfOpen = () => {
      const overlayEl = document.getElementById('processes-overlay');
      if (overlayEl && overlayEl.classList.contains('active')) openProcessesPanel();
    };
    if (window.kode.onProcessExit) window.kode.onProcessExit(refreshIfOpen);
    if (window.kode.onProcessStart) window.kode.onProcessStart(refreshIfOpen);
  }

  function closeProcessesPanel() {
    const overlay = document.getElementById('processes-overlay');
    if (overlay) overlay.classList.remove('active');
  }

  async function openProcessesPanel() {
    const overlay = document.getElementById('processes-overlay');
    if (!overlay) return;
    overlay.classList.add('active');

    const listEl = document.getElementById('processes-list');
    if (!listEl) return;
    listEl.textContent = '';

    let result;
    try {
      result = await window.kode.listProcesses();
    } catch (err) {
      renderProcessEmptyState(listEl, `❌ Failed to load processes: ${err.message}`);
      return;
    }

    if (!result || !result.success) {
      renderProcessEmptyState(listEl, `❌ ${result?.error || 'Failed to load processes.'}`);
      return;
    }

    renderProcessList(listEl, result.processes || []);
  }

  function renderProcessEmptyState(listEl, message) {
    const div = document.createElement('div');
    div.className = 'process-empty-state';
    div.textContent = message;
    listEl.appendChild(div);
  }

  function renderProcessList(listEl, processes) {
    if (!processes || processes.length === 0) {
      renderProcessEmptyState(listEl, '📟 No background servers yet. When the agent runs something like "npm start" or "flask run", it will show up here.');
      return;
    }

    for (const proc of processes) {
      const item = document.createElement('div');
      item.className = 'process-entry';
      item.dataset.pid = String(proc.pid);
      if (proc.pid === expandedProcessPid) item.classList.add('expanded');

      const header = document.createElement('div');
      header.className = 'process-entry-header';

      const cmd = document.createElement('div');
      cmd.className = 'process-entry-command';
      cmd.textContent = `$ ${proc.command}`;
      cmd.title = proc.command;
      header.appendChild(cmd);

      const meta = document.createElement('div');
      meta.className = 'process-entry-meta';
      const metaParts = [];
      if (proc.port) metaParts.push(`:${proc.port}`);
      metaParts.push(`PID ${proc.pid}`);
      metaParts.push(formatTimeAgo(proc.startedAt));
      meta.textContent = metaParts.join(' · ');
      header.appendChild(meta);

      const badge = document.createElement('span');
      badge.className = `process-status-badge process-status-${proc.status}`;
      badge.textContent = proc.status;
      header.appendChild(badge);

      const stopBtn = document.createElement('button');
      stopBtn.className = 'process-entry-stop-btn';
      stopBtn.textContent = '⏹ Stop';
      stopBtn.disabled = proc.status !== 'running';
      stopBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        stopBtn.disabled = true;
        try {
          await window.kode.stopProcess(proc.pid);
        } catch (err) {
          console.error('Failed to stop process:', err);
        }
        openProcessesPanel();
      });
      header.appendChild(stopBtn);

      const logEl = document.createElement('div');
      logEl.className = 'process-entry-log';

      header.addEventListener('click', async () => {
        const isExpanded = item.classList.toggle('expanded');
        expandedProcessPid = isExpanded ? proc.pid : null;
        if (isExpanded) {
          logEl.textContent = 'Loading…';
          try {
            const logResult = await window.kode.getProcessLog(proc.pid);
            logEl.textContent = (logResult && logResult.log) ? logResult.log : '(no output yet)';
            logEl.scrollTop = logEl.scrollHeight;
          } catch (err) {
            logEl.textContent = `Failed to load log: ${err.message}`;
          }
        }
      });

      item.append(header, logEl);
      listEl.appendChild(item);
    }
  }

  /* ==========================================================
     Risky Command Confirmation Modal
     (shown when Settings → Safety → confirm-risky-commands is on
     and the agent wants to run a "risky but allowed" run_command
     pattern — see src/agent/tools.js / main.js's
     makeConfirmCommandCallback)
     ========================================================== */
  function setupCommandConfirmListener() {
    const overlay = document.getElementById('command-confirm-overlay');
    const labelEl = document.getElementById('command-confirm-label');
    const textEl = document.getElementById('command-confirm-text');
    const blockBtn = document.getElementById('command-confirm-block-btn');
    const allowBtn = document.getElementById('command-confirm-allow-btn');
    if (!overlay || !window.kode.onConfirmCommandRequest) return;

    let activeRequestId = null;
    const requestQueue = [];

    const showNextRequest = () => {
      if (activeRequestId || requestQueue.length === 0) return;
      const request = requestQueue.shift();
      activeRequestId = request.requestId;
      if (labelEl) labelEl.textContent = `⚠️ The agent requests approval for ${request.label}. Review the action before allowing.`;
      // textContent (not innerHTML) — command text is untrusted (model/tool output)
      // and must never be interpreted as HTML.
      if (textEl) textEl.textContent = request.command;
      overlay.classList.add('active');
    };

    const respond = (approved) => {
      if (!activeRequestId) return;
      const requestId = activeRequestId;
      activeRequestId = null;
      overlay.classList.remove('active');
      window.kode.respondConfirmCommand(requestId, approved).catch(() => {});
      showNextRequest();
    };

    if (blockBtn) blockBtn.addEventListener('click', () => respond(false));
    if (allowBtn) allowBtn.addEventListener('click', () => respond(true));
    // No overlay-click / Escape-to-dismiss on purpose — an accidental dismiss must
    // never be silently treated as "allow" for a command that pipes/executes remote
    // content. Block/Allow are the only two ways out of this modal.

    window.kode.onConfirmCommandRequest((request) => {
      requestQueue.push(request);
      showNextRequest();
    });
    window.kode.onConfirmCommandCancelled(({ requestId }) => {
      for (let i = requestQueue.length - 1; i >= 0; i--) {
        if (requestQueue[i].requestId === requestId) requestQueue.splice(i, 1);
      }
      if (activeRequestId === requestId) {
        activeRequestId = null;
        overlay.classList.remove('active');
        showNextRequest();
      }
    });
  }

  /* ==========================================================
     Ask User Modal
     (shown when the agent calls the ask_user tool because it's
     genuinely blocked and needs input only the user can give —
     see src/agent/tools.js's ask_user and main.js's
     makeAskUserCallback)
     ========================================================== */
  function setupAskUserListener() {
    const overlay = document.getElementById('ask-user-overlay');
    const questionEl = document.getElementById('ask-user-question');
    const optionsEl = document.getElementById('ask-user-options');
    const freetextEl = document.getElementById('ask-user-freetext');
    const sendBtn = document.getElementById('ask-user-send-btn');
    if (!overlay || !window.kode.onAskUserRequest) return;

    let activeRequestId = null;

    const respond = (answer) => {
      if (!activeRequestId) return;
      const requestId = activeRequestId;
      activeRequestId = null;
      overlay.classList.remove('active');
      if (freetextEl) freetextEl.value = '';
      window.kode.respondAskUser(requestId, answer).catch(() => {});
    };

    if (sendBtn) sendBtn.addEventListener('click', () => respond(freetextEl ? freetextEl.value : ''));
    if (freetextEl) {
      // Cmd/Ctrl+Enter submits without leaving the textarea — plain Enter stays a
      // newline since answers can reasonably be more than one line.
      freetextEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          respond(freetextEl.value);
        }
      });
    }
    // No overlay-click / Escape-to-dismiss on purpose — same reasoning as the risky-
    // command modal: an accidental dismiss must never be silently treated as an answer.

    window.kode.onAskUserRequest(({ requestId, question, options }) => {
      activeRequestId = requestId;
      // textContent (not innerHTML) — question/options are untrusted (model output)
      // and must never be interpreted as HTML.
      if (questionEl) questionEl.textContent = question;

      if (optionsEl) {
        optionsEl.innerHTML = '';
        const opts = Array.isArray(options) ? options : [];
        optionsEl.hidden = opts.length === 0;
        for (const opt of opts) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ask-user-option-btn';
          btn.textContent = opt;
          btn.addEventListener('click', () => respond(opt));
          optionsEl.appendChild(btn);
        }
      }

      if (freetextEl) freetextEl.value = '';
      overlay.classList.add('active');
      if (freetextEl) freetextEl.focus();
    });
    window.kode.onAskUserCancelled(({ requestId }) => {
      if (activeRequestId !== requestId) return;
      activeRequestId = null;
      overlay.classList.remove('active');
      if (freetextEl) freetextEl.value = '';
    });
  }

  /* ==========================================================
     Settings Modal
     ========================================================== */
  function setupSettingsListeners() {
    const settingsBtn = document.getElementById('settings-btn');
    const overlay = document.getElementById('settings-overlay');
    const closeBtn = document.getElementById('settings-close-btn');
    const cancelBtn = document.getElementById('settings-cancel-btn');
    const saveBtn = document.getElementById('settings-save-btn');

    // Open
    if (settingsBtn) settingsBtn.addEventListener('click', openSettings);

    // Close
    if (closeBtn) closeBtn.addEventListener('click', closeSettings);
    if (cancelBtn) cancelBtn.addEventListener('click', closeSettings);

    // Close on overlay click (not modal itself)
    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeSettings();
      });
    }

    // Close on Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && overlay && overlay.classList.contains('active')) {
        closeSettings();
      }
    });

    // Save
    if (saveBtn) saveBtn.addEventListener('click', saveSettingsHandler);

    // Provider tabs
    const tabOllama = document.getElementById('tab-ollama');
    const tabDeepseek = document.getElementById('tab-deepseek');
    const tabOpenai = document.getElementById('tab-openai');
    const tabAnthropic = document.getElementById('tab-anthropic');
    const tabOpenrouter = document.getElementById('tab-openrouter');
    const tabFreemodel = document.getElementById('tab-freemodel');
    const tabLmstudio = document.getElementById('tab-lmstudio');
    const tabCustom = document.getElementById('tab-custom');

    if (tabOllama) tabOllama.addEventListener('click', () => switchProviderTab('ollama'));
    if (tabDeepseek) tabDeepseek.addEventListener('click', () => switchProviderTab('deepseek'));
    if (tabOpenai) tabOpenai.addEventListener('click', () => switchProviderTab('openai'));
    if (tabAnthropic) tabAnthropic.addEventListener('click', () => switchProviderTab('anthropic'));
    if (tabOpenrouter) tabOpenrouter.addEventListener('click', () => switchProviderTab('openrouter'));
    if (tabFreemodel) tabFreemodel.addEventListener('click', () => switchProviderTab('freemodel'));
    if (tabLmstudio) tabLmstudio.addEventListener('click', () => switchProviderTab('lmstudio'));
    if (tabCustom) tabCustom.addEventListener('click', () => switchProviderTab('custom'));

    // Test buttons
    const testOllama = document.getElementById('test-ollama-btn');
    const testDeepseek = document.getElementById('test-deepseek-btn');
    const testOpenai = document.getElementById('test-openai-btn');
    const testAnthropic = document.getElementById('test-anthropic-btn');
    const testOpenrouter = document.getElementById('test-openrouter-btn');
    const testFreemodel = document.getElementById('test-freemodel-btn');
    const testLmstudio = document.getElementById('test-lmstudio-btn');
    const testCustom = document.getElementById('test-custom-btn');

    if (testOllama) testOllama.addEventListener('click', testOllamaConnection);
    if (testDeepseek) testDeepseek.addEventListener('click', testDeepseekConnection);
    if (testOpenai) testOpenai.addEventListener('click', testOpenaiConnection);
    if (testAnthropic) testAnthropic.addEventListener('click', testAnthropicConnection);
    if (testOpenrouter) testOpenrouter.addEventListener('click', testOpenrouterConnection);
    if (testFreemodel) testFreemodel.addEventListener('click', testFreemodelConnection);
    if (testLmstudio) testLmstudio.addEventListener('click', testLmstudioConnection);
    if (testCustom) testCustom.addEventListener('click', testCustomConnection);

    // API key visibility toggles — same pattern for all cloud/custom providers
    setupKeyVisibilityToggle('toggle-key-vis', 'deepseek-key');
    setupKeyVisibilityToggle('toggle-openai-key-vis', 'openai-key');
    setupKeyVisibilityToggle('toggle-anthropic-key-vis', 'anthropic-key');
    setupKeyVisibilityToggle('toggle-openrouter-key-vis', 'openrouter-key');
    setupKeyVisibilityToggle('toggle-freemodel-key-vis', 'freemodel-key');
    setupKeyVisibilityToggle('toggle-custom-key-vis', 'custom-key');
    setupKeyVisibilityToggle('toggle-firecrawl-key-vis', 'firecrawl-key');
    setupKeyVisibilityToggle('toggle-brave-key-vis', 'brave-key');
  }

  function setupKeyVisibilityToggle(toggleId, inputId) {
    const toggleVis = document.getElementById(toggleId);
    if (!toggleVis) return;
    toggleVis.addEventListener('click', () => {
      const input = document.getElementById(inputId);
      if (!input) return;
      if (input.type === 'password') {
        input.type = 'text';
        toggleVis.textContent = '🙈';
      } else {
        input.type = 'password';
        toggleVis.textContent = '👁';
      }
    });
  }

  async function openSettings() {
    const overlay = document.getElementById('settings-overlay');
    if (!overlay) return;

    // Load current settings
    try {
      const settings = await window.kode.getSettings();
      const hostInput = document.getElementById('ollama-host');
      const portInput = document.getElementById('ollama-port');
      const keyInput = document.getElementById('deepseek-key');
      const openaiKeyInput = document.getElementById('openai-key');
      const anthropicKeyInput = document.getElementById('anthropic-key');
      const openrouterKeyInput = document.getElementById('openrouter-key');
      const freemodelKeyInput = document.getElementById('freemodel-key');
      const freemodelContextInput = document.getElementById('freemodel-context-size');
      const customBaseUrlInput = document.getElementById('custom-base-url');
      const customKeyInput = document.getElementById('custom-key');
      const customContextInput = document.getElementById('custom-context-size');
      const lmstudioBaseUrlInput = document.getElementById('lmstudio-base-url');
      const lmstudioContextInput = document.getElementById('lmstudio-context-size');
      const contextInput = document.getElementById('max-context-tokens');
      const toolIterationsInput = document.getElementById('max-tool-iterations');
      const reasoningEffortInput = document.getElementById('reasoning-effort');
      const confirmRiskyInput = document.getElementById('confirm-risky-commands');
      const firecrawlKeyInput = document.getElementById('firecrawl-key');
      const braveKeyInput = document.getElementById('brave-key');

      if (hostInput) hostInput.value = settings.ollamaHost || 'localhost';
      if (portInput) portInput.value = settings.ollamaPort || 11434;
      if (keyInput) keyInput.value = settings.deepseekApiKey || '';
      if (openaiKeyInput) openaiKeyInput.value = settings.openaiApiKey || '';
      if (anthropicKeyInput) anthropicKeyInput.value = settings.anthropicApiKey || '';
      if (openrouterKeyInput) openrouterKeyInput.value = settings.openrouterApiKey || '';
      if (freemodelKeyInput) freemodelKeyInput.value = settings.freemodelApiKey || '';
      if (freemodelContextInput) freemodelContextInput.value = String(settings.freemodelContextSize || 32768);
      if (customBaseUrlInput) customBaseUrlInput.value = settings.customBaseUrl || '';
      if (customKeyInput) customKeyInput.value = settings.customApiKey || '';
      if (customContextInput) customContextInput.value = String(settings.customContextSize || 32768);
      if (lmstudioBaseUrlInput) lmstudioBaseUrlInput.value = settings.lmstudioBaseUrl || 'http://localhost:1234/v1';
      if (lmstudioContextInput) lmstudioContextInput.value = String(settings.lmstudioContextSize || 8192);
      if (contextInput) contextInput.value = String(settings.maxContextTokens || 16384);
      if (toolIterationsInput) toolIterationsInput.value = String(settings.maxToolIterations || 25);
      if (reasoningEffortInput) reasoningEffortInput.value = settings.reasoningEffort || 'medium';
      if (confirmRiskyInput) confirmRiskyInput.checked = settings.confirmRiskyCommands !== false;
      if (firecrawlKeyInput) firecrawlKeyInput.value = settings.firecrawlApiKey || '';
      if (braveKeyInput) braveKeyInput.value = settings.braveSearchApiKey || '';

      switchProviderTab(settings.provider || 'ollama');
    } catch (err) {
      console.error('Failed to load settings:', err);
    }

    // Clear previous test results
    clearTestResults();

    overlay.classList.add('active');
  }

  function closeSettings() {
    const overlay = document.getElementById('settings-overlay');
    if (overlay) overlay.classList.remove('active');
  }

  function switchProviderTab(provider) {
    // Update tab buttons
    document.querySelectorAll('.provider-tab').forEach(tab => {
      tab.classList.toggle('active', tab.dataset.provider === provider);
    });

    // Update config panels
    document.getElementById('config-ollama')?.classList.toggle('active', provider === 'ollama');
    document.getElementById('config-deepseek')?.classList.toggle('active', provider === 'deepseek');
    document.getElementById('config-openai')?.classList.toggle('active', provider === 'openai');
    document.getElementById('config-anthropic')?.classList.toggle('active', provider === 'anthropic');
    document.getElementById('config-openrouter')?.classList.toggle('active', provider === 'openrouter');
    document.getElementById('config-freemodel')?.classList.toggle('active', provider === 'freemodel');
    document.getElementById('config-lmstudio')?.classList.toggle('active', provider === 'lmstudio');
    document.getElementById('config-custom')?.classList.toggle('active', provider === 'custom');

    // "Max Context Window" (agent/core.js's maxContextCap) only ever applies to Ollama
    // — it exists purely to protect local RAM/VRAM from an oversized KV cache, and is
    // silently ignored for every cloud provider (they always use the model's own real
    // context window instead — see AgentCore._getContextSize). Without this, changing
    // it while a cloud provider is selected looks like it does nothing, because it doesn't.
    const isOllama = provider === 'ollama';
    const contextSelect = document.getElementById('max-context-tokens');
    const contextHint = document.getElementById('context-window-hint');
    const cloudNote = document.getElementById('context-window-cloud-note');
    if (contextSelect) contextSelect.disabled = !isOllama;
    if (contextHint) contextHint.hidden = !isOllama;
    if (cloudNote) {
      cloudNote.hidden = isOllama;
      if (!isOllama) {
        const label = PROVIDER_LABELS[provider] || provider;
        cloudNote.textContent = `ℹ️ This only applies to Ollama (local models) — it protects your machine's RAM/VRAM. ${label} always uses its model's own full context window automatically, so this setting has no effect here.`;
      }
    }
  }

  function getSelectedProvider() {
    const activeTab = document.querySelector('.provider-tab.active');
    return activeTab ? activeTab.dataset.provider : 'ollama';
  }

  async function testOllamaConnection() {
    const btn = document.getElementById('test-ollama-btn');
    const resultEl = document.getElementById('ollama-result');
    const host = document.getElementById('ollama-host')?.value?.trim() || 'localhost';
    const port = parseInt(document.getElementById('ollama-port')?.value, 10) || 11434;

    if (!btn || !resultEl) return;

    btn.classList.add('testing');
    btn.innerHTML = '<span>⏳</span> Testing...';
    resultEl.className = 'connection-result';
    resultEl.classList.remove('visible');

    try {
      const result = await window.kode.testConnection({
        provider: 'ollama',
        ollamaHost: host,
        ollamaPort: port,
      });

      resultEl.classList.add('visible');
      if (result.connected) {
        resultEl.className = 'connection-result visible success';
        resultEl.textContent = `✅ Connected to Ollama at ${host}:${port}`;
      } else {
        resultEl.className = 'connection-result visible error';
        resultEl.textContent = `❌ Cannot connect: ${result.error || 'Unknown error'}`;
      }
    } catch (err) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = `❌ Error: ${err.message}`;
    } finally {
      btn.classList.remove('testing');
      btn.innerHTML = '<span>🔍</span> Test Connection';
    }
  }

  /**
   * Generic "validate an API key against a cloud provider" flow, shared by DeepSeek,
   * OpenAI, and Anthropic — they only differ in which settings key/DOM ids they use.
   */
  async function testApiKeyConnection({ provider, btnId, resultId, inputId, label }) {
    const btn = document.getElementById(btnId);
    const resultEl = document.getElementById(resultId);
    const apiKey = document.getElementById(inputId)?.value?.trim() || '';

    if (!btn || !resultEl) return;

    if (!apiKey) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = '❌ Please enter an API key';
      return;
    }

    btn.classList.add('testing');
    btn.innerHTML = '<span>⏳</span> Testing...';
    resultEl.className = 'connection-result';
    resultEl.classList.remove('visible');

    try {
      const result = await window.kode.testConnection({
        provider,
        [`${provider}ApiKey`]: apiKey,
      });

      resultEl.classList.add('visible');
      if (result.connected) {
        resultEl.className = 'connection-result visible success';
        resultEl.textContent = `✅ ${label} API key is valid`;
      } else {
        resultEl.className = 'connection-result visible error';
        resultEl.textContent = `❌ Invalid: ${result.error || 'Authentication failed'}`;
      }
    } catch (err) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = `❌ Error: ${err.message}`;
    } finally {
      btn.classList.remove('testing');
      btn.innerHTML = '<span>🔍</span> Test API Key';
    }
  }

  const testDeepseekConnection = () => testApiKeyConnection({ provider: 'deepseek', btnId: 'test-deepseek-btn', resultId: 'deepseek-result', inputId: 'deepseek-key', label: 'DeepSeek' });
  const testOpenaiConnection = () => testApiKeyConnection({ provider: 'openai', btnId: 'test-openai-btn', resultId: 'openai-result', inputId: 'openai-key', label: 'OpenAI' });
  const testAnthropicConnection = () => testApiKeyConnection({ provider: 'anthropic', btnId: 'test-anthropic-btn', resultId: 'anthropic-result', inputId: 'anthropic-key', label: 'Claude' });
  // OpenRouter's base URL is fixed (see main.js's OPENROUTER_BASE_URL) — only the key
  // is user-supplied, so this fits the plain API-key flow just like the three above.
  const testOpenrouterConnection = () => testApiKeyConnection({ provider: 'openrouter', btnId: 'test-openrouter-btn', resultId: 'openrouter-result', inputId: 'openrouter-key', label: 'OpenRouter' });
  const testFreemodelConnection = () => testApiKeyConnection({ provider: 'freemodel', btnId: 'test-freemodel-btn', resultId: 'freemodel-result', inputId: 'freemodel-key', label: 'FreeModel' });

  /**
   * "Other (Custom)" needs its own flow rather than testApiKeyConnection() — it
   * requires a base URL (not just an API key, which is itself optional here for
   * no-auth local servers).
   */
  async function testCustomConnection() {
    const btn = document.getElementById('test-custom-btn');
    const resultEl = document.getElementById('custom-result');
    const baseUrl = document.getElementById('custom-base-url')?.value?.trim() || '';
    const apiKey = document.getElementById('custom-key')?.value?.trim() || '';

    if (!btn || !resultEl) return;

    if (!baseUrl) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = '❌ Please enter a base URL';
      return;
    }

    btn.classList.add('testing');
    btn.innerHTML = '<span>⏳</span> Testing...';
    resultEl.className = 'connection-result';
    resultEl.classList.remove('visible');

    try {
      const result = await window.kode.testConnection({
        provider: 'custom',
        customBaseUrl: baseUrl,
        customApiKey: apiKey,
      });

      resultEl.classList.add('visible');
      if (result.connected) {
        resultEl.className = 'connection-result visible success';
        resultEl.textContent = '✅ Connected successfully';
      } else {
        resultEl.className = 'connection-result visible error';
        resultEl.textContent = `❌ ${result.error || 'Connection failed'}`;
      }
    } catch (err) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = `❌ Error: ${err.message}`;
    } finally {
      btn.classList.remove('testing');
      btn.innerHTML = '<span>🔍</span> Test Connection';
    }
  }

  /** LM Studio: a local server needing only a base URL (no key), like Custom. */
  async function testLmstudioConnection() {
    const btn = document.getElementById('test-lmstudio-btn');
    const resultEl = document.getElementById('lmstudio-result');
    const baseUrl = document.getElementById('lmstudio-base-url')?.value?.trim() || '';
    if (!btn || !resultEl) return;

    if (!baseUrl) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = '❌ Please enter the LM Studio server URL';
      return;
    }

    btn.classList.add('testing');
    btn.innerHTML = '<span>⏳</span> Testing...';
    resultEl.className = 'connection-result';
    resultEl.classList.remove('visible');

    try {
      const result = await window.kode.testConnection({ provider: 'lmstudio', lmstudioBaseUrl: baseUrl });
      resultEl.classList.add('visible');
      if (result.connected) {
        resultEl.className = 'connection-result visible success';
        resultEl.textContent = '✅ Connected — make sure a model is loaded in LM Studio.';
      } else {
        resultEl.className = 'connection-result visible error';
        resultEl.textContent = `❌ ${result.error || 'Connection failed'} — is the LM Studio server started?`;
      }
    } catch (err) {
      resultEl.className = 'connection-result visible error';
      resultEl.textContent = `❌ Error: ${err.message}`;
    } finally {
      btn.classList.remove('testing');
      btn.innerHTML = '<span>🔍</span> Test Connection';
    }
  }

  function clearTestResults() {
    ['ollama-result', 'deepseek-result', 'openai-result', 'anthropic-result', 'openrouter-result', 'freemodel-result', 'lmstudio-result', 'custom-result'].forEach(id => {
      const el = document.getElementById(id);
      if (el) {
        el.className = 'connection-result';
        el.textContent = '';
      }
    });
  }

  async function saveSettingsHandler() {
    const provider = getSelectedProvider();
    const host = document.getElementById('ollama-host')?.value?.trim() || 'localhost';
    const port = parseInt(document.getElementById('ollama-port')?.value, 10) || 11434;
    const apiKey = document.getElementById('deepseek-key')?.value?.trim() || '';
    const openaiApiKey = document.getElementById('openai-key')?.value?.trim() || '';
    const anthropicApiKey = document.getElementById('anthropic-key')?.value?.trim() || '';
    const openrouterApiKey = document.getElementById('openrouter-key')?.value?.trim() || '';
    const freemodelApiKey = document.getElementById('freemodel-key')?.value?.trim() || '';
    const freemodelContextSize = parseInt(document.getElementById('freemodel-context-size')?.value, 10) || 32768;
    const customBaseUrl = document.getElementById('custom-base-url')?.value?.trim() || '';
    const customApiKey = document.getElementById('custom-key')?.value?.trim() || '';
    const customContextSize = parseInt(document.getElementById('custom-context-size')?.value, 10) || 32768;
    const lmstudioBaseUrl = document.getElementById('lmstudio-base-url')?.value?.trim() || 'http://localhost:1234/v1';
    const lmstudioContextSize = parseInt(document.getElementById('lmstudio-context-size')?.value, 10) || 8192;
    const maxContextTokens = parseInt(document.getElementById('max-context-tokens')?.value, 10) || 16384;
    const maxToolIterations = parseInt(document.getElementById('max-tool-iterations')?.value, 10) || 25;
    const reasoningEffort = document.getElementById('reasoning-effort')?.value || 'medium';
    const confirmRiskyCommands = document.getElementById('confirm-risky-commands')?.checked !== false;
    const firecrawlApiKey = document.getElementById('firecrawl-key')?.value?.trim() || '';
    const braveSearchApiKey = document.getElementById('brave-key')?.value?.trim() || '';

    try {
      const result = await window.kode.saveSettings({
        provider,
        ollamaHost: host,
        ollamaPort: port,
        deepseekApiKey: apiKey,
        openaiApiKey,
        anthropicApiKey,
        openrouterApiKey,
        freemodelApiKey,
        freemodelContextSize,
        customBaseUrl,
        customApiKey,
        customContextSize,
        lmstudioBaseUrl,
        lmstudioContextSize,
        maxContextTokens,
        maxToolIterations,
        reasoningEffort,
        confirmRiskyCommands,
        firecrawlApiKey,
        braveSearchApiKey,
      });

      if (result.success) {
        closeSettings();
        // Refresh connection status and models (loadModels also refreshes the
        // context-window hint against the newly-saved cap)
        await checkConnection();
        await loadModels();
      } else {
        console.error('Failed to save settings:', result.error);
      }
    } catch (err) {
      console.error('Failed to save settings:', err);
    }
  }
})();
