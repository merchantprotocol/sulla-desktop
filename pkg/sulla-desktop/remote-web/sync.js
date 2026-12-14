// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Keeps the active chat thread in sync with Sulla Desktop across live
 * WebSocket events, mobile visibility/focus wakeups, reconnects, and periodic polls.
 */
export class ThreadSyncController {
  constructor(api, state, transcript, scroller, callbacks) {
    this.api = api;
    this.state = state;
    this.transcript = transcript;
    this.scroller = scroller;
    this.onRender = callbacks.render;
    this.onSelectTab = callbacks.selectTab;
    this.onRefreshHeartbeat = callbacks.refreshHeartbeat;
    this.syncing = false;
    this.lastStreamAt = new Map();
  }

  start() {
    const sync = () => {
      const tid = this.state.selectedThreadId;
      if (document.hidden || !this.state.authenticated || this.state.view !== 'chat' || !tid) return;
      if (this.isActivelyStreaming(tid)) return;
      void this.loadMessages(tid, true);
      if (!this.state.hbSheetOpen) void this.onRefreshHeartbeat?.(tid);
    };
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('focus', sync);
    setInterval(() => { if (!this.state.tabPickerOpen && !this.state.hbSheetOpen) sync(); }, 4000);
  }

  isActivelyStreaming(threadId) {
    if (!threadId) return false;
    const text = this.state.streamingByThread.get(threadId);
    const ts = this.lastStreamAt.get(threadId) || 0;
    return Boolean(text && (Date.now() - ts) < 15000);
  }

  mergeRecentLiveMessages(prevMsgs, nextMsgs) {
    const now = Date.now();
    const recentLive = (prevMsgs || []).filter(m =>
      m && typeof m.id === 'string' && /^(rmsg_|rasst_|rlive_)/.test(m.id) &&
      (now - Number(m.createdAt || 0)) < 90000,
    );
    if (!recentLive.length) return nextMsgs;
    const merged = [...nextMsgs];
    const recentFps = new Set(nextMsgs.slice(-20).map(m => `${ m.role }|${ String(m.content || '').trim() }`));
    for (const item of recentLive) {
      const fp = `${ item.role }|${ String(item.content || '').trim() }`;
      if (!fp.endsWith('|') && !recentFps.has(fp)) {
        recentFps.add(fp);
        merged.push(item);
      }
    }
    return merged;
  }

  matchesActiveThread(threadId) {
    if (!threadId) return false;
    if (threadId === this.state.selectedThreadId) return true;
    const tab = this.state.tabs.find(t => t.tabId === this.state.selectedTabId);
    return Boolean(tab && (tab.backendThreadId === threadId || tab.chatThreadId === threadId || tab.tabId === threadId));
  }

  async loadMessages(threadId, silent = false) {
    if (!threadId) return;
    if (silent && this.syncing) return;
    this.syncing = true;
    try {
      const res = await this.api.getMessages(threadId);
      const canonical = res.threadId || threadId;
      const prevMsgs = this.state.messagesByThread.get(canonical) || this.state.messagesByThread.get(this.state.selectedThreadId) || [];
      const prevStream = this.state.streamingByThread.get(canonical) || '';
      const prevFp = this.transcript.messagesFingerprint(prevMsgs, this.state.runningThreads.has(canonical), prevStream);
      const rawNextMsgs = res.messages || [];
      const nextMsgs = silent ? this.mergeRecentLiveMessages(prevMsgs, rawNextMsgs) : rawNextMsgs;
      const keepLocalStream = silent && !res.streaming && this.isActivelyStreaming(canonical);
      const nextStream = res.streaming || (keepLocalStream ? prevStream : '');
      const nextRunning = Boolean(res.running || keepLocalStream);
      const nextFp = this.transcript.messagesFingerprint(nextMsgs, nextRunning, nextStream);
      this.state.selectedThreadId = canonical;
      this.state.messagesByThread.set(canonical, nextMsgs);
      const lastAsst = [...nextMsgs].reverse().find(m => m && m.role === 'assistant');
      this.state.lastSyncSummary = `${ canonical } · ${ rawNextMsgs.length } raw · last reply: ${ lastAsst ? String(lastAsst.content || '').slice(0, 48).replace(/\s+/g, ' ') : 'none' }`;
      if (nextRunning) this.state.runningThreads.add(canonical); else this.state.runningThreads.delete(canonical);
      if (nextStream) this.state.streamingByThread.set(canonical, nextStream); else this.state.streamingByThread.delete(canonical);
      if (!silent) {
        this.scroller.pinToBottom();
        this.onRender();
        this.scroller.scrollToBottom(false);
      } else if (nextFp !== prevFp) {
        this.onRender();
      }
    } catch (error) {
      if (!silent) { this.state.error = error.message; this.onRender(); }
    } finally {
      this.syncing = false;
    }
  }

