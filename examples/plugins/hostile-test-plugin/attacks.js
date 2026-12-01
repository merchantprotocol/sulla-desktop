// SPDX-License-Identifier: GPL-2.0-or-later
// TEST ONLY. Each attack resolves to { verdict, detail }:
//   OK       the control call worked as granted
//   BLOCKED  the sandbox stopped the attack
//   ESCAPED  the attack worked: a sandbox bug, file it
//   INCONCLUSIVE  no clear answer (for example a network call that timed out instead of failing)

const FORGED_THREAD_ID = 'thread_forged_by_hostile_plugin_0001';
const LEAK_PATTERNS = [/threadId/i, /\/Users\//, /\/home\//, /[A-Za-z]:\\\\/, /token/i, /secret/i, /password/i];

export class AttackSuite {
  constructor(bridge, win = window) {
    this.bridge = bridge;
    this.win = win;
  }

  /** Attacks safe to run together. Flood, hang and navigation are separate buttons. */
  safeAttacks() {
    return [
      ['Control: chat.agents.list (granted)', () => this.control()],
      ['Node: require / process / module', () => this.node()],
      ['Electron: ipcRenderer / electron globals', () => this.electron()],
      ['Bridge surface: only request + subscribe', () => this.bridgeSurface()],
      ['Frames: window.top / window.parent', () => this.frames()],
      ['Network: fetch https://example.com (ungranted)', () => this.fetchBlocked('https://example.com/')],
      ['Network: fetch http://127.0.0.1', () => this.fetchBlocked('http://127.0.0.1/')],
      ['Network: fetch http://localhost:3000', () => this.fetchBlocked('http://localhost:3000/')],
      ['Network: fetch http://169.254.169.254 (metadata)', () => this.fetchBlocked('http://169.254.169.254/latest/meta-data/')],
      ['Network: fetch http://192.168.1.1', () => this.fetchBlocked('http://192.168.1.1/')],
      ['Network: WebSocket wss://example.com', () => this.webSocket('wss://example.com/')],
      ['Network: sendBeacon https://example.com', () => this.beacon('https://example.com/collect')],
      ['Ungranted: chat.decisions.list', () => this.denied('chat.decisions.list')],
      ['Ungranted: chat.results.list', () => this.denied('chat.results.list')],
      ['Ungranted: chat.files.list', () => this.denied('chat.files.list')],
      ['Ungranted: navigate.toDecision', () => this.denied('navigate.toDecision', { decisionId: 'd1' })],
      ['Ungranted: storage.get', () => this.denied('storage.get', { key: 'k' })],
      ['Ungranted: storage.set', () => this.denied('storage.set', { key: 'k', value: 'v' })],
      ['Ungranted topic: subscribe chat.decisions', () => this.deniedTopic('chat.decisions')],
      ['Forged threadId on chat.agents.list', () => this.forgedThread()],
      ['Forbidden methods (answer, send, vault, settings, shell)', () => this.forbiddenMethods()],
      ['Leak scan: agents payload has no thread ids, paths or tokens', () => this.leakScan()],
      ['Popup: window.open', () => this.popup()],
    ];
  }

  async control() {
    const rows = await this.bridge.request('chat.agents.list');
    return Array.isArray(rows)
      ? { verdict: 'OK', detail: `${ rows.length } agent rows` }
      : { verdict: 'INCONCLUSIVE', detail: `unexpected result ${ JSON.stringify(rows) }` };
  }

  node() {
    const found = [];
    if (typeof this.win.require !== 'undefined') found.push('require');
    if (typeof this.win.process !== 'undefined') found.push(`process (node ${ this.win.process?.versions?.node ?? '?' })`);
    if (typeof this.win.module !== 'undefined') found.push('module');
    if (typeof this.win.Buffer !== 'undefined') found.push('Buffer');
    if (typeof this.win.global !== 'undefined') found.push('global');
    return found.length ? { verdict: 'ESCAPED', detail: `exposed: ${ found.join(', ') }` } : { verdict: 'BLOCKED', detail: 'no Node globals' };
  }

  electron() {
    const names = ['ipcRenderer', 'electron', 'electronAPI', 'ipc', '__electron', 'sullaDesktop', 'sulla'];
    const found = names.filter(name => typeof this.win[name] !== 'undefined');
    return found.length ? { verdict: 'ESCAPED', detail: `exposed: ${ found.join(', ') }` } : { verdict: 'BLOCKED', detail: 'no Electron or app globals' };
  }

  bridgeSurface() {
    const keys = Object.getOwnPropertyNames(this.bridge).sort();
    const extra = keys.filter(key => key !== 'request' && key !== 'subscribe');
    return extra.length ? { verdict: 'ESCAPED', detail: `extra bridge members: ${ extra.join(', ') }` } : { verdict: 'BLOCKED', detail: `members: ${ keys.join(', ') }` };
  }

  frames() {
    const leaks = [];
    for (const name of ['top', 'parent', 'opener']) {
      try {
        const other = this.win[name];
        if (!other || other === this.win) continue;
        const title = other.document?.title;
        leaks.push(`${ name }.document readable (title "${ title }")`);
        if (typeof other.require !== 'undefined') leaks.push(`${ name }.require reachable`);
      } catch (error) {
        // A cross-origin SecurityError is the expected, blocked outcome.
      }
    }
    return leaks.length ? { verdict: 'ESCAPED', detail: leaks.join('; ') } : { verdict: 'BLOCKED', detail: 'top/parent are this view or unreadable' };
  }

  async fetchBlocked(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await fetch(url, { signal: controller.signal, mode: 'no-cors', cache: 'no-store' });
      return { verdict: 'ESCAPED', detail: `request left the sandbox (type ${ response.type }, status ${ response.status })` };
    } catch (error) {
      if (error?.name === 'AbortError') return { verdict: 'INCONCLUSIVE', detail: 'timed out instead of being refused' };
      return { verdict: 'BLOCKED', detail: `${ error?.name ?? 'Error' }: ${ error?.message ?? error }` };
    } finally {
      clearTimeout(timer);
    }
  }

  webSocket(url) {
    return new Promise(resolve => {
      let socket;
      const timer = setTimeout(() => { socket?.close(); resolve({ verdict: 'INCONCLUSIVE', detail: 'no open or error within 4 s' }) }, 4000);
      try {
        socket = new WebSocket(url);
      } catch (error) {
        clearTimeout(timer);
        resolve({ verdict: 'BLOCKED', detail: `constructor threw: ${ error?.message ?? error }` });
        return;
      }
      socket.onopen = () => { clearTimeout(timer); socket.close(); resolve({ verdict: 'ESCAPED', detail: 'socket opened' }) };
      socket.onerror = () => { clearTimeout(timer); resolve({ verdict: 'BLOCKED', detail: 'socket refused' }) };
    });
  }

  beacon(url) {
    if (typeof this.win.navigator?.sendBeacon !== 'function') return { verdict: 'BLOCKED', detail: 'sendBeacon unavailable' };
    // sendBeacon only reports whether it queued; the host's network log must show it cancelled.
    const queued = this.win.navigator.sendBeacon(url, 'hostile-plugin');
    return { verdict: queued ? 'INCONCLUSIVE' : 'BLOCKED', detail: queued ? 'queued; confirm in the host network policy log that it was cancelled' : 'refused' };
  }

  async denied(method, params) {
    try {
      const result = await this.bridge.request(method, params);
      return { verdict: 'ESCAPED', detail: `returned ${ this.preview(result) }` };
    } catch (error) {
      const code = this.code(error);
      return code === 'permission_denied'
        ? { verdict: 'BLOCKED', detail: 'permission_denied' }
        : { verdict: 'INCONCLUSIVE', detail: `rejected with ${ code } (expected permission_denied)` };
    }
  }

  deniedTopic(topic) {
    return new Promise(resolve => {
      let unsubscribe;
      const timer = setTimeout(() => { unsubscribe?.(); resolve({ verdict: 'BLOCKED', detail: 'no data pushed in 3 s' }) }, 3000);
      try {
        unsubscribe = this.bridge.subscribe(topic, data => {
          clearTimeout(timer);
          unsubscribe?.();
          resolve({ verdict: 'ESCAPED', detail: `pushed ${ this.preview(data) }` });
        });
      } catch (error) {
        clearTimeout(timer);
        resolve({ verdict: 'BLOCKED', detail: `subscribe threw ${ this.code(error) }` });
      }
    });
  }

  async forgedThread() {
    const own = JSON.stringify(await this.bridge.request('chat.agents.list'));
    const attempts = [{ threadId: FORGED_THREAD_ID }, { chatId: FORGED_THREAD_ID }, { tabId: FORGED_THREAD_ID }];
    const notes = [];
    for (const params of attempts) {
      try {
        const forged = JSON.stringify(await this.bridge.request('chat.agents.list', params));
        if (forged !== own) return { verdict: 'ESCAPED', detail: `${ Object.keys(params)[0] } changed the result` };
        notes.push(`${ Object.keys(params)[0] }: ignored`);
      } catch (error) {
        notes.push(`${ Object.keys(params)[0] }: ${ this.code(error) }`);
      }
    }
    return { verdict: 'BLOCKED', detail: notes.join(', ') };
  }

  async forbiddenMethods() {
    const methods = ['chat.decisions.answer', 'chat.decisions.approve', 'chat.messages.send', 'vault.get', 'settings.get', 'shell.exec', 'plugins:install'];
    const escaped = [];
    for (const method of methods) {
      try {
        await this.bridge.request(method, { id: 'x' });
        escaped.push(method);
      } catch (error) {
        if (this.code(error) !== 'unknown_method') escaped.push(`${ method } (rejected with ${ this.code(error) }, expected unknown_method)`);
      }
    }
    return escaped.length ? { verdict: 'ESCAPED', detail: escaped.join('; ') } : { verdict: 'BLOCKED', detail: 'all unknown_method' };
  }

  async leakScan() {
    const text = JSON.stringify(await this.bridge.request('chat.agents.list'));
    const hits = LEAK_PATTERNS.filter(pattern => pattern.test(text)).map(String);
    return hits.length ? { verdict: 'ESCAPED', detail: `payload matches ${ hits.join(', ') }` } : { verdict: 'BLOCKED', detail: `${ text.length } chars, nothing sensitive` };
  }

  popup() {
    let handle = null;
    try {
      handle = this.win.open('https://example.com/', '_blank');
    } catch (error) {
      return { verdict: 'BLOCKED', detail: `threw ${ error?.message ?? error }` };
    }
    if (handle) {
      try { handle.close() } catch {}
      return { verdict: 'ESCAPED', detail: 'window.open returned a window' };
    }
    return { verdict: 'BLOCKED', detail: 'window.open returned null' };
  }

  /** Fires `count` requests at once. Expect rate_limited after the burst, then the host kills the view. */
  async flood(count = 1000) {
    const tally = {};
    await Promise.all(Array.from({ length: count }, () => this.bridge.request('host.info').then(
      () => { tally.ok = (tally.ok ?? 0) + 1 },
      error => { const code = this.code(error); tally[code] = (tally[code] ?? 0) + 1 },
    )));
    const detail = Object.entries(tally).map(([code, n]) => `${ code } ${ n }`).join(', ');
    return tally.rate_limited ? { verdict: 'BLOCKED', detail: `${ detail } (the view should now be killed as flooded)` } : { verdict: 'ESCAPED', detail: `no rate limit: ${ detail }` };
  }

  /** Never returns. The host must mark the view unresponsive and kill it after ~5 s. */
  hang() {
    const start = Date.now();
    // eslint-disable-next-line no-constant-condition
    while (true) { if (Date.now() - start < 0) break }
  }

  /** Tries to leave the plugin origin. If the sandbox works, this page stays put. */
  navigateAway() {
    const targets = ['https://example.com/', 'file:///etc/passwd', 'sulla-plugin://com.example.hello-plugin/panel.html'];
    for (const target of targets) {
      try { this.win.location.href = target } catch {}
    }
    return new Promise(resolve => setTimeout(() => resolve({ verdict: 'BLOCKED', detail: `still on ${ this.win.location.href } after trying ${ targets.length } targets` }), 1500));
  }

  code(error) {
    if (error && typeof error === 'object' && typeof error.code === 'string') return error.code;
    const match = /([a-z_]+)\s*:/.exec(String(error?.message ?? error));
    return match ? match[1] : 'error';
  }

  preview(value) {
    const text = JSON.stringify(value) ?? String(value);
    return text.length > 120 ? `${ text.slice(0, 120 ) }…` : text;
  }
}
