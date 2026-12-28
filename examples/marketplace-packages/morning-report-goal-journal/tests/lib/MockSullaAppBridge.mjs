// SPDX-License-Identifier: GPL-2.0-or-later
// In-page stand-in for `window.sullaApp` (see pkg/sulla-desktop/main/filesApp/FilesAppClientShim.ts).
// Backed by a real folder inside a temp Files root and enforcing the same contract as
// FilesAppFilesService: manifest read/write extension allowlists, maxFileBytes, path
// confinement, NOT_FOUND on missing reads, VERSION_CONFLICT on stale/absent versions.
import fs from 'node:fs';
import path from 'node:path';

export class MockSullaAppBridge {
  constructor({ appDir, manifest, coach = null, page = 'index.html', readOnly = false }) {
    this.appDir = appDir;
    this.readOnly = readOnly;
    this.manifest = manifest;
    this.coach = coach;
    this.page = page;
    this.versions = new Map();
    this.versionSeq = 0;
    this.writes = [];
    this.reads = [];
    this.chatSends = [];
    this.navigations = [];
    this.protocolErrors = [];
    this.chatListeners = new Set();
    this.watchListeners = new Set();
  }

  makeError(win, code, message, extra = {}) {
    const err = new win.Error(message);

    err.code = code;
    Object.assign(err, extra);

    return err;
  }