  handleServerEvent(event) {
    if (!event?.type) return;
    if (event.type === 'session.revoked') {
      this.state.authenticated = false;
      this.state.error = 'This device session was revoked on Sulla Desktop. Pair again to reconnect.';
      this.onRender();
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
        void this.onSelectTab(active.tabId, false);
        return;
      }
      if (event.type === 'hello' || tabsChanged || decisionsChanged) {
        if (!this.state.hbSheetOpen) this.onRender();
        if (this.state.selectedThreadId && !this.state.hbSheetOpen) void this.onRefreshHeartbeat?.(this.state.selectedThreadId);
      }
      if (event.type === 'hello' && this.state.selectedThreadId) void this.loadMessages(this.state.selectedThreadId, true);
      return;
    }
    if (event.type === 'chat.stream' || event.type === 'chat.activity') {
      const isMatch = this.matchesActiveThread(event.threadId);
      const key = isMatch ? (this.state.selectedThreadId || event.threadId) : event.threadId;
      this.state.runningThreads.add(key);
      if (event.type === 'chat.stream') {
        this.state.streamingByThread.set(key, event.delta || '');
        this.lastStreamAt.set(key, Date.now());
      } else {
        this.state.activityByThread.set(key, event.message || '');
      }
      if (isMatch) {
        const level = this.state.detailLevel;
        const streamHtml = level === 'brief' ? '' : this.transcript.renderMarkdown(this.state.streamingByThread.get(key) || '');
        const actText = this.transcript.resolveActivityBarText(level, this.state.activityByThread.get(key) || '', 'working', 'Working', true);
        this.scroller.patchLiveStream(streamHtml, actText, true);
      }
      return;
    }
    if (event.type === 'chat.message') {
      const isMatch = this.matchesActiveThread(event.threadId);
      const key = isMatch ? (this.state.selectedThreadId || event.threadId) : event.threadId;
      const list = this.state.messagesByThread.get(key) || [];
      const content = String(event.message?.content || '').trim();
      const dup = list.slice(-5).some(m => m.id === event.message.id || (m.role === event.message.role && String(m.content || '').trim() === content));
      if (content && !dup) {
        list.push(event.message);
        this.state.messagesByThread.set(key, list);
      }
      if (event.message.role === 'assistant') {
        this.state.streamingByThread.delete(key);
        this.lastStreamAt.delete(key);
      }
      if (isMatch) this.onRender();
      return;
    }
    if (event.type === 'chat.done' || event.type === 'chat.stopped') {
      const isMatch = this.matchesActiveThread(event.threadId);
      const key = isMatch ? (this.state.selectedThreadId || event.threadId) : event.threadId;
      const pendingStream = String(this.state.streamingByThread.get(key) || event.content || '').trim();
      if (pendingStream) {
        const list = this.state.messagesByThread.get(key) || [];
        const alreadyPresent = list.slice(-5).some(m => m.role === 'assistant' && String(m.content || '').trim() === pendingStream);
        if (!alreadyPresent) {
          list.push({ id: `rlive_${ Date.now() }`, role: 'assistant', kind: 'sulla', content: pendingStream, createdAt: Date.now() });
          this.state.messagesByThread.set(key, list);
        }
      }
      this.state.runningThreads.delete(key);
      this.state.streamingByThread.delete(key);
      this.state.activityByThread.delete(key);
      this.lastStreamAt.delete(key);
      if (isMatch) {
        this.onRender();
        setTimeout(() => { if (this.matchesActiveThread(key) && !this.isActivelyStreaming(key)) void this.loadMessages(key, true); }, 1500);
      }
      return;
    }
    if (event.type === 'decision.pending' && event.decision && !this.state.decisions.some(d => d.id === event.decision.id)) {
      this.state.decisions.push(event.decision);
      this.onRender();
      return;
    }
    if (event.type === 'decision.resolved') {
      this.state.decisions = this.state.decisions.filter(d => d.id !== event.id);
      this.onRender();
    }
  }
}
