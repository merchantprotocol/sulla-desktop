// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: null,
}));

import { FilesAppClientShim } from '@pkg/main/filesApp/FilesAppClientShim';
import { FilesAppHostBridge } from '@pkg/pages/files/apps/FilesAppHostBridge';
import { FilesAppNavigationError } from '@pkg/pages/files/apps/FilesAppPageNavigator';
import {
  FilesAppIpcClient,
  type FilesAppIpcTransport,
} from '@pkg/pages/files/apps/FilesAppIpcClient';
import type {
  FilesAppChatEvent,
  FilesAppFileChangedEvent,
  FilesAppManifest,
  FilesAppPortPush,
  FilesAppPortResponse,
  FilesAppSessionInfo,
  FilesAppSessionRevokedEvent,
} from '@pkg/shared/filesAppBridge';

function makeManifest(overrides: Partial<FilesAppManifest> = {}): FilesAppManifest {
  return {
    version:      1,
    name:         'Goal Journal',
    description:  'Morning report and check-in funnel',
    entry:        'morning-report.html',
    pages:        ['checkin.html'],
    allowedPages: ['morning-report.html', 'checkin.html'],
    files:        {
      enabled:      true,
      read:         ['.json'],
      write:        ['.json'],
      maxFileBytes: 1024 * 1024,
    },
    chat: {
      enabled:           true,
      agentId:           'goal-coach',
      allowedThreadKeys: ['morning-report', 'checkin'],
      maxTurnsPerMinute: 6,
      maxMessageBytes:   32 * 1024,
    },
    ...overrides,
  };
}

function makeSessionInfo(overrides: Partial<FilesAppSessionInfo> = {}): FilesAppSessionInfo {
  const token = '550e8400-e29b-41d4-a716-446655440000';

  return {
    sessionId:      'sess_host_1',
    scopeId:        'scope_goal_journal',
    collectionId:   'col_home',
    rootFolder:     'Projects/goal-journal',
    activePage:     'morning-report.html',
    resolvedFileId: 'file_morning',
    previewUrl:     `sulla-files-preview://${ token }/morning-report.html`,
    nonce:          'd'.repeat(64),
    manifest:       makeManifest(),
    manifestSha256: 'a'.repeat(64),
    allowedPages:   ['morning-report.html', 'checkin.html'],
    ...overrides,
  };
}

interface FakeHostWindow {
  windowRef:       Window;
  dispatchMessage: (event: Partial<MessageEvent>) => void;
  listenerCount:   () => number;
}

function makeFakeHostWindow(): FakeHostWindow {
  const listeners = new Set<(event: MessageEvent) => void>();
  const windowRef = {
    addEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.add(fn);
    },
    removeEventListener(type: string, fn: (event: MessageEvent) => void) {
      if (type === 'message') listeners.delete(fn);
    },
  } as unknown as Window;

  return {
    windowRef,
    dispatchMessage(event) {
      for (const fn of Array.from(listeners)) {
        fn(event as MessageEvent);
      }
    },
    listenerCount: () => listeners.size,
  };
}

interface FakeIframe {
  frame:          HTMLIFrameElement;
  contentWindow:  { postMessage: ReturnType<typeof vi.fn> };
  posted:         { data: unknown; targetOrigin: string; transfer?: unknown[] }[];
  dispatchLoad:   () => void;
  loadListeners:  () => number;
}

function makeFakeIframe(): FakeIframe {
  const loadHandlers = new Set<() => void>();
  const posted: { data: unknown; targetOrigin: string; transfer?: unknown[] }[] = [];
  const contentWindow = {
    postMessage: vi.fn((data: unknown, targetOrigin: string, transfer?: unknown[]) => {
      posted.push({ data, targetOrigin, transfer });
    }),
  };
  const frame = {
    contentWindow,
    addEventListener(type: string, fn: () => void) {
      if (type === 'load') loadHandlers.add(fn);
    },
    removeEventListener(type: string, fn: () => void) {
      if (type === 'load') loadHandlers.delete(fn);
    },
  } as unknown as HTMLIFrameElement;

  return {
    frame,
    contentWindow,
    posted,
    dispatchLoad() {
      for (const fn of Array.from(loadHandlers)) {
        fn();
      }
    },
    loadListeners: () => loadHandlers.size,
  };
}

