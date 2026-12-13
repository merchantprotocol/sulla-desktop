// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteApiClient } from './api.js';
import { DecisionInteractionController } from './decisions.js';
import { TranscriptScroller } from './scroller.js';
import { TranscriptFormatter } from './transcript.js';
import { RemoteViewsRenderer } from './views.js';

export class SullaRemotePwaApp {
  constructor(root) {
    this.root = root;
    this.api = new RemoteApiClient();
    this.transcript = new TranscriptFormatter();
    this.views = new RemoteViewsRenderer(this.transcript);
    this.scroller = new TranscriptScroller();
    this.state = {
      authenticated:         false,
      authInfo:              null,
      session:               null,
      view:                  'chat',
      busy:                  false,
      error:                 null,
      notice:                null,
      wsConnected:           false,
      pairTokenInput:        '',
      deviceNameInput:       '',
      tabs:                  [],
      selectedTabId:         null,
      selectedThreadId:      null,
      messagesByThread:      new Map(),
      streamingByThread:     new Map(),
      activityByThread:      new Map(),
      runningThreads:        new Set(),
      decisions:             [],
      questionAnswers:       new Map(),
      agents:                [],
      config:                null,
      diagnostics:           null,
      lastPing:              null,
      deferredInstallPrompt: null,
      showJumpBottom:        false,
      tabPickerOpen:         false,
      detailLevel:           this.transcript.loadDetailLevel(),
      fontSize:              this.transcript.loadFontSize(),
    };
    this.decisionCtrl = new DecisionInteractionController(this.api, this.state, () => this.render());
  }