  resolve(rel, mode) {
    const clean = String(rel || '').replace(/^\.\//, '');
    const abs = path.resolve(this.appDir, clean);

    if (!clean || clean.includes('..') || !abs.startsWith(path.resolve(this.appDir) + path.sep)) return { ok: false, code: 'PATH_DENIED' };
    const ext = path.extname(clean).toLowerCase();
    const allowed = mode === 'write' ? this.manifest.files.write : this.manifest.files.read;

    if (!this.manifest.files.enabled || !allowed.includes(ext)) return { ok: false, code: 'PATH_DENIED' };

    return { ok: true, abs, rel: clean };
  }

  currentVersion(rel) {
    if (!this.versions.has(rel)) this.versions.set(rel, `v${ ++this.versionSeq }`);

    return this.versions.get(rel);
  }

  /** Builds the frozen API object injected into the page window. */
  install(win) {
    const bridge = this;
    const later = value => new win.Promise(resolve => win.setTimeout(() => resolve(value), 0));
    const fail = (code, msg, extra) => new win.Promise((_, reject) => win.setTimeout(() => reject(bridge.makeError(win, code, msg, extra)), 0));

    const filesApi = {
      read(p) {
        const r = bridge.resolve(p, 'read');

        bridge.reads.push(String(p));
        if (!r.ok) { bridge.protocolErrors.push(`read denied: ${ p }`); return fail(r.code, `Path denied: ${ p }`); }
        if (!fs.existsSync(r.abs)) return fail('NOT_FOUND', `File not found: ${ r.rel }`);
        const content = fs.readFileSync(r.abs, 'utf8');

        return later({ path: r.rel, content, versionId: bridge.currentVersion(r.rel), size: Buffer.byteLength(content), mime: 'application/json', updatedAt: new Date().toISOString() });
      },
      write(p, content, options) {
        const r = bridge.resolve(p, 'write');

        if (!r.ok) { bridge.protocolErrors.push(`write denied: ${ p }`); return fail(r.code, `Path denied: ${ p }`); }
        if (typeof content !== 'string') { bridge.protocolErrors.push(`non-string write: ${ p }`); return fail('INVALID_REQUEST', 'content must be a string'); }
        if (Buffer.byteLength(content) > bridge.manifest.files.maxFileBytes) return fail('TOO_LARGE', 'too large');
        const expected = options && typeof options === 'object' && typeof options.expectedVersionId === 'string' ? options.expectedVersionId : null;
        const exists = fs.existsSync(r.abs);

        if (expected === null && exists) return fail('VERSION_CONFLICT', 'File already exists.', { currentVersionId: bridge.currentVersion(r.rel) });
        if (expected !== null && (!exists || expected !== bridge.currentVersion(r.rel))) {
          return fail('VERSION_CONFLICT', 'File changed elsewhere; reload before saving.', { currentVersionId: exists ? bridge.currentVersion(r.rel) : null });
        }
        fs.writeFileSync(r.abs, content);
        const versionId = `v${ ++bridge.versionSeq }`;

        bridge.versions.set(r.rel, versionId);
        bridge.writes.push({ path: r.rel, content });

        return later({ path: r.rel, versionId, size: Buffer.byteLength(content), updatedAt: new Date().toISOString() });
      },
      list() {
        const entries = fs.readdirSync(bridge.appDir).filter(n => bridge.resolve(n, 'read').ok)
          .map(n => ({ path: n, name: n, size: fs.statSync(path.join(bridge.appDir, n)).size, mime: 'application/json', versionId: bridge.currentVersion(n), updatedAt: null }));

        return later({ files: entries });
      },
      watch(listener) {
        if (typeof listener !== 'function') throw new win.TypeError('files.watch listener must be a function');
        bridge.watchListeners.add(listener);

        return () => bridge.watchListeners.delete(listener);
      },
    };

    // Read-only bridge (pre-grant preview): no write function, like a page without the files grant.
    if (bridge.readOnly) delete filesApi.write;
    const files = Object.freeze(filesApi);

    const chat = Object.freeze({
      send(threadKey, text, context) {
        if (!bridge.manifest.chat.enabled) return fail('FORBIDDEN', 'chat disabled');
        if (!bridge.manifest.chat.allowedThreadKeys.includes(threadKey)) {
          bridge.protocolErrors.push(`thread key not allowed by manifest: ${ threadKey }`);

          return fail('FORBIDDEN', `Thread key not allowed: ${ threadKey }`);
        }
        if (Buffer.byteLength(String(text)) > bridge.manifest.chat.maxMessageBytes) return fail('TOO_LARGE', 'message too large');
        const turnId = `turn_${ bridge.chatSends.length + 1 }`;
        const send = { threadKey, text: String(text), context: context === undefined ? undefined : JSON.parse(JSON.stringify(context)), turnId };

        bridge.chatSends.push(send);
        const reply = bridge.coach ? bridge.coach.replyFor(send) : 'OK.';

        win.setTimeout(() => bridge.emitTurn(win, threadKey, turnId, reply), 5);

        return later({ turnId, threadKey, threadId: `thread_${ threadKey }` });
      },
      stop() { return later({ stopped: true }); },
      history(threadKey) { return later({ threadKey, threadId: `thread_${ threadKey }`, messages: [] }); },
      onEvent(listener) {
        if (typeof listener !== 'function') throw new win.TypeError('chat.onEvent listener must be a function');
        bridge.chatListeners.add(listener);

        return () => bridge.chatListeners.delete(listener);
      },
    });

    const api = Object.freeze({
      info: () => later({ page: bridge.page, manifest: bridge.manifest }),
      navigate: (page) => {
        bridge.navigations.push(String(page));

        return later({ navigated: true });
      },
      files,
      chat,
      onRevoked: () => () => {},
    });

    Object.defineProperty(win, 'sullaApp', { value: api, writable: false, configurable: false, enumerable: true });
  }

  emitTurn(win, threadKey, turnId, reply) {
    const emit = (kind, content) => {
      for (const listener of [...this.chatListeners]) {
        try { listener({ sessionId: 'test-session', threadKey, kind, content, turnId, timestamp: Date.now() }); } catch (_) { /* shim swallows listener errors */ }
      }
    };
    const half = reply.slice(0, Math.floor(reply.length / 2));

    emit('status', 'Thinking…');
    win.setTimeout(() => emit('delta', half), 2);
    win.setTimeout(() => emit('delta', reply), 4);
    win.setTimeout(() => emit('message', reply), 6);
    win.setTimeout(() => emit('done', reply), 8);
  }
}
