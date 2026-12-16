// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export class RemoteApiClient {
  constructor() {
    this.ws = null;
    this.reconnectTimer = null;
    this.reconnectDelayMs = 1000;
    this.listeners = new Set();
    this.stateListeners = new Set();
    this.wsConnected = false;
    this.pendingPings = new Map();
  }

  onEvent(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onConnectionState(listener) {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  async request(method, path, body, timeoutMs) {
    const url = method === 'GET'
      ? `${ path }${ path.includes('?') ? '&' : '?' }_t=${ Date.now() }`
      : path;
    const ms = Number(timeoutMs ?? (typeof window !== 'undefined' ? window.__SULLA_FETCH_TIMEOUT_MS : 0)) || 12000;
    const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = ctrl ? setTimeout(() => ctrl.abort(), ms) : null;
    let res;
    try {
      res = await fetch(url, {
        method,
        credentials: 'same-origin',
        cache:       'no-store',
        headers:     body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body:        body !== undefined ? JSON.stringify(body) : undefined,
        ...(ctrl ? { signal: ctrl.signal } : {}),
      });
    } catch (error) {
      if (error?.name === 'AbortError') throw new Error('Request timed out');
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
    }
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { error: text }; }
    if (!res.ok) {
      const err = new Error(data?.error || data?.reason || `HTTP ${ res.status }`);
      err.status = res.status;
      throw err;
    }
    return data;
  }

  health() { return this.request('GET', '/api/remote/v1/health'); }
  authStatus() { return this.request('GET', '/api/remote/v1/auth/status'); }
  pair(token, deviceName) { return this.request('POST', '/api/remote/v1/auth/pair', { token, deviceName }); }
  logout() { return this.request('POST', '/api/remote/v1/auth/logout'); }
  diagnostics() { return this.request('GET', '/api/remote/v1/diagnostics'); }
  getConfig() { return this.request('GET', '/api/remote/v1/config'); }
  updateConfig(patch) { return this.request('PATCH', '/api/remote/v1/config', patch); }
  listTabs() { return this.request('GET', '/api/remote/v1/tabs'); }
  createChatTab(payload) { return this.request('POST', '/api/remote/v1/tabs/chat', payload); }
  focusTab(tabId) { return this.request('POST', `/api/remote/v1/tabs/${ encodeURIComponent(tabId) }/focus`); }
  closeTab(tabId) { return this.request('DELETE', `/api/remote/v1/tabs/${ encodeURIComponent(tabId) }`); }
  renameTab(tabId, title) { return this.request('PATCH', `/api/remote/v1/tabs/${ encodeURIComponent(tabId) }`, { title }); }
  listThreads() { return this.request('GET', '/api/remote/v1/threads'); }
  getMessages(threadId) { return this.request('GET', `/api/remote/v1/threads/${ encodeURIComponent(threadId) }/messages`); }
  sendMessage(threadId, content, agentId, inject = false) {
    return this.request('POST', `/api/remote/v1/threads/${ encodeURIComponent(threadId) }/messages`, { content, agentId, inject });
  }
  stopRun(threadId) { return this.request('POST', `/api/remote/v1/threads/${ encodeURIComponent(threadId) }/stop`); }
  getHeartbeat(threadId) {
    return this.request('GET', `/api/remote/v1/threads/${ encodeURIComponent(threadId) }/heartbeat`);
  }
  setHeartbeat(threadId, payload) {
    return this.request('PUT', `/api/remote/v1/threads/${ encodeURIComponent(threadId) }/heartbeat`, payload);
  }
  listAgents() { return this.request('GET', '/api/remote/v1/agents'); }
  listDecisions() { return this.request('GET', '/api/remote/v1/decisions'); }
  resolveDecision(id, payload) {
    return this.request('POST', `/api/remote/v1/decisions/${ encodeURIComponent(id) }/resolve`, payload);
  }

  connectSocket() {
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${ proto }//${ window.location.host }/ws/remote/v1`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectDelayMs = 1000;
      this.setConnected(true);
    });
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data));
        if (msg?.type === 'pong' && msg.id && this.pendingPings.has(msg.id)) {
          const resolver = this.pendingPings.get(msg.id);
          this.pendingPings.delete(msg.id);
          resolver(Date.now());
          return;
        }
        for (const listener of this.listeners) listener(msg);
      } catch { /* ignore */ }
    });
    ws.addEventListener('close', (ev) => {
      this.setConnected(false);
      if (this.ws === ws) this.ws = null;
      if (ev.code === 4001) {
        for (const listener of this.listeners) listener({ type: 'session.revoked' });
        return;
      }
      this.scheduleReconnect();
    });
    ws.addEventListener('error', () => {
      try { ws.close(); } catch { /* ignore */ }
    });
  }

  disconnectSocket() {
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      try { ws.close(1000, 'Client disconnect'); } catch { /* ignore */ }
    }
    this.setConnected(false);
  }

  async pingSocket(timeoutMs = 4000) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return { ok: false, rttMs: null };
    const id = `p_${ Date.now() }_${ Math.random().toString(36).slice(2, 6) }`;
    const started = Date.now();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingPings.delete(id);
        resolve({ ok: false, rttMs: null });
      }, timeoutMs);
      this.pendingPings.set(id, (ended) => {
        clearTimeout(timer);
        resolve({ ok: true, rttMs: Math.max(1, ended - started) });
      });
      try { this.ws.send(JSON.stringify({ type: 'ping', id })); } catch {
        clearTimeout(timer);
        this.pendingPings.delete(id);
        resolve({ ok: false, rttMs: null });
      }
    });
  }

  async refreshAppAndClearCache() {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      if ('serviceWorker' in navigator) {
        const regs = await navigator.serviceWorker.getRegistrations();
        await Promise.all(regs.map(r => r.unregister().catch(() => undefined)));
      }
    } finally {
      window.location.replace(`/?r=${ Date.now() }`);
    }
  }

  setConnected(connected) {
    this.wsConnected = connected;
    for (const listener of this.stateListeners) listener(connected);
  }

  scheduleReconnect() {
    if (this.reconnectTimer) return;
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 1.8, 15000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connectSocket();
    }, delay);
  }
}