function makeFakeIpcClient() {
  const pushListeners = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
  const invoke = vi.fn<(channel: string, req: unknown) => Promise<unknown>>(async () => ({ ok: true, data: {} }));
  const transport: FilesAppIpcTransport = {
    invoke,
    on(channel, listener) {
      let set = pushListeners.get(channel);

      if (!set) {
        set = new Set();
        pushListeners.set(channel, set);
      }

      set.add(listener);
    },
    removeListener(channel, listener) {
      pushListeners.get(channel)?.delete(listener);
    },
  };
  const ipc = new FilesAppIpcClient(transport);

  return {
    ipc,
    invoke,
    emitPush(channel: string, payload: unknown) {
      for (const fn of Array.from(pushListeners.get(channel) ?? [])) {
        fn({}, payload);
      }
    },
    pushListenerCount(channel: string) {
      return pushListeners.get(channel)?.size ?? 0;
    },
  };
}

async function sendPortRpc(port: MessagePort, id: string, method: string, params?: Record<string, unknown>): Promise<FilesAppPortResponse> {
  return new Promise<FilesAppPortResponse>((resolve) => {
    const prev = port.onmessage;

    port.onmessage = (ev: MessageEvent) => {
      const data = ev.data as FilesAppPortResponse;

      if (data && data.id === id) {
        port.onmessage = prev;
        resolve(data);
      }
    };
    port.postMessage({ id, method, ...(params !== undefined ? { params } : {}) });
  });
}

