// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RemoteApiClient } from './api.js?v=34';
import { DecisionInteractionController } from './decisions.js?v=34';
import { HeartbeatSheetController } from './heartbeat.js?v=34';
import { TranscriptScroller } from './scroller.js?v=34';
import { ThreadSyncController } from './sync.js?v=34';
import { TranscriptFormatter } from './transcript.js?v=34';
import { RemoteViewsRenderer } from './views.js?v=34';

export class SullaRemotePwaApp {
  constructor(root) {
    this.root = root;
    this.api = new RemoteApiClient();
    this.transcript = new TranscriptFormatter();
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
      heartbeatByThread:     new Map(),
      runningThreads:        new Set(),
      decisions:             [],
      dismissedDecisionIds:  new Set(),
      decisionsExpanded:     false,
      statusReportByThread:  new Map(),
      questionAnswers:       new Map(),
      agents:                [],
      config:                null,
      diagnostics:           null,
      lastPing:              null,
      deferredInstallPrompt: null,
      showJumpBottom:        false,
      tabPickerOpen:         false,
      hbSheetOpen:           false,
      hbDraft:               null,
      hbSaving:              false,
      hbError:               null,
      detailLevel:           this.transcript.loadDetailLevel(),
      fontSize:              this.transcript.loadFontSize(),
      expandedMessageId:     null,
      replyToExcerpt:        '',
      streamDomDirty:        false,
    };
    this.decisionCtrl = new DecisionInteractionController(this.api, this.state, () => this.render());
    this.heartbeatCtrl = new HeartbeatSheetController(this.api, this.state, () => this.render());
    this.views = new RemoteViewsRenderer(this.transcript, this.heartbeatCtrl);
    this.syncCtrl = new ThreadSyncController(this.api, this.state, this.transcript, this.scroller, {
      render:           () => this.render(),
      selectTab:        (id, focus) => this.selectTab(id, focus),
      refreshHeartbeat: id => this.heartbeatCtrl.refresh(id, true),
    });
    this.lastHeaderHtml = '';
    this.lastBodyHtml = '';
    this.lastDecisionsHtml = '';
    this.lastActivityHtml = '';
    this.lastReplyChipHtml = '';
    this.lastSheetHtml = '';
    this.sendingMessage = false;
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
    this.scroller.bindVisualViewport();
    this.syncCtrl.start();
    this.heartbeatCtrl.startTicker();
    this.api.onConnectionState((connected) => { this.state.wsConnected = connected; this.render(); });
    this.api.onEvent(event => this.syncCtrl.handleServerEvent(event));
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
    this.state.decisionsExpanded = false;
    this.state.expandedMessageId = null;
    this.state.replyToExcerpt = '';
    this.state.error = null;
    this.scroller.pinToBottom();
    this.render();
    if (focusOnDesktop) this.api.focusTab(tab.tabId).catch(() => undefined);
    void this.heartbeatCtrl.refresh(this.state.selectedThreadId, true);
    await this.syncCtrl.loadMessages(this.state.selectedThreadId, false);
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

  bindEvents() {
    this.root.addEventListener('click', (e) => {
      const target = e.target.closest('[data-action]');
      if (target) {
        if (target.dataset.action === 'copy-code') {
          e.preventDefault();
          e.stopPropagation();
        }
        void this.handleAction(target.dataset.action, target.dataset, target);
        return;
      }
      const msgEl = e.target.closest('[data-msg-toggle]');
      if (!msgEl) return;
      if (e.target.closest('a, button, summary, details, input, textarea, select')) return;
      const selected = typeof window.getSelection === 'function' ? window.getSelection()?.toString?.().trim() : '';
      if (selected) return;
      const id = msgEl.dataset.msgToggle || '';
      if (!id) return;
      this.state.expandedMessageId = this.state.expandedMessageId === id ? null : id;
      this.render();
    });
    this.root.addEventListener('input', (e) => {
      const input = e.target.closest('input[data-question-custom]');
      if (input) this.decisionCtrl.updateCustomInput(input.dataset.id, Number(input.dataset.qi), input.value);
      const hbField = e.target.closest('[data-hb-input]');
      if (hbField) this.heartbeatCtrl.handleInput(hbField.dataset.hbInput, hbField.value);
    });
    this.root.addEventListener('submit', (e) => {
      const form = e.target.closest('form[data-form]');
      if (!form) return;
      e.preventDefault();
      void this.handleSubmit(form.dataset.form, new FormData(form), form);
    });
  }