  async start() {
    if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined);
    window.addEventListener('beforeinstallprompt', (event) => {
      event.preventDefault();
      this.state.deferredInstallPrompt = event;
      this.render();
    });
    this.consumePairFragment();
    this.bindEvents();
    this.api.onConnectionState((connected) => { this.state.wsConnected = connected; this.render(); });
    this.api.onEvent(event => this.handleServerEvent(event));
    await this.refreshAuthAndBoot();
  }

  consumePairFragment() {
    const match = /[#&]pair=([^&]+)/.exec(window.location.hash || '');
    if (!match) return;
    try { this.state.pairTokenInput = decodeURIComponent(match[1]); } catch { this.state.pairTokenInput = match[1]; }
    window.history.replaceState(null, '', window.location.pathname + window.location.search);
  }

  async refreshAuthAndBoot() {
    this.state.error = null;
    try {
      const info = await this.api.authStatus();
      this.state.authInfo = info;
      this.state.authenticated = Boolean(info.authenticated);
      this.state.session = info.session || null;
      if (this.state.authenticated) {
        this.api.connectSocket();
        await this.loadInitialWorkspace();
      }
    } catch (error) {
      this.state.error = `Cannot reach Sulla Desktop (${ error.message }). Make sure Tailscale VPN is on and your Mac is awake.`;
    }
    this.render();
  }

  async loadInitialWorkspace() {
    const [tabsRes, agentsRes, configRes, decisionsRes] = await Promise.all([
      this.api.listTabs().catch(() => ({ tabs: [], activeTabId: null })),
      this.api.listAgents().catch(() => ({ agents: [] })),
      this.api.getConfig().catch(() => null),
      this.api.listDecisions().catch(() => ({ decisions: [] })),
    ]);
    this.state.tabs = tabsRes.tabs || [];
    this.state.agents = agentsRes.agents || [];
    this.state.config = configRes;
    this.state.decisions = decisionsRes.decisions || [];
    const initialTab = this.state.tabs.find(t => t.tabId === tabsRes.activeTabId) || this.state.tabs[0] || null;
    if (initialTab) await this.selectTab(initialTab.tabId, false);
  }

  async selectTab(tabId, focusOnDesktop = false) {
    const tab = this.state.tabs.find(t => t.tabId === tabId);
    if (!tab) return;
    this.state.selectedTabId = tab.tabId;
    this.state.selectedThreadId = tab.backendThreadId || tab.chatThreadId || tab.tabId;
    this.state.tabPickerOpen = false;
    this.state.error = null;
    this.scroller.pinToBottom();
    this.render();
    if (focusOnDesktop) this.api.focusTab(tab.tabId).catch(() => undefined);
    await this.loadMessages(this.state.selectedThreadId);
  }

  async loadMessages(threadId) {
    if (!threadId) return;
    try {
      const res = await this.api.getMessages(threadId);
      const canonical = res.threadId || threadId;
      this.state.selectedThreadId = canonical;
      this.state.messagesByThread.set(canonical, res.messages || []);
      if (res.running) this.state.runningThreads.add(canonical); else this.state.runningThreads.delete(canonical);
      if (res.streaming) this.state.streamingByThread.set(canonical, res.streaming); else this.state.streamingByThread.delete(canonical);
      this.scroller.pinToBottom();
      this.render();
      this.scroller.scrollToBottom(false);
    } catch (error) {
      this.state.error = error.message;
      this.render();
    }
  }

  async runDiagnostics() {
    this.state.busy = true;
    this.state.error = null;
    this.state.notice = null;
    this.render();
    try {
      const [report, ping] = await Promise.all([this.api.diagnostics(), this.api.pingSocket()]);
      this.state.diagnostics = report;
      this.state.lastPing = ping;
      this.state.notice = report.runtime.postgresReady && report.runtime.wsHubConnected
        ? 'Tailscale HTTPS and Sulla Desktop are confirmed and ready.'
        : 'Connected to Sulla Desktop, but some local services are still starting.';
    } catch (error) {
      this.state.error = error.message;
    } finally {
      this.state.busy = false;
      this.render();
    }
  }

  handleServerEvent(event) {
    if (!event?.type) return;
    if (event.type === 'session.revoked') {
      this.state.authenticated = false;
      this.state.error = 'This device session was revoked on Sulla Desktop. Pair again to reconnect.';
      this.render();
      return;
    }
    if (event.type === 'hello' || event.type === 'tabs.updated') {
      const nextTabs = event.tabs || [];
      const tabsChanged = JSON.stringify(nextTabs) !== JSON.stringify(this.state.tabs);
      const decisionsChanged = Array.isArray(event.decisions) && JSON.stringify(event.decisions) !== JSON.stringify(this.state.decisions);
      this.state.tabs = nextTabs;
      if (Array.isArray(event.decisions)) this.state.decisions = event.decisions;
      if (!this.state.selectedTabId && this.state.tabs.length) {
        const active = this.state.tabs.find(t => t.tabId === event.activeTabId) || this.state.tabs[0];
        void this.selectTab(active.tabId, false);
        return;
      }
      if (event.type === 'hello' || tabsChanged || decisionsChanged) this.render();
      return;
    }
    if (event.type === 'chat.stream' || event.type === 'chat.activity') {
      this.state.runningThreads.add(event.threadId);
      if (event.type === 'chat.stream') this.state.streamingByThread.set(event.threadId, event.delta || '');
      else this.state.activityByThread.set(event.threadId, event.message || '');
      if (event.threadId === this.state.selectedThreadId) {
        const level = this.state.detailLevel;
        const streamHtml = level === 'brief' ? '' : this.transcript.renderMarkdown(this.state.streamingByThread.get(event.threadId) || '');
        const actText = this.transcript.resolveActivityBarText(level, this.state.activityByThread.get(event.threadId) || '', 'working', 'Working', true);
        this.scroller.patchLiveStream(streamHtml, actText, true);
      }
      return;
    }
    if (event.type === 'chat.message') {
      const list = this.state.messagesByThread.get(event.threadId) || [];
      if (!list.some(m => m.id === event.message.id)) {
        list.push(event.message);
        this.state.messagesByThread.set(event.threadId, list);
      }
      if (event.message.role === 'assistant') this.state.streamingByThread.delete(event.threadId);
      if (event.threadId === this.state.selectedThreadId) { this.render(); }
      return;
    }
    if (event.type === 'chat.done' || event.type === 'chat.stopped') {
      this.state.runningThreads.delete(event.threadId);
      this.state.streamingByThread.delete(event.threadId);
      this.state.activityByThread.delete(event.threadId);
      if (event.threadId === this.state.selectedThreadId) this.render();
      return;
    }
    if (event.type === 'decision.pending' && event.decision && !this.state.decisions.some(d => d.id === event.decision.id)) {
      this.state.decisions.push(event.decision);
      this.render();
      return;
    }
    if (event.type === 'decision.resolved') {
      this.state.decisions = this.state.decisions.filter(d => d.id !== event.id);
      this.render();
    }
  }

  bindEvents() {
    this.root.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (target) void this.handleAction(target.dataset.action, target.dataset);
    });
    this.root.addEventListener('input', (e) => {
      const input = e.target.closest('input[data-question-custom]');
      if (input) this.decisionCtrl.updateCustomInput(input.dataset.id, Number(input.dataset.qi), input.value);
    });
    this.root.addEventListener('submit', (e) => {
      const form = e.target.closest('form[data-form]');
      if (!form) return;
      e.preventDefault();
      void this.handleSubmit(form.dataset.form, new FormData(form), form);
    });
  }

  async handleAction(action, data) {
    this.state.error = null;
    this.state.notice = null;
    if (action === 'recheck-auth') return this.refreshAuthAndBoot();
    if (action === 'toggle-settings') {
      if (!this.state.authenticated) return;
      this.state.view = this.state.view === 'settings' ? 'chat' : 'settings';
      this.render();
      if (this.state.view === 'settings') await this.runDiagnostics();
      return;
    }
    if (action === 'close-settings') { this.state.view = 'chat'; this.render(); return; }
    if (action === 'run-diagnostics') return this.runDiagnostics();
    if (action === 'refresh-pwa') return this.api.refreshAppAndClearCache();
    if (action === 'install-pwa' && this.state.deferredInstallPrompt) {
      await this.state.deferredInstallPrompt.prompt();
      this.state.deferredInstallPrompt = null;
      this.render();
      return;
    }
    if (action === 'select-tab') return this.selectTab(data.tabId, false);
    if (action === 'toggle-tab-picker') { this.state.tabPickerOpen = !this.state.tabPickerOpen; this.render(); return; }
    if (action === 'close-tab-picker') { this.state.tabPickerOpen = false; this.render(); return; }
    if (action === 'set-detail-level') { this.state.detailLevel = this.transcript.saveDetailLevel(data.level); this.render(); return; }
    if (action === 'text-size-down') { this.state.fontSize = this.transcript.adjustFontSize(this.state.fontSize, -1); return; }
    if (action === 'text-size-up') { this.state.fontSize = this.transcript.adjustFontSize(this.state.fontSize, 1); return; }
    if (action === 'scroll-bottom') { this.state.tabPickerOpen = false; this.scroller.scrollToBottom(true); return; }
    if (action === 'focus-tab') {
      this.state.tabPickerOpen = false;
      await this.api.focusTab(data.tabId).catch(err => { this.state.error = err.message; });
      this.render();
      return;
    }
    if (action === 'close-tab') {
      this.state.tabPickerOpen = false;
      const current = this.state.tabs.find(t => t.tabId === data.tabId);
      if (!window.confirm(`Close "${ current?.title || 'this chat tab' }" in Sulla Desktop?`)) { this.render(); return; }
      await this.api.closeTab(data.tabId).catch(err => { this.state.error = err.message; });
      if (this.state.selectedTabId === data.tabId) { this.state.selectedTabId = null; this.state.selectedThreadId = null; }
      const tabsRes = await this.api.listTabs().catch(() => ({ tabs: [] }));
      this.state.tabs = tabsRes.tabs || [];
      if (this.state.tabs[0]) await this.selectTab(this.state.tabs[0].tabId, false);
      else this.render();
      return;
    }
    if (action === 'rename-tab') {
      this.state.tabPickerOpen = false;
      const current = this.state.tabs.find(t => t.tabId === data.tabId);
      const nextTitle = window.prompt('Rename chat tab', current?.title || '');
      if (nextTitle && nextTitle.trim()) {
        await this.api.renameTab(data.tabId, nextTitle.trim()).catch(err => { this.state.error = err.message; });
      }
      this.render();
      return;
    }
    if (action === 'new-chat') {
      const created = await this.api.createChatTab({ agentId: this.state.config?.defaultAgentId });
      const tabsRes = await this.api.listTabs().catch(() => ({ tabs: this.state.tabs }));
      this.state.tabs = tabsRes.tabs || this.state.tabs;
      if (created.tabId) this.state.selectedTabId = created.tabId;
      if (created.threadId) { this.state.selectedThreadId = created.threadId; this.state.messagesByThread.set(created.threadId, []); }
      this.render();
      return;
    }
    if (action === 'stop-run' && this.state.selectedThreadId) {
      await this.api.stopRun(this.state.selectedThreadId).catch(err => { this.state.error = err.message; });
      this.render();
      return;
    }
    if (action === 'pick-question-option') return this.decisionCtrl.pickOption(data.id, Number(data.qi), data.option || '', data.multi === '1');
    if (action === 'submit-question') return this.decisionCtrl.submitQuestion(data.id, data.conv);
    if (action === 'dismiss-decision') return this.decisionCtrl.dismiss(data.id);
    if (action === 'resolve-decision') return this.decisionCtrl.resolveApproval(data.id, data.conv, data.decision);
    if (action === 'logout') {
      await this.api.logout().catch(() => undefined);
      this.api.disconnectSocket();
      this.state.authenticated = false;
      this.state.view = 'chat';
      this.state.notice = 'Device unpaired.';
      this.render();
    }
  }

  async handleSubmit(formName, formData, formEl) {
    this.state.error = null;
    this.state.notice = null;
    if (formName === 'pair') {
      const token = String(formData.get('token') || '').trim();
      const deviceName = String(formData.get('deviceName') || '').trim();
      this.state.pairTokenInput = token;
      this.state.deviceNameInput = deviceName;
      this.state.busy = true;
      this.render();
      try {
        const res = await this.api.pair(token, deviceName);
        this.state.authenticated = true;
        this.state.session = res.session;
        this.state.pairTokenInput = '';
        this.api.connectSocket();
        await this.loadInitialWorkspace();
        this.state.view = 'settings';
        await this.runDiagnostics();
      } catch (error) {
        this.state.error = error.message;
      } finally {
        this.state.busy = false;
        this.render();
      }
      return;
    }
    if (formName === 'config') {
      try {
        this.state.config = await this.api.updateConfig({
          deviceName:     String(formData.get('deviceName') || '').trim(),
          defaultAgentId: String(formData.get('defaultAgentId') || '').trim(),
        });
        this.state.notice = 'Configuration saved.';
      } catch (error) {
        this.state.error = error.message;
      }
      this.render();
      return;
    }
    if (formName === 'send') {
      const content = String(formData.get('content') || '').trim();
      if (!content) return;
      let threadId = this.state.selectedThreadId;
      if (!threadId) {
        const created = await this.api.createChatTab({ agentId: this.state.config?.defaultAgentId });
        threadId = created.threadId;
        this.state.selectedTabId = created.tabId || null;
        this.state.selectedThreadId = threadId;
      }
      const inject = this.state.runningThreads.has(threadId);
      this.scroller.pinToBottom();
      this.scroller.clearDraft();
      const textarea = formEl.querySelector('textarea');
      if (textarea) textarea.value = '';
      try {
        await this.api.sendMessage(threadId, content, this.state.config?.defaultAgentId, inject);
      } catch (error) {
        this.state.error = error.message;
        this.render();
      }
    }
  }

  render() {
    this.scroller.captureBeforeRender();
    this.state.showJumpBottom = this.scroller.showJumpBottom;
    this.root.innerHTML = !this.state.authenticated
      ? this.views.renderConnectView(this.state)
      : this.state.view === 'settings'
        ? this.views.renderSettingsView(this.state)
        : this.views.renderChatWorkspace(this.state);
    this.scroller.attachAfterRender();
  }
}

const appRoot = document.getElementById('app');
if (appRoot) void new SullaRemotePwaApp(appRoot).start();