describe('FilesAppHostBridge', () => {
  const openPorts: MessagePort[] = [];

  afterEach(() => {
    while (openPorts.length) {
      try {
        openPorts.pop()?.close();
      } catch {
        // Ignore already-closed test ports.
      }
    }
  });

  // Story: The host bridge hands off a MessageChannel port only once to the authentic iframe source, allowed origin, and matching session nonce
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 strict handshake & single port2 handoff)
  // Catches: rogue frames stealing port2, disallowed origins completing handshake, double port transfers, or missing sulla-app-ping fallback
  it('enforces source, origin allowlist, nonce, single port2 handoff, and sulla-app-ping fallback', async () => {
    const fakeIpc = makeFakeIpcClient();
    const hostWin = makeFakeHostWindow();
    const iframe = makeFakeIframe();
    const session = makeSessionInfo();
    const previewOrigin = new URL(session.previewUrl).origin;

    const bridge = new FilesAppHostBridge(fakeIpc.ipc, {
      onNavigate:   vi.fn(async () => undefined),
      targetWindow: hostWin.windowRef,
    });

    bridge.attach(iframe.frame, session);
    expect(bridge.currentSessionId).toBe(session.sessionId);
    expect(bridge.hasTransferred(session.sessionId)).toBe(false);

    // Frame load before handshake sends sulla-app-ping once without leaking the session nonce (MUST-1).
    iframe.dispatchLoad();
    iframe.dispatchLoad();
    expect(iframe.posted).toEqual([
      { data: { type: 'sulla-app-ping' }, targetOrigin: '*', transfer: undefined },
    ]);
    expect('nonce' in (iframe.posted[0].data as Record<string, unknown>)).toBe(false);

    // Wrong source is rejected.
    hostWin.dispatchMessage({
      source: {} as MessageEventSource,
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: session.nonce },
    });
    // Disallowed origins are rejected (https, app:, wrong preview token).
    for (const badOrigin of ['https://evil.example', 'app://sulla', 'sulla-files-preview://wrong-token']) {
      hostWin.dispatchMessage({
        source: iframe.contentWindow as unknown as MessageEventSource,
        origin: badOrigin,
        data:   { type: 'sulla-app-hello', nonce: session.nonce },
      });
    }
    // Wrong nonce or wrong message type is rejected.
    hostWin.dispatchMessage({
      source: iframe.contentWindow as unknown as MessageEventSource,
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: 'wrong-nonce' },
    });
    hostWin.dispatchMessage({
      source: iframe.contentWindow as unknown as MessageEventSource,
      origin: previewOrigin,
      data:   { type: 'sulla-app-ping' },
    });

    expect(bridge.hasTransferred(session.sessionId)).toBe(false);
    expect(iframe.posted).toHaveLength(1);

    // Authentic hello from opaque 'null' origin transfers port2 exactly once and cleans up window/load listeners.
    hostWin.dispatchMessage({
      source: iframe.contentWindow as unknown as MessageEventSource,
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: session.nonce },
    });

    expect(bridge.hasTransferred(session.sessionId)).toBe(true);
    expect(hostWin.listenerCount()).toBe(0);
    expect(iframe.loadListeners()).toBe(0);
    expect(iframe.posted).toHaveLength(2);
    expect(iframe.posted[1].data).toEqual({
      type:      'sulla-app-port',
      nonce:     session.nonce,
      sessionId: session.sessionId,
    });
    expect(iframe.posted[1].transfer).toHaveLength(1);
    openPorts.push(iframe.posted[1].transfer![0] as MessagePort);

    // Re-attaching the exact same already-transferred sessionId never transfers a second port.
    bridge.attach(iframe.frame, session);
    expect(hostWin.listenerCount()).toBe(0);
    expect(iframe.loadListeners()).toBe(0);

    // A fresh session with exact previewOrigin also succeeds.
    const session2 = makeSessionInfo({
      sessionId:  'sess_host_2',
      nonce:      'e'.repeat(64),
      previewUrl: 'sulla-files-preview://660e8400-e29b-41d4-a716-446655440000/checkin.html',
    });
    const iframe2 = makeFakeIframe();

    bridge.attach(iframe2.frame, session2);
    hostWin.dispatchMessage({
      source: iframe2.contentWindow as unknown as MessageEventSource,
      origin: new URL(session2.previewUrl).origin,
      data:   { type: 'sulla-app-hello', nonce: session2.nonce },
    });
    expect(bridge.hasTransferred(session2.sessionId)).toBe(true);
    openPorts.push(iframe2.posted[0].transfer![0] as MessagePort);

    await bridge.detach();
  });

  // Story: All 10 MessageChannel RPC methods dispatch cleanly with sessionId bound by host, while unknown methods and invalid params fail closed
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 all 10 port RPCs)
  // Catches: broken RPC routing, guest spoofing sessionId, unvalidated parameter types, or broken chat activity tracking & stopActiveChats
  it('routes all 10 FilesAppPortMethod RPCs, validates params, tracks chat activity, and supports stopActiveChats()', async () => {
    const fakeIpc = makeFakeIpcClient();
    const hostWin = makeFakeHostWindow();
    const iframe = makeFakeIframe();
    const session = makeSessionInfo();
    const onNavigate = vi.fn(async (page: string) => {
      if (page === 'bad.html') {
        throw new Error('Page not allowed');
      }

      if (page === '../outside.html') {
        throw new FilesAppNavigationError('PATH_DENIED', 'Path escapes app root folder');
      }

      if (page === 'bogus-code.html') {
        const err = new Error('Unknown error code') as Error & { code: string };

        err.code = 'NOT_A_REAL_CODE';
        throw err;
      }
    });
    const activityChanges: boolean[] = [];

    const bridge = new FilesAppHostBridge(fakeIpc.ipc, {
      onNavigate,
      onChatActivityChange: (inFlight) => activityChanges.push(inFlight),
      targetWindow:         hostWin.windowRef,
    });

    bridge.attach(iframe.frame, session);
    hostWin.dispatchMessage({
      source: iframe.contentWindow as unknown as MessageEventSource,
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: session.nonce },
    });

    const guestPort = iframe.posted[0].transfer![0] as MessagePort;

    openPorts.push(guestPort);
    guestPort.start();

    // 1. app.info
    const infoRes = await sendPortRpc(guestPort, 'r1', 'app.info');

    expect(infoRes.result).toEqual({
      ok:   true,
      data: {
        appName:      'Goal Journal',
        rootFolder:   'Projects/goal-journal',
        activePage:   'morning-report.html',
        allowedPages: ['morning-report.html', 'checkin.html'],
        filesEnabled: true,
        chatEnabled:  true,
        agentId:      'goal-coach',
      },
    });

    // 2. app.navigate (success + empty page error + callback error)
    const navOk = await sendPortRpc(guestPort, 'r2', 'app.navigate', { page: 'checkin.html' });

    expect(navOk.result).toEqual({ ok: true, data: { navigated: true } });
    expect(onNavigate).toHaveBeenCalledWith('checkin.html');

    const navEmpty = await sendPortRpc(guestPort, 'r3', 'app.navigate', { page: '   ' });

    expect(navEmpty.result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    const navErr = await sendPortRpc(guestPort, 'r4', 'app.navigate', { page: 'bad.html' });

    expect(navErr.result).toMatchObject({ ok: false, code: 'INVALID_REQUEST', error: 'Page not allowed' });

    // MUST-2: FilesAppNavigationError preserves structured FilesAppErrorCode (e.g. PATH_DENIED); invalid codes fall back to INVALID_REQUEST.
    const navDenied = await sendPortRpc(guestPort, 'r4b', 'app.navigate', { page: '../outside.html' });

    expect(navDenied.result).toEqual({
      ok:    false,
      code:  'PATH_DENIED',
      error: 'Path escapes app root folder',
    });

    const navBogusCode = await sendPortRpc(guestPort, 'r4c', 'app.navigate', { page: 'bogus-code.html' });

    expect(navBogusCode.result).toEqual({
      ok:    false,
      code:  'INVALID_REQUEST',
      error: 'Unknown error code',
    });

    // 3. files.read (host injects session.sessionId even if guest tries to spoof sessionId)
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { path: 'goals.json', content: '{}' } });
    const readRes = await sendPortRpc(guestPort, 'r5', 'files.read', { sessionId: 'spoofed', path: 'goals.json' });

    expect(readRes.result).toMatchObject({ ok: true });
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:files-read', {
      sessionId: session.sessionId,
      path:      'goals.json',
    });

    // 4. files.write (valid + invalid expectedVersionId)
    const badWrite = await sendPortRpc(guestPort, 'r6', 'files.write', { path: 'goals.json', content: '{}', expectedVersionId: 123 });

    expect(badWrite.result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });

    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { path: 'goals.json', versionId: 'v1' } });
    const okWrite = await sendPortRpc(guestPort, 'r7', 'files.write', { path: 'goals.json', content: '{"a":1}', expectedVersionId: null });

    expect(okWrite.result).toMatchObject({ ok: true });
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:files-write', {
      sessionId:         session.sessionId,
      path:              'goals.json',
      content:           '{"a":1}',
      expectedVersionId: null,
    });

    // 5. files.list
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { files: [] } });
    await sendPortRpc(guestPort, 'r8', 'files.list', { subpath: 'history' });
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:files-list', {
      sessionId: session.sessionId,
      subpath:   'history',
    });

    // 6 & 7. files.watch.start & files.watch.stop
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { watching: true } });
    await sendPortRpc(guestPort, 'r9', 'files.watch.start');
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:files-watch-start', { sessionId: session.sessionId });

    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { watching: false } });
    await sendPortRpc(guestPort, 'r10', 'files.watch.stop');
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:files-watch-stop', { sessionId: session.sessionId });

    // 8, 9, 10. chat.send, chat.history, chat.stop + chat activity tracking + stopActiveChats
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { turnId: 't1', threadKey: 'checkin', threadId: 'files-app:g:checkin' } });
    await sendPortRpc(guestPort, 'r11', 'chat.send', { threadKey: 'checkin', text: 'start', context: { s: 1 } });
    expect(activityChanges).toEqual([true]);

    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { turnId: 't2', threadKey: 'morning-report', threadId: 'files-app:g:morning-report' } });
    await sendPortRpc(guestPort, 'r12', 'chat.send', { threadKey: 'morning-report', text: 'plan' });
    // Still only one busy transition.
    expect(activityChanges).toEqual([true]);

    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { threadKey: 'checkin', threadId: 'files-app:g:checkin', messages: [] } });
    await sendPortRpc(guestPort, 'r13', 'chat.history', { threadKey: 'checkin', limit: 25 });
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:chat-history', {
      sessionId: session.sessionId,
      threadKey: 'checkin',
      limit:     25,
    });

    // Unknown method returns INVALID_REQUEST without calling IPC.
    const callsBeforeUnknown = fakeIpc.invoke.mock.calls.length;
    const unknownRes = await sendPortRpc(guestPort, 'r14', 'system.exec');

    expect(unknownRes.result).toMatchObject({ ok: false, code: 'INVALID_REQUEST' });
    expect(fakeIpc.invoke.mock.calls.length).toBe(callsBeforeUnknown);

    // Terminal chat-event for first thread keeps activity busy while second thread is still active.
    fakeIpc.emitPush('files-app:chat-event', {
      sessionId: session.sessionId,
      threadKey: 'checkin',
      kind:      'done',
      timestamp: 100,
    } satisfies FilesAppChatEvent);
    expect(activityChanges).toEqual([true]);

    // stopActiveChats() stops the remaining active thread and transitions activity to false.
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { stopped: true } });
    await bridge.stopActiveChats();
    expect(fakeIpc.invoke).toHaveBeenLastCalledWith('files-app:chat-stop', {
      sessionId: session.sessionId,
      threadKey: 'morning-report',
    });
    expect(activityChanges).toEqual([true, false]);

    // Explicit chat.stop RPC also transitions busy -> idle.
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { turnId: 't3', threadKey: 'checkin', threadId: 'files-app:g:checkin' } });
    await sendPortRpc(guestPort, 'r15', 'chat.send', { threadKey: 'checkin', text: 'again' });
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { stopped: true } });
    await sendPortRpc(guestPort, 'r16', 'chat.stop', { threadKey: 'checkin' });
    expect(activityChanges).toEqual([true, false, true, false]);

    await bridge.detach({ closeRemoteSession: false });
    expect(fakeIpc.invoke).not.toHaveBeenCalledWith('files-app:close-session', expect.anything());
  });

  // Story: connectionEpoch protects against stale in-flight RPC replies across navigation, and session-revoked notifies guest before tearing down
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 epoch race & revocation teardown)
  // Catches: stale async RPC replies arriving after page navigation/detach, or guest iframe missing session-revoked notice on instant revocation
  it('guards in-flight RPCs with connectionEpoch and forwards pushes + session-revoked cleanly to the real FilesAppClientShim', async () => {
    const fakeIpc = makeFakeIpcClient();
    const hostWin = makeFakeHostWindow();
    const session1 = makeSessionInfo({ sessionId: 'sess_e2e_1', nonce: '1'.repeat(64) });
    const session2 = makeSessionInfo({
      sessionId:  'sess_e2e_2',
      nonce:      '2'.repeat(64),
      activePage: 'checkin.html',
      previewUrl: 'sulla-files-preview://770e8400-e29b-41d4-a716-446655440000/checkin.html',
    });
    const revokedInHost: FilesAppSessionRevokedEvent[] = [];

    const bridge = new FilesAppHostBridge(fakeIpc.ipc, {
      onNavigate:   vi.fn(async () => undefined),
      onRevoked:    (ev) => revokedInHost.push(ev),
      targetWindow: hostWin.windowRef,
    });

    // Wire a real FilesAppClientShim guest sandbox directly to FilesAppHostBridge over real MessageChannel.
    const shim = new FilesAppClientShim();
    const scriptTag = shim.buildBootstrapScript({
      nonce:        session1.nonce,
      sessionId:    session1.sessionId,
      appName:      session1.manifest.name,
      rootFolder:   session1.rootFolder,
      activePage:   session1.activePage,
      allowedPages: session1.allowedPages,
      filesEnabled: session1.manifest.files.enabled,
      chatEnabled:  session1.manifest.chat.enabled,
      agentId:      session1.manifest.chat.agentId,
    });
    const body = scriptTag.slice('<script>'.length, -'</script>'.length);

    const guestListeners = new Set<(ev: any) => void>();
    const iframe = makeFakeIframe();
    const guestWindow: Record<string, any> = {
      parent: {
        postMessage(message: unknown) {
          hostWin.dispatchMessage({
            source: iframe.contentWindow as unknown as MessageEventSource,
            origin: 'null',
            data:   message,
          });
        },
      },
      addEventListener(type: string, fn: (ev: any) => void) {
        if (type === 'message') guestListeners.add(fn);
      },
      removeEventListener(type: string, fn: (ev: any) => void) {
        if (type === 'message') guestListeners.delete(fn);
      },
    };

    iframe.contentWindow.postMessage.mockImplementation((data: unknown, _origin: string, transfer?: unknown[]) => {
      if (transfer?.[0]) {
        openPorts.push(transfer[0] as MessagePort);
      }

      for (const fn of Array.from(guestListeners)) {
        fn({ source: guestWindow.parent, data, ports: transfer ?? [] });
      }
    });

    // Attach host bridge BEFORE executing guest shim (matches real frame.src ordering).
    bridge.attach(iframe.frame, session1);
    new Function('window', 'setTimeout', 'clearTimeout', body)(
      guestWindow,
      globalThis.setTimeout,
      globalThis.clearTimeout,
    );

    expect(bridge.hasTransferred(session1.sessionId)).toBe(true);

    // End-to-end RPC through real MessageChannel + real shim -> host bridge -> IPC client.
    fakeIpc.invoke.mockResolvedValueOnce({ ok: true, data: { path: 'goals.json', content: '{"live":true}', versionId: 'v1' } });
    await expect(guestWindow.sullaApp.files.read('goals.json')).resolves.toEqual({
      path:      'goals.json',
      content:   '{"live":true}',
      versionId: 'v1',
    });

    // End-to-end file-changed push arrives in guest shim (synchronized via deterministic watch-start gate).
    let markWatchStarted!: () => void;
    const watchStarted = new Promise<void>((resolve) => { markWatchStarted = resolve; });

    fakeIpc.invoke.mockImplementationOnce(async () => {
      markWatchStarted();

      return { ok: true, data: { watching: true } };
    });

    const filePushes: FilesAppFileChangedEvent[] = [];
    const filePushReceived = new Promise<FilesAppFileChangedEvent>((resolve) => {
      guestWindow.sullaApp.files.watch((ev: FilesAppFileChangedEvent) => {
        filePushes.push(ev);
        resolve(ev);
      });
    });

    await watchStarted;
    fakeIpc.emitPush('files-app:file-changed', {
      sessionId: session1.sessionId,
      paths:     ['goals.json'],
      timestamp: 555,
    });
    await expect(filePushReceived).resolves.toEqual({
      sessionId: session1.sessionId,
      paths:     ['goals.json'],
      timestamp: 555,
    });

    // Start an in-flight RPC that will resolve AFTER session-revoked tears down the epoch.
    let markReadDispatched!: () => void;
    const readDispatched = new Promise<void>((resolve) => { markReadDispatched = resolve; });
    let resolveDelayedRead!: (value: unknown) => void;

    fakeIpc.invoke.mockImplementationOnce(() => {
      markReadDispatched();

      return new Promise((resolve) => {
        resolveDelayedRead = resolve;
      });
    });
    const inFlightRead = guestWindow.sullaApp.files.read('slow.json');

    await readDispatched;

    const revokedInGuest = new Promise<FilesAppSessionRevokedEvent>((resolve) => {
      guestWindow.sullaApp.onRevoked((ev: FilesAppSessionRevokedEvent) => resolve(ev));
    });

    fakeIpc.emitPush('files-app:session-revoked', {
      sessionId: session1.sessionId,
      reason:    'authority-changed',
    });

    // Guest receives session-revoked push, in-flight RPC rejects with SESSION_EXPIRED, host cleans up all IPC listeners.
    await expect(revokedInGuest).resolves.toEqual({ sessionId: session1.sessionId, reason: 'authority-changed' });
    await expect(inFlightRead).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });
    expect(revokedInHost).toEqual([{ sessionId: session1.sessionId, reason: 'authority-changed' }]);
    expect(bridge.currentSessionId).toBeNull();
    expect(fakeIpc.pushListenerCount('files-app:chat-event')).toBe(0);
    expect(fakeIpc.pushListenerCount('files-app:file-changed')).toBe(0);
    expect(fakeIpc.pushListenerCount('files-app:session-revoked')).toBe(0);

    // Late resolution of the superseded epoch's IPC promise is silently dropped (no crash or leak onto session2).
    const iframe2 = makeFakeIframe();

    bridge.attach(iframe2.frame, session2);
    hostWin.dispatchMessage({
      source: iframe2.contentWindow as unknown as MessageEventSource,
      origin: 'null',
      data:   { type: 'sulla-app-hello', nonce: session2.nonce },
    });
    const port2 = iframe2.posted[0].transfer![0] as MessagePort;

    openPorts.push(port2);
    port2.start();
    const leakedOnPort2: FilesAppPortPush[] = [];

    port2.onmessage = (ev: MessageEvent) => leakedOnPort2.push(ev.data);

    resolveDelayedRead({ ok: true, data: { path: 'slow.json', content: 'stale' } });
    // Flush microtasks + one port round-trip on session2 to prove stale reply did not arrive on port2.
    const probe = await sendPortRpc(port2, 'probe_after_stale', 'app.info');

    expect(probe.result).toMatchObject({ ok: true, data: { activePage: 'checkin.html' } });
    expect(leakedOnPort2).toHaveLength(0);

    await bridge.detach();
    expect(fakeIpc.invoke).toHaveBeenCalledWith('files-app:close-session', { sessionId: session2.sessionId });
  });

  // Story: html-builder applies strict Files App sandboxFlags only in script-enabled run mode while preserving read-only edit/Cloud defaults
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 html-builder additive sandboxFlags hook)
  // Catches: Files App sandbox flags leaking into edit mode or Sulla Cloud canRunScripts:false mode, or breaking default HTML preview sandbox
  it('enforces html-builder previewPolicy sandboxFlags overrides only in run mode', () => {
    const htmlBuilderSource = readFileSync(
      new URL('../../../../pages/files/editor/html-builder/html-builder.js', import.meta.url),
      'utf8',
    );
    const context: {
      SullaHtmlBuilder?: {
        _test: {
          sandboxFor:    (run: boolean, sandboxFlags?: string) => string;
          previewPolicy: (editing: boolean, canRunScripts?: boolean, sandboxFlags?: string) => { run: boolean; sandbox: string };
        };
      };
    } = {};

    runInNewContext(htmlBuilderSource, context);
    const builder = context.SullaHtmlBuilder;

    expect(builder?._test).toBeDefined();
    const { previewPolicy } = builder!._test;

    // Default read-only preview (no custom sandboxFlags) keeps existing sandbox behavior.
    expect(previewPolicy(false, true)).toEqual({
      run:     true,
      sandbox: 'allow-scripts allow-forms allow-popups allow-modals',
    });

    // Approved Files App overrides sandbox to strict `allow-scripts allow-forms` in run mode.
    expect(previewPolicy(false, true, 'allow-scripts allow-forms')).toEqual({
      run:     true,
      sandbox: 'allow-scripts allow-forms',
    });

    // Editing mode or Sulla Cloud (`canRunScripts: false`) ignores custom sandboxFlags and stays non-scripted.
    expect(previewPolicy(true, true, 'allow-scripts allow-forms')).toEqual({
      run:     false,
      sandbox: 'allow-same-origin',
    });
    expect(previewPolicy(false, false, 'allow-scripts allow-forms')).toEqual({
      run:     false,
      sandbox: 'allow-same-origin',
    });

    // Whitespace-only sandboxFlags falls back to default run sandbox.
    expect(previewPolicy(false, true, '   ')).toEqual({
      run:     true,
      sandbox: 'allow-scripts allow-forms allow-popups allow-modals',
    });
  });
});