  async handleAction(action, data, el = null) {
    this.state.error = null;
    this.state.notice = null;
    if (action === 'copy-code') {
      await this.copyCodeBlock(el);
      return;
    }
    if (action === 'copy-msg') {
      await this.copyMessageText(data.msgId, el);
      return;
    }
    if (action === 'reply-msg') {
      this.startMessageReply(data.msgId, el);
      return;
    }
    if (action === 'clear-reply') {
      this.state.replyToExcerpt = '';
      this.render();
      return;
    }
    if (action && action.startsWith('hb-')) return this.heartbeatCtrl.handleAction(action, data);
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
    if (action === 'dismiss-all-decisions') return this.decisionCtrl.dismissAllForThread(this.state.selectedThreadId);
    if (action === 'toggle-decisions') { this.state.decisionsExpanded = !this.state.decisionsExpanded; this.render(); return; }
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

  resolveMessageContent(msgId, btn) {
    const msgs = this.state.messagesByThread.get(this.state.selectedThreadId) || [];
    const found = msgId ? msgs.find(m => m && String(m.id || '') === String(msgId)) : null;
    const msgEl = btn?.closest('.msg-meta-tray')?.previousElementSibling;
    return found ? this.transcript.cleanContent(found.content) : (msgEl?.textContent?.trim() ?? '');
  }

  startMessageReply(msgId, btn) {
    const raw = this.resolveMessageContent(msgId, btn);
    if (!raw) return;
    const parsed = this.transcript.parseReply(raw);
    this.state.replyToExcerpt = this.transcript.replyExcerpt(parsed?.body || raw);
    this.state.expandedMessageId = null;
    this.render();
    const input = document.getElementById('composer-input');
    input?.focus({ preventScroll: true });
  }

  async copyMessageText(msgId, btn) {
    await this.copyTextWithFeedback(this.resolveMessageContent(msgId, btn), btn);
  }

  async copyCodeBlock(btn) {
    const codeEl = btn?.closest('.md-pre-wrap')?.querySelector('pre code');
    await this.copyTextWithFeedback(codeEl?.textContent ?? '', btn);
  }

  async copyTextWithFeedback(text, btn) {
    if (!text || !btn) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        copied = true;
      }
    } catch { /* fallback below */ }
    if (!copied) {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;opacity:0;pointer-events:none;top:0;left:0;';
      document.body.appendChild(ta);
      ta.select();
      try { copied = document.execCommand('copy'); } catch { copied = false; }
      ta.remove();
    }
    if (copied) {
      btn.textContent = 'Copied ✓';
      btn.classList.add('copied');
      setTimeout(() => {
        if (!btn.isConnected) return;
        btn.textContent = 'Copy';
        btn.classList.remove('copied');
      }, 1600);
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
      if (this.sendingMessage) return;
      const content = String(formData.get('content') || '').trim();
      if (!content) return;
      this.sendingMessage = true;
      const textarea = formEl.querySelector('textarea');
      const replyExcerpt = this.state.replyToExcerpt || '';
      const outgoing = replyExcerpt ? this.transcript.composeReply(replyExcerpt, content) : content;
      try {
        let threadId = this.state.selectedThreadId;
        if (!threadId) {
          const created = await this.api.createChatTab({ agentId: this.state.config?.defaultAgentId });
          threadId = created.threadId;
          this.state.selectedTabId = created.tabId || null;
          this.state.selectedThreadId = threadId;
        }
        const activeTab = (this.state.tabs || []).find(t => t.tabId === this.state.selectedTabId || t.backendThreadId === threadId || t.chatThreadId === threadId);
        const inject = Boolean(this.state.runningThreads.has(threadId) || activeTab?.running);
        this.scroller.pinToBottom();
        this.scroller.clearDraft();
        if (textarea) textarea.value = '';
        if (replyExcerpt) {
          this.state.replyToExcerpt = '';
          this.render();
        }
        await this.api.sendMessage(threadId, outgoing, this.state.config?.defaultAgentId, inject);
      } catch (error) {
        if (replyExcerpt && !this.state.replyToExcerpt) this.state.replyToExcerpt = replyExcerpt;
        if (textarea && !textarea.value) {
          textarea.value = content;
          textarea.focus({ preventScroll: true });
        }
        this.state.error = error.message;
        this.render();
      } finally {
        this.sendingMessage = false;
      }
    }
  }

  render() {
    this.scroller.captureBeforeRender();
    this.state.showJumpBottom = this.scroller.showJumpBottom;
    const isChat = this.state.authenticated && this.state.view !== 'settings';
    const headerSlot = isChat ? document.getElementById('chat-header-slot') : null;
    const bodySlot = isChat ? document.getElementById('chat-body-slot') : null;
    if (isChat && headerSlot && bodySlot && document.getElementById('composer-input')) {
      const p = this.views.buildChatParts(this.state);
      if (p.headerHtml !== this.lastHeaderHtml) {
        headerSlot.innerHTML = p.headerHtml;
        this.lastHeaderHtml = p.headerHtml;
      }
      const active = document.activeElement;
      const isFormField = Boolean(active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT'));
      const typingIn = slot => Boolean(isFormField && slot && slot.contains(active));
      const bodyChanged = (p.bodyHtml !== this.lastBodyHtml || this.state.streamDomDirty) && !typingIn(bodySlot);
      if (bodyChanged) {
        bodySlot.innerHTML = p.bodyHtml;
        this.lastBodyHtml = p.bodyHtml;
        this.state.streamDomDirty = false;
      }
      const decisionsSlot = document.getElementById('decisions-slot');
      if (decisionsSlot && p.decisionsDockHtml !== this.lastDecisionsHtml && !typingIn(decisionsSlot)) {
        decisionsSlot.innerHTML = p.decisionsDockHtml;
        this.lastDecisionsHtml = p.decisionsDockHtml;
      }
      const actEl = document.getElementById('activity-bar');
      const actDirty = actEl && (p.activityBarHtml !== this.lastActivityHtml || (actEl.style.display !== 'none') !== Boolean(p.activityBarHtml));
      if (actDirty) {
        actEl.innerHTML = p.activityBarHtml || '';
        actEl.style.display = p.activityBarHtml ? '' : 'none';
        this.lastActivityHtml = p.activityBarHtml;
      }
      const replySlot = document.getElementById('reply-chip-slot');
      if (replySlot && p.replyChipHtml !== this.lastReplyChipHtml) {
        replySlot.innerHTML = p.replyChipHtml;
        this.lastReplyChipHtml = p.replyChipHtml;
      }
      const hbSlot = document.getElementById('hb-slot');
      if (hbSlot) hbSlot.innerHTML = p.hbBtnHtml;
      const actionsSlot = document.getElementById('composer-actions-slot');
      if (actionsSlot) actionsSlot.innerHTML = p.composerActionsHtml;
      const input = document.getElementById('composer-input');
      if (input) input.placeholder = p.running ? 'Follow up…' : 'Message Sulla…';
      const sheetSlot = document.getElementById('hb-sheet-slot');
      if (sheetSlot && p.sheetHtml !== this.lastSheetHtml && !typingIn(sheetSlot)) {
        sheetSlot.innerHTML = p.sheetHtml;
        this.lastSheetHtml = p.sheetHtml;
      }
      if (bodyChanged) this.scroller.attachAfterRender(true);
      return;
    }
    this.lastHeaderHtml = '';
    this.lastBodyHtml = '';
    this.lastDecisionsHtml = '';
    this.lastActivityHtml = '';
    this.lastReplyChipHtml = '';
    this.lastSheetHtml = '';
    this.root.innerHTML = !this.state.authenticated
      ? this.views.renderConnectView(this.state)
      : this.state.view === 'settings'
        ? this.views.renderSettingsView(this.state)
        : this.views.renderChatWorkspace(this.state);
    this.scroller.attachAfterRender(false);
  }
}

const appRoot = document.getElementById('app');
if (appRoot) void new SullaRemotePwaApp(appRoot).start();
