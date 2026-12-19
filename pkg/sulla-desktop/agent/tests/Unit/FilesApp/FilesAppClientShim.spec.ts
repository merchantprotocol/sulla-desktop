// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  FilesAppClientShim,
  type FilesAppClientShimBootstrapInput,
} from '@pkg/main/filesApp/FilesAppClientShim';

interface FakePortMessageEvent {
  data: unknown;
}

class FakeMessagePort {
  onmessage: ((event: FakePortMessageEvent) => void) | null = null;
  readonly sent: unknown[] = [];
  started = false;
  closed = false;
  throwOnPost: Error | null = null;

  start(): void {
    this.started = true;
  }

  close(): void {
    this.closed = true;
  }

  postMessage(data: unknown): void {
    if (this.throwOnPost) {
      throw this.throwOnPost;
    }

    this.sent.push(data);
  }

  deliver(data: unknown): void {
    this.onmessage?.({ data });
  }
}

interface ShimSandbox {
  windowObj:         Record<string, any>;
  parentPosted:      { message: unknown; targetOrigin: string }[];
  parentRef:         { postMessage: (message: unknown, targetOrigin: string) => void };
  dispatchMessage:   (event: { source: unknown; data: unknown; ports?: unknown[] }) => void;
  hasMessageListener: () => boolean;
  sullaApp:          any;
}

function makeBootstrapInput(overrides: Partial<FilesAppClientShimBootstrapInput> = {}): FilesAppClientShimBootstrapInput {
  return {
    nonce:        'a'.repeat(64),
    sessionId:    'sess_goal_1',
    appName:      'Goal Journal',
    rootFolder:   'Projects/goal-journal',
    activePage:   'morning-report.html',
    allowedPages: ['morning-report.html', 'checkin.html'],
    filesEnabled: true,
    chatEnabled:  true,
    agentId:      'goal-coach',
    ...overrides,
  };
}

function runBootstrapScript(scriptTag: string): ShimSandbox {
  expect(scriptTag.startsWith('<script>')).toBe(true);
  expect(scriptTag.endsWith('</script>')).toBe(true);
  const body = scriptTag.slice('<script>'.length, -'</script>'.length);

  const listeners = new Set<(event: any) => void>();
  const parentPosted: { message: unknown; targetOrigin: string }[] = [];
  const parentRef = {
    postMessage(message: unknown, targetOrigin: string) {
      parentPosted.push({ message, targetOrigin });
    },
  };
  const windowObj: Record<string, any> = {
    parent: parentRef,
    addEventListener(type: string, fn: (event: any) => void) {
      if (type === 'message') {
        listeners.add(fn);
      }
    },
    removeEventListener(type: string, fn: (event: any) => void) {
      if (type === 'message') {
        listeners.delete(fn);
      }
    },
  };

  new Function('window', 'setTimeout', 'clearTimeout', body)(
    windowObj,
    globalThis.setTimeout,
    globalThis.clearTimeout,
  );

  return {
    windowObj,
    parentPosted,
    parentRef,
    dispatchMessage(event) {
      for (const listener of Array.from(listeners)) {
        listener(event);
      }
    },
    hasMessageListener() {
      return listeners.size > 0;
    },
    sullaApp: windowObj.sullaApp,
  };
}

