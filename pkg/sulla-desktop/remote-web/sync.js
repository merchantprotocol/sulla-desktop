// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
    this.loadSeq = 0;
    this.liveEventVersion = 0;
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

  buildMessageIndex(messages) {
    const seenIds = new Set();
    const seenByFp = new Map();
    for (const m of messages || []) {
      if (!m) continue;
      if (typeof m.id === 'string' && m.id) seenIds.add(m.id);
      const text = this.transcript.cleanContent(m.content);
      if (!text) continue;
      const fp = `${ m.role }|${ text }`;
      let list = seenByFp.get(fp);
      if (!list) { list = []; seenByFp.set(fp, list); }
      list.push(Number(m.createdAt || 0));
    }
    return { seenIds, seenByFp };
  }

  isDuplicateInIndex(seenIds, seenByFp, m, { enforceWindow = true } = {}) {
    if (!m) return true;
    if (typeof m.id === 'string' && m.id && seenIds.has(m.id)) return true;
    const text = this.transcript.cleanContent(m.content);
    if (!text) return true;
    const fp = `${ m.role }|${ text }`;
    const prevTimes = seenByFp.get(fp);
    if (!prevTimes || !prevTimes.length) return false;
    if (!enforceWindow) return true;
    const ts = Number(m.createdAt || 0);
    const windowMs = m.role === 'user' || (typeof m.id === 'string' && m.id.startsWith('rmsg_'))
      ? 10_000
      : 15 * 60_000;
    return prevTimes.some(t => !ts || !t || Math.abs(ts - t) < windowMs);
  }

  recordInIndex(seenIds, seenByFp, m) {
    if (typeof m.id === 'string' && m.id) seenIds.add(m.id);
    const text = this.transcript.cleanContent(m.content);
    if (!text) return;
    const fp = `${ m.role }|${ text }`;
    let list = seenByFp.get(fp);
    if (!list) { list = []; seenByFp.set(fp, list); }
    list.push(Number(m.createdAt || 0));
  }

  sanitizeServerMessages(rawMsgs) {
    const out = [];
    const seenIds = new Set();
    const seenByFp = new Map();
    for (const m of rawMsgs || []) {
      if (!m) continue;
      const isLiveTailId = typeof m.id === 'string' && /^(rmsg_|rasst_|rlive_)/.test(m.id);
      if (typeof m.id === 'string' && m.id && seenIds.has(m.id)) continue;
      if (isLiveTailId && this.isDuplicateInIndex(seenIds, seenByFp, m)) continue;
      this.recordInIndex(seenIds, seenByFp, m);
      out.push(m);
    }
    return out;
  }

  mergeRecentLiveMessages(prevMsgs, nextMsgs) {
    const now = Date.now();
    const recentLive = (prevMsgs || []).filter(m =>
      m && typeof m.id === 'string' && /^(rmsg_|rasst_|rlive_)/.test(m.id) &&
      (now - Number(m.createdAt || 0)) < 600_000,
    );
    if (!recentLive.length) return nextMsgs;
    const merged = [...nextMsgs];
    const { seenIds, seenByFp } = this.buildMessageIndex(nextMsgs);
    for (const item of recentLive) {
      if (this.isDuplicateInIndex(seenIds, seenByFp, item)) continue;
      this.recordInIndex(seenIds, seenByFp, item);
      merged.push(item);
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
    const seq = ++this.loadSeq;
    const eventVerStart = this.liveEventVersion;
    const threadAtStart = this.state.selectedThreadId || threadId;
    this.syncing = true;
    try {
      const res = await this.api.getMessages(threadId);
      if (seq !== this.loadSeq) return;
      if (silent && (this.state.selectedThreadId || threadId) !== threadAtStart && !this.matchesActiveThread(threadId)) {
        return;
      }
      const canonical = res.threadId || threadId;
      const prevMsgs = this.state.messagesByThread.get(canonical) || this.state.messagesByThread.get(this.state.selectedThreadId) || [];
      const prevStream = this.state.streamingByThread.get(canonical) || '';
      const prevStatus = this.state.statusReportByThread?.get(canonical) || '';
      const prevRunning = this.state.runningThreads.has(canonical);
      const prevFp = this.transcript.messagesFingerprint(prevMsgs, prevRunning, prevStream);
      const rawNextMsgs = this.sanitizeServerMessages(res.messages || []);
      const liveMoved = silent && this.liveEventVersion !== eventVerStart;
      const nextMsgs = (silent || liveMoved) ? this.mergeRecentLiveMessages(prevMsgs, rawNextMsgs) : rawNextMsgs;
      const streamTrim = this.transcript.cleanContent(prevStream);
      const streamAlreadyCommitted = Boolean(streamTrim) && nextMsgs.slice(-5).some(
        m => m && m.role === 'assistant' && this.transcript.cleanContent(m.content) === streamTrim,
      );
      const keepLocalStream = (silent || liveMoved) && !res.streaming && !streamAlreadyCommitted
        && (this.isActivelyStreaming(canonical) || (liveMoved && Boolean(prevStream)));
      const nextStream = res.streaming || (keepLocalStream ? prevStream : '');
      const nextStatus = typeof res.statusReport === 'string' ? res.statusReport : prevStatus;
      const nextRunning = Boolean(res.running || keepLocalStream || (liveMoved && prevRunning));
      const nextFp = this.transcript.messagesFingerprint(nextMsgs, nextRunning, nextStream);
      this.state.selectedThreadId = canonical;
      this.state.messagesByThread.set(canonical, nextMsgs);
      if (nextStatus) this.state.statusReportByThread?.set(canonical, nextStatus);
      else this.state.statusReportByThread?.delete(canonical);
      const decisionsChanged = this.pruneSupersededQuestions(canonical, nextMsgs);
      const lastAsst = [...nextMsgs].reverse().find(m => m && m.role === 'assistant');
      this.state.lastSyncSummary = `${ canonical } · ${ rawNextMsgs.length } raw · last reply: ${ lastAsst ? String(lastAsst.content || '').slice(0, 48).replace(/\s+/g, ' ') : 'none' }`;
      if (nextRunning) this.state.runningThreads.add(canonical); else this.state.runningThreads.delete(canonical);
      if (nextStream) this.state.streamingByThread.set(canonical, nextStream); else this.state.streamingByThread.delete(canonical);
      if (!silent) {
        this.scroller.pinToBottom();
        this.onRender();
        this.scroller.scrollToBottom(false);
      } else if (nextFp !== prevFp || nextStatus !== prevStatus || decisionsChanged) {
        this.onRender();
      }
      if (liveMoved) {
        setTimeout(() => {
          if (this.matchesActiveThread(canonical) && !this.isActivelyStreaming(canonical)) {
            void this.loadMessages(canonical, true);
          }
        }, 1500);
      }
    } catch (error) {
      if (seq === this.loadSeq && !silent) { this.state.error = error.message; this.onRender(); }
    } finally {
      if (seq === this.loadSeq) this.syncing = false;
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
      const incomingDecisions = Array.isArray(event.decisions)
        ? this.filterDecisionsList(event.decisions, nextTabs)
        : null;
      const tabsChanged = JSON.stringify(nextTabs) !== JSON.stringify(this.state.tabs);
      const decisionsChanged = Array.isArray(incomingDecisions) && JSON.stringify(incomingDecisions) !== JSON.stringify(this.state.decisions);
      this.state.tabs = nextTabs;
      if (Array.isArray(incomingDecisions)) this.state.decisions = incomingDecisions;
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
      if (isMatch) this.liveEventVersion++;
      this.state.runningThreads.add(key);
      if (event.type === 'chat.stream') {
        this.state.streamingByThread.set(key, event.delta || '');
        this.lastStreamAt.set(key, Date.now());
      } else {
        this.state.activityByThread.set(key, event.message || '');
      }
      if (isMatch) {
        this.state.streamDomDirty = true;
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
      if (isMatch) this.liveEventVersion++;
      const list = this.state.messagesByThread.get(key) || [];
      const content = String(event.message?.content || '').trim();
      const dup = list.slice(-10).some(m => m.id === event.message.id || (m.role === event.message.role && String(m.content || '').trim() === content));
      if (content && !dup) {
        this.state.messagesByThread.set(key, [...list, event.message]);
      }
      if (event.message.role === 'assistant') {
        this.state.streamingByThread.delete(key);
        this.lastStreamAt.delete(key);
      }
      if (isMatch) this.onRender();
      return;
    }
    if (event.type === 'chat.done' || event.type === 'chat.stopped' || event.type === 'chat.error') {
      const isMatch = this.matchesActiveThread(event.threadId);
      const key = isMatch ? (this.state.selectedThreadId || event.threadId) : event.threadId;
      if (isMatch) this.liveEventVersion++;
      const failed = event.type === 'chat.error';
      const pendingStream = failed ? '' : String(this.state.streamingByThread.get(key) || event.content || '').trim();
      if (failed) {
        const errorId = event.runId ? `rlive_error_${ event.runId }` : `rlive_error_${ Date.now() }`;
        const list = this.state.messagesByThread.get(key) || [];
        if (!list.some(message => message.id === errorId)) {
          this.state.messagesByThread.set(key, [
            ...list,
            { id: errorId, role: 'system', kind: 'error', content: event.message || 'The run failed.', createdAt: Date.now() },
          ]);
        }
      }
      if (pendingStream) {
        const list = this.state.messagesByThread.get(key) || [];
        const alreadyPresent = list.slice(-10).some(m => m.role === 'assistant' && String(m.content || '').trim() === pendingStream);
        if (!alreadyPresent) {
          this.state.messagesByThread.set(key, [
            ...list,
            { id: `rlive_${ Date.now() }`, role: 'assistant', kind: 'sulla', content: pendingStream, createdAt: Date.now() },
          ]);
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
    if (event.type === 'chat.status') {
      const isMatch = this.matchesActiveThread(event.threadId);
      const key = isMatch ? (this.state.selectedThreadId || event.threadId) : event.threadId;
      if (event.statusReport) this.state.statusReportByThread?.set(key, event.statusReport);
      else this.state.statusReportByThread?.delete(key);
      if (isMatch) this.onRender();
      return;
    }
    if (event.type === 'decision.pending' && event.decision && !this.state.decisions.some(d => d.id === event.decision.id)) {
      const allowed = this.filterDecisionsList([event.decision]);
      if (allowed.length) {
        this.state.decisions.push(allowed[0]);
        this.onRender();
      }
      return;
    }
    if (event.type === 'decision.resolved') {
      this.state.decisions = this.state.decisions.filter(d => d.id !== event.id);
      this.onRender();
      return;
    }
    if (event.type === 'decision.deferred') {
      return;
    }
  }

  latestUserTimestampForIds(ids, tabs = this.state.tabs) {
    const allIds = new Set(ids.filter(Boolean));
    for (const tab of tabs || []) {
      const tabIds = [tab.backendThreadId, tab.chatThreadId, tab.tabId].filter(Boolean);
      if (tabIds.some(id => allIds.has(id))) {
        for (const id of tabIds) allIds.add(id);
      }
    }
    let best = 0;
    for (const id of allIds) {
      const msgs = this.state.messagesByThread.get(id);
      if (!Array.isArray(msgs)) continue;
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === 'user') {
          best = Math.max(best, Number(msgs[i].createdAt || 0));
          break;
        }
      }
    }
    return best;
  }

  filterDecisionsList(decisions, tabs = this.state.tabs) {
    const dismissed = this.state.dismissedDecisionIds;
    return (decisions || []).filter((d) => {
      if (!d) return false;
      if (dismissed && dismissed.has(d.id)) return false;
      if (d.kind !== 'question') return true;
      const createdMs = Number(d.createdAtMs ?? d.createdAt ?? 0);
      if (!createdMs) return true;
      const latestUserMs = this.latestUserTimestampForIds([d.conversationId, d.displayConversationId], tabs);
      return !(latestUserMs > 0 && createdMs < latestUserMs);
    });
  }

  pruneSupersededQuestions(threadId, messages) {
    if (!threadId || !Array.isArray(messages) || !messages.length) return false;
    let latestUserMs = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i]?.role === 'user') {
        latestUserMs = Number(messages[i].createdAt || 0);
        break;
      }
    }
    if (!latestUserMs) return false;
    const activeTab = (this.state.tabs || []).find(t =>
      t.backendThreadId === threadId || t.chatThreadId === threadId || t.tabId === threadId,
    );
    const matchingIds = new Set([
      threadId,
      activeTab?.backendThreadId,
      activeTab?.chatThreadId,
      activeTab?.tabId,
    ].filter(Boolean));
    const before = this.state.decisions.length;
    this.state.decisions = this.state.decisions.filter((d) => {
      if (d.kind !== 'question') return true;
      const sameThread = matchingIds.has(d.conversationId) || (d.displayConversationId && matchingIds.has(d.displayConversationId));
      if (!sameThread) return true;
      const createdMs = Number(d.createdAtMs ?? d.createdAt ?? 0);
      return !(createdMs > 0 && createdMs < latestUserMs);
    });
    return this.state.decisions.length !== before;
  }
}