describe('FilesAppClientShim', () => {
  const shim = new FilesAppClientShim();

  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: Approved Files Apps run under a strict per-token CSP so guest HTML cannot exfiltrate data over the network or be framed outside Sulla
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 CSP isolation)
  // Catches: relaxed connect-src/default-src/frame-ancestors directives or token injection allowing arbitrary CSP directives
  it('builds a strict per-token CSP header and rejects malformed or directive-injecting tokens', () => {
    const token = '550e8400-e29b-41d4-a716-446655440000';
    const csp = shim.buildCspHeader(token);
    const origin = `sulla-files-preview://${ token }`;
    const directives = csp.split('; ');

    expect(directives).toEqual([
      "default-src 'none'",
      `script-src 'unsafe-inline' ${ origin }`,
      `style-src 'unsafe-inline' ${ origin }`,
      `img-src ${ origin } data: blob:`,
      `font-src ${ origin } data:`,
      "connect-src 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "base-uri 'self'",
      'frame-ancestors app:',
    ]);

    for (const badToken of [
      '',
      'tok; connect-src *',
      'tok\r\nX-Injected: 1',
      'tok/../../other',
      'tok with spaces',
      'tok?x=1',
      'tok_underscore',
    ]) {
      expect(() => shim.buildCspHeader(badToken)).toThrow(/Invalid preview token/i);
    }
  });

  // Story: Malicious manifest fields cannot break out of the injected bootstrap script tag to execute XSS in the preview frame
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 & Break-it XSS check)
  // Catches: unescaped </script>, HTML characters, or JS line separators in manifest metadata breaking script framing or syntax
  it('escapes </script>, angle brackets, ampersands, and unicode line separators in bootstrap config', () => {
    vi.useFakeTimers();

    const script = shim.buildBootstrapScript(makeBootstrapInput({
      appName:      '</script><script>window.__xss=1</script>&\u2028\u2029',
      rootFolder:   'Projects/goal</script>journal',
      activePage:   'morning.html',
      allowedPages: ['morning.html', 'evil</script>.html'],
    }));

    expect(script.split('</script>')).toHaveLength(2);
    expect(script.slice('<script>'.length, -'</script>'.length)).not.toContain('</script>');
    expect(script).toContain('\\u003c/script\\u003e');
    expect(script).toContain('\\u0026');
    expect(script).toContain('\\u2028');
    expect(script).toContain('\\u2029');

    const sandbox = runBootstrapScript(script);

    expect(sandbox.windowObj.__xss).toBeUndefined();
    expect(sandbox.sullaApp).toBeDefined();
  });

  // Story: The injected window.sullaApp surface is frozen and completes single-use nonce handoff exclusively with window.parent
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 nonce single-use handoff)
  // Catches: guest scripts mutating window.sullaApp, accepting forged ports from wrong sources/nonces, or accepting a second port after handoff
  it('freezes window.sullaApp, retries hello, handles ping, enforces single-use nonce handoff, and flushes queued RPCs', async () => {
    vi.useFakeTimers();

    const input = makeBootstrapInput({ nonce: 'nonce-abc-123', sessionId: 'sess-1' });
    const script = shim.buildBootstrapScript(input);
    const sandbox = runBootstrapScript(script);

    // window.sullaApp is non-writable, non-configurable, and deeply frozen at API boundaries.
    const desc = Object.getOwnPropertyDescriptor(sandbox.windowObj, 'sullaApp');

    expect(desc?.writable).toBe(false);
    expect(desc?.configurable).toBe(false);
    expect(Object.isFrozen(sandbox.sullaApp)).toBe(true);
    expect(Object.isFrozen(sandbox.sullaApp.files)).toBe(true);
    expect(Object.isFrozen(sandbox.sullaApp.chat)).toBe(true);

    // Initial hello + scheduled retries at 50/150/400ms.
    expect(sandbox.parentPosted).toEqual([
      { message: { type: 'sulla-app-hello', nonce: 'nonce-abc-123', sessionId: 'sess-1' }, targetOrigin: '*' },
    ]);
    vi.advanceTimersByTime(50);
    expect(sandbox.parentPosted).toHaveLength(2);

    // Responds to nonce-less parent ping by re-sending hello carrying the injected nonce; ignores ping from wrong source (MUST-1).
    sandbox.dispatchMessage({ source: {}, data: { type: 'sulla-app-ping' } });
    expect(sandbox.parentPosted).toHaveLength(2);

    sandbox.dispatchMessage({ source: sandbox.parentRef, data: { type: 'sulla-app-ping' } });
    expect(sandbox.parentPosted).toHaveLength(3);
    expect(sandbox.parentPosted[2]).toEqual({
      message:      { type: 'sulla-app-hello', nonce: 'nonce-abc-123', sessionId: 'sess-1' },
      targetOrigin: '*',
    });

    // Queue an RPC before port handoff arrives.
    const readPromise = sandbox.sullaApp.files.read('goals.json');

    // Forged port handoffs are rejected (wrong source, wrong nonce, wrong sessionId, missing port).
    const bogusPort = new FakeMessagePort();

    sandbox.dispatchMessage({
      source: {},
      data:   { type: 'sulla-app-port', nonce: 'nonce-abc-123', sessionId: 'sess-1' },
      ports:  [bogusPort],
    });
    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'wrong', sessionId: 'sess-1' },
      ports:  [bogusPort],
    });
    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'nonce-abc-123', sessionId: 'sess-other' },
      ports:  [bogusPort],
    });
    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'nonce-abc-123', sessionId: 'sess-1' },
      ports:  [],
    });
    expect(bogusPort.started).toBe(false);
    expect(sandbox.hasMessageListener()).toBe(true);

    // Authentic port handoff succeeds once, removes listener, cancels retry timers, and flushes queued RPC.
    const realPort = new FakeMessagePort();

    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'nonce-abc-123', sessionId: 'sess-1' },
      ports:  [realPort],
    });

    expect(realPort.started).toBe(true);
    expect(sandbox.hasMessageListener()).toBe(false);
    expect(realPort.sent).toEqual([
      { id: 'req_1', method: 'files.read', params: { path: 'goals.json' } },
    ]);

    // Advancing timers no longer sends hello retries (nonce deleted & timers cleared).
    const helloCountAfterHandoff = sandbox.parentPosted.length;

    vi.advanceTimersByTime(1_000);
    expect(sandbox.parentPosted).toHaveLength(helloCountAfterHandoff);

    // Resolve the queued RPC via port reply.
    realPort.deliver({
      id:     'req_1',
      result: { ok: true, data: { path: 'goals.json', content: '{"ok":true}', versionId: 'v1' } },
    });
    await expect(readPromise).resolves.toEqual({ path: 'goals.json', content: '{"ok":true}', versionId: 'v1' });
  });

  // Story: Guest apps can read, write with conflict metadata, list, watch with ref-counting, chat, navigate, and react to instant revocation
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Stories 2, 3, 4, 5)
  // Catches: broken RPC framing, dropped 409 currentVersionId / retryAfterMs fields, duplicate watch start/stop calls, or pending calls hanging after revocation
  it('routes RPC methods, preserves structured error fields, ref-counts file watches, and tears down cleanly on session-revoked', async () => {
    vi.useFakeTimers();

    const input = makeBootstrapInput({ nonce: 'n1', sessionId: 's1' });
    const sandbox = runBootstrapScript(shim.buildBootstrapScript(input));
    const port = new FakeMessagePort();

    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'n1', sessionId: 's1' },
      ports:  [port],
    });

    // app.info falls back to frozen bootstrap metadata when host returns undefined data.
    const infoPromise = sandbox.sullaApp.info();
    const infoReq = port.sent.at(-1) as { id: string; method: string };

    expect(infoReq.method).toBe('app.info');
    port.deliver({ id: infoReq.id, result: { ok: true, data: undefined } });
    const meta = await infoPromise;

    expect(meta).toMatchObject({
      sessionId:    's1',
      appName:      'Goal Journal',
      rootFolder:   'Projects/goal-journal',
      activePage:   'morning-report.html',
      allowedPages: ['morning-report.html', 'checkin.html'],
      filesEnabled: true,
      chatEnabled:  true,
      agentId:      'goal-coach',
    });
    expect(Object.isFrozen(meta)).toBe(true);
    expect(Object.isFrozen(meta.allowedPages)).toBe(true);

    // files.write propagates VERSION_CONFLICT + currentVersionId and RATE_LIMITED + retryAfterMs.
    const conflictPromise = sandbox.sullaApp.files.write('goals.json', '{}', { expectedVersionId: 'ver-old' });
    const writeReq = port.sent.at(-1) as { id: string; method: string; params: any };

    expect(writeReq).toMatchObject({
      method: 'files.write',
      params: { path: 'goals.json', content: '{}', expectedVersionId: 'ver-old' },
    });
    port.deliver({
      id:     writeReq.id,
      result: { ok: false, code: 'VERSION_CONFLICT', error: 'Conflict', currentVersionId: 'ver-new' },
    });
    await expect(conflictPromise).rejects.toMatchObject({
      code:             'VERSION_CONFLICT',
      message:          'Conflict',
      currentVersionId: 'ver-new',
    });

    const ratePromise = sandbox.sullaApp.chat.send('checkin', 'hello', { stage: 1 });
    const chatReq = port.sent.at(-1) as { id: string; method: string; params: any };

    expect(chatReq).toMatchObject({
      method: 'chat.send',
      params: { threadKey: 'checkin', text: 'hello', context: { stage: 1 } },
    });
    port.deliver({
      id:     chatReq.id,
      result: { ok: false, code: 'RATE_LIMITED', error: 'Too fast', retryAfterMs: 4200 },
    });
    await expect(ratePromise).rejects.toMatchObject({
      code:         'RATE_LIMITED',
      retryAfterMs: 4200,
    });

    // files.watch ref-counts start/stop across multiple listeners and isolates throwing listeners.
    const receivedA: unknown[] = [];
    const unsubA = sandbox.sullaApp.files.watch((ev: unknown) => receivedA.push(ev));
    const unsubThrow = sandbox.sullaApp.files.watch(() => {
      throw new Error('listener boom');
    });

    const watchStarts = port.sent.filter((m: any) => m.method === 'files.watch.start');

    expect(watchStarts).toHaveLength(1);
    port.deliver({ event: 'file-changed', payload: { sessionId: 's1', paths: ['goals.json'], timestamp: 1 } });
    expect(receivedA).toEqual([{ sessionId: 's1', paths: ['goals.json'], timestamp: 1 }]);

    unsubA();
    expect(port.sent.filter((m: any) => m.method === 'files.watch.stop')).toHaveLength(0);
    unsubThrow();
    expect(port.sent.filter((m: any) => m.method === 'files.watch.stop')).toHaveLength(1);

    // Non-function listener registrations throw TypeError immediately.
    expect(() => sandbox.sullaApp.files.watch('nope')).toThrow(TypeError);
    expect(() => sandbox.sullaApp.chat.onEvent(null)).toThrow(TypeError);
    expect(() => sandbox.sullaApp.onRevoked(123)).toThrow(TypeError);

    // chat.onEvent receives pushed events until unsubscribed.
    const chatEvents: unknown[] = [];
    const unsubChat = sandbox.sullaApp.chat.onEvent((ev: unknown) => chatEvents.push(ev));

    port.deliver({ event: 'chat-event', payload: { kind: 'delta', content: 'Hi' } });
    unsubChat();
    port.deliver({ event: 'chat-event', payload: { kind: 'done' } });
    expect(chatEvents).toEqual([{ kind: 'delta', content: 'Hi' }]);

    // session-revoked closes port, rejects in-flight requests, notifies onRevoked, and blocks subsequent calls.
    const revokedEvents: unknown[] = [];

    sandbox.sullaApp.onRevoked((ev: unknown) => revokedEvents.push(ev));
    const pendingNav = sandbox.sullaApp.navigate('checkin.html');

    port.deliver({ event: 'session-revoked', payload: { sessionId: 's1', reason: 'authority-changed' } });

    expect(port.closed).toBe(true);
    expect(revokedEvents).toEqual([{ sessionId: 's1', reason: 'authority-changed' }]);
    await expect(pendingNav).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    await expect(sandbox.sullaApp.files.list()).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
  });

  // Story: If starting a file watch fails, the guest app can retry files.watch() without reloading even while an earlier listener is still registered
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 3 file watch resilience, SHOULD-6)
  // Catches: fileWatchActive staying permanently true after a rejected files.watch.start while listeners remain attached
  it('resets fileWatchActive when files.watch.start rejects with active listeners so a later watch() retries', async () => {
    const input = makeBootstrapInput({ nonce: 'n-watch-retry', sessionId: 's-watch-retry' });
    const sandbox = runBootstrapScript(shim.buildBootstrapScript(input));
    const port = new FakeMessagePort();

    sandbox.dispatchMessage({
      source: sandbox.parentRef,
      data:   { type: 'sulla-app-port', nonce: 'n-watch-retry', sessionId: 's-watch-retry' },
      ports:  [port],
    });

    const unsub1 = sandbox.sullaApp.files.watch(() => undefined);
    const firstStart = port.sent.find((m: any) => m.method === 'files.watch.start') as { id: string } | undefined;

    expect(firstStart).toBeDefined();
    // Reject files.watch.start while listener 1 is STILL registered.
    port.deliver({
      id:     firstStart!.id,
      result: { ok: false, code: 'INTERNAL_ERROR', error: 'watcher temporarily unavailable' },
    });
    await Promise.resolve();
    await Promise.resolve();

    // Adding a second listener while listener 1 is still active triggers a fresh files.watch.start retry.
    const unsub2 = sandbox.sullaApp.files.watch(() => undefined);
    const watchStarts = port.sent.filter((m: any) => m.method === 'files.watch.start');

    expect(watchStarts).toHaveLength(2);

    unsub1();
    unsub2();
  });
});
