// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import type { IpcMainInvokeEvent, WebContents } from 'electron';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  webContents: { fromId: vi.fn(() => null) },
}));
vi.mock('@pkg/window/agentWindowTrust', () => ({
  isAgentWindowSender: vi.fn(() => false),
}));

import type { FilesAppBridgeEventSink, FilesAppBridgeService } from '@pkg/main/filesApp/FilesAppBridgeService';
import {
  FilesAppIpcHandlers,
  type FilesAppIpcRegistrar,
} from '@pkg/main/filesApp/FilesAppIpcHandlers';
import {
  FILES_APP_IPC_INVOKE_CHANNELS,
  type FilesAppIpcInvokeChannel,
} from '@pkg/shared/filesAppBridge';

interface FakeWebContents extends EventEmitter {
  id:           number;
  mainFrame:    { url: string };
  destroyed:    boolean;
  isDestroyed:  () => boolean;
  send:         ReturnType<typeof vi.fn>;
}

function makeWebContents(id: number, url = 'app://sulla/files'): FakeWebContents {
  const emitter = new EventEmitter() as FakeWebContents;

  emitter.id = id;
  emitter.mainFrame = { url };
  emitter.destroyed = false;
  emitter.isDestroyed = () => emitter.destroyed;
  emitter.send = vi.fn();

  return emitter;
}

function makeEvent(
  sender: FakeWebContents,
  senderFrame: { url: string } | null = sender.mainFrame,
): IpcMainInvokeEvent {
  return {
    sender:      sender as unknown as WebContents,
    senderFrame: senderFrame as unknown as IpcMainInvokeEvent['senderFrame'],
  } as IpcMainInvokeEvent;
}

function makeBridgeMock() {
  let sink: FilesAppBridgeEventSink = {};
  const sessionCounts = new Map<number, number>();

  const bridge = {
    setEventSink: vi.fn((next: FilesAppBridgeEventSink) => { sink = next; }),
    countSessionsForWebContents: vi.fn((id: number) => sessionCounts.get(id) ?? 0),
    inspect:      vi.fn(async () => ({ ok: true, data: { hasManifest: true } })),
    grant:        vi.fn(async () => ({ ok: true, data: { grantId: 'g1' } })),
    deny:         vi.fn(async () => ({ ok: true, data: { grantId: 'g1' } })),
    revoke:       vi.fn(async () => ({ ok: true, data: { revoked: true } })),
    openSession:  vi.fn(async (_req: unknown, ownerId: number) => {
      sessionCounts.set(ownerId, (sessionCounts.get(ownerId) ?? 0) + 1);

      return { ok: true, data: { sessionId: `sess_${ ownerId }_${ sessionCounts.get(ownerId) }` } };
    }),
    closeSession: vi.fn((_req: unknown, ownerId: number) => {
      const next = Math.max(0, (sessionCounts.get(ownerId) ?? 0) - 1);

      sessionCounts.set(ownerId, next);

      return { ok: true, data: { closed: true } };
    }),
    readFile:            vi.fn(async () => ({ ok: true, data: { path: 'goals.json', content: '{}' } })),
    writeFile:           vi.fn(async () => ({ ok: true, data: { path: 'goals.json', versionId: 'v1' } })),
    listFiles:           vi.fn(async () => ({ ok: true, data: { files: [] } })),
    startWatch:          vi.fn(async () => ({ ok: true, data: { watching: true } })),
    stopWatch:           vi.fn(async () => ({ ok: true, data: { watching: false } })),
    sendChat:            vi.fn(async () => ({ ok: true, data: { turnId: 't1', threadKey: 'checkin', threadId: 'files-app:g1:checkin' } })),
    stopChat:            vi.fn(async () => ({ ok: true, data: { stopped: true } })),
    chatHistory:         vi.fn(async () => ({ ok: true, data: { threadKey: 'checkin', threadId: 'files-app:g1:checkin', messages: [] } })),
    teardownWebContents: vi.fn((ownerId: number) => { sessionCounts.set(ownerId, 0); }),
  };

  return {
    bridge: bridge as unknown as FilesAppBridgeService,
    spies:  bridge,
    sessionCounts,
    getSink: () => sink,
  };
}

describe('FilesAppIpcHandlers', () => {
  // Story: Every files-app:* IPC channel rejects untrusted windows, subframes, and non-app: origins so guest iframes or web views cannot invoke bridge IPC directly
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 trusted app-only IPC)
  // Catches: guest preview frames, https:// origins, subframes, or non-agent windows reaching main-process Files App handlers
  it('registers all 14 channels via handleSensitive when present and rejects untrusted senders, subframes, and non-app origins', async () => {
    const { bridge, spies } = makeBridgeMock();
    const trustedSender = makeWebContents(10, 'app://sulla/files');
    const untrustedSender = makeWebContents(20, 'app://sulla/files');
    const previewOriginSender = makeWebContents(30, 'sulla-files-preview://tok/index.html');
    const httpsSender = makeWebContents(40, 'https://evil.example/');
    const emptyUrlSender = makeWebContents(50, '');

    const handlers = new FilesAppIpcHandlers(bridge, {
      isAgentWindow: (wc) => wc.id !== untrustedSender.id,
      resolveWebContents: () => null,
    });

    const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>>();
    const handleSpy = vi.fn();
    const handleSensitiveSpy = vi.fn((ch: string, fn: (event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>) => {
      registered.set(ch, fn);
    });
    const registrar: FilesAppIpcRegistrar = {
      handle:          handleSpy,
      handleSensitive: handleSensitiveSpy,
    };

    handlers.register(registrar);

    expect(handleSpy).not.toHaveBeenCalled();
    expect([...registered.keys()].sort()).toEqual([...FILES_APP_IPC_INVOKE_CHANNELS].sort());

    const subframeEvent = makeEvent(trustedSender, { url: 'app://sulla/subframe' });

    for (const channel of FILES_APP_IPC_INVOKE_CHANNELS) {
      const fn = registered.get(channel)!;

      // Untrusted window -> FORBIDDEN
      await expect(fn(makeEvent(untrustedSender), {})).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
      // Subframe (senderFrame !== mainFrame) -> FORBIDDEN
      await expect(fn(subframeEvent, {})).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
      // Preview protocol origin -> FORBIDDEN
      await expect(fn(makeEvent(previewOriginSender), {})).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
      // External https origin -> FORBIDDEN
      await expect(fn(makeEvent(httpsSender), {})).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
      // Empty URL -> FORBIDDEN
      await expect(fn(makeEvent(emptyUrlSender), {})).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });
    }

    // Zero bridge methods were invoked by any untrusted caller.
    expect(spies.inspect).not.toHaveBeenCalled();
    expect(spies.openSession).not.toHaveBeenCalled();
    expect(spies.readFile).not.toHaveBeenCalled();
    expect(spies.sendChat).not.toHaveBeenCalled();

    // Trusted main-frame app: caller succeeds and passes sender.id as ownerWebContentsId.
    const readFn = registered.get('files-app:files-read' as FilesAppIpcInvokeChannel)!;
    const readRes = await readFn(makeEvent(trustedSender), { sessionId: 's1', path: 'goals.json' });

    expect(readRes).toMatchObject({ ok: true });
    expect(spies.readFile).toHaveBeenCalledWith({ sessionId: 's1', path: 'goals.json' }, 10);

    // Unexpected thrown errors are caught and normalized to INTERNAL_ERROR.
    spies.inspect.mockRejectedValueOnce(new Error('unexpected boom'));
    const inspectFn = registered.get('files-app:inspect')!;

    await expect(inspectFn(makeEvent(trustedSender), { fileId: 'f1' })).resolves.toEqual({
      ok:    false,
      code:  'INTERNAL_ERROR',
      error: 'unexpected boom',
    });

    handlers.dispose();
  });

  // Story: Closing, crashing, or navigating the owning WebContents tears down its Files App sessions and detaches listeners; push events only target the owning WebContents
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Stories 2 & 5 WebContents lifecycle & owner isolation)
  // Catches: leaked sessions when a tab navigates/closes/crashes, leaked event listeners after last session closes, or push events sent to wrong/destroyed windows
  it('attaches ref-counted WebContents lifecycle teardown listeners and forwards push events strictly to owning live WebContents', async () => {
    const { bridge, spies, sessionCounts, getSink } = makeBridgeMock();
    const wc1 = makeWebContents(101);
    const wc2 = makeWebContents(202);
    const lookup = new Map<number, FakeWebContents>([
      [101, wc1],
      [202, wc2],
    ]);

    const handlers = new FilesAppIpcHandlers(bridge, {
      isAgentWindow:      () => true,
      resolveWebContents: (id) => lookup.get(id) as unknown as WebContents | undefined,
    });

    const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>>();

    handlers.register({
      handle: (ch, fn) => { registered.set(ch, fn as any); },
    });

    const openFn = registered.get('files-app:open-session')!;
    const closeFn = registered.get('files-app:close-session')!;

    // Opening two sessions on wc1 attaches lifecycle listeners only once (no duplicate listener leak).
    await openFn(makeEvent(wc1), { fileId: 'f1' });
    await openFn(makeEvent(wc1), { fileId: 'f2' });
    expect(wc1.listenerCount('destroyed')).toBe(1);
    expect(wc1.listenerCount('render-process-gone')).toBe(1);
    expect(wc1.listenerCount('did-navigate')).toBe(1);

    // Closing one of two sessions keeps lifecycle listeners attached.
    await closeFn(makeEvent(wc1), { sessionId: 'sess_101_1' });
    expect(wc1.listenerCount('destroyed')).toBe(1);

    // Closing the last session prunes lifecycle listeners.
    await closeFn(makeEvent(wc1), { sessionId: 'sess_101_2' });
    expect(wc1.listenerCount('destroyed')).toBe(0);
    expect(wc1.listenerCount('render-process-gone')).toBe(0);
    expect(wc1.listenerCount('did-navigate')).toBe(0);

    // did-navigate tears down that WebContents' sessions and detaches listeners.
    await openFn(makeEvent(wc1), { fileId: 'f1' });
    wc1.emit('did-navigate');
    expect(spies.teardownWebContents).toHaveBeenCalledWith(101, 'closed');
    expect(wc1.listenerCount('did-navigate')).toBe(0);

    // render-process-gone and destroyed also trigger teardownWebContents.
    await openFn(makeEvent(wc2), { fileId: 'f2' });
    wc2.emit('render-process-gone');
    expect(spies.teardownWebContents).toHaveBeenCalledWith(202, 'closed');
    expect(wc2.listenerCount('render-process-gone')).toBe(0);

    await openFn(makeEvent(wc2), { fileId: 'f2' });
    wc2.emit('destroyed');
    expect(spies.teardownWebContents).toHaveBeenCalledTimes(3);

    // Push events route strictly to the owning WebContents and never to another window or destroyed WebContents.
    await openFn(makeEvent(wc1), { fileId: 'f1' });
    const sink = getSink();

    sink.onFileChanged?.(101, { sessionId: 'sess_101_1', paths: ['goals.json'], timestamp: 1 });
    sink.onChatEvent?.(101, { sessionId: 'sess_101_1', threadKey: 'checkin', kind: 'delta', content: 'hi', timestamp: 2 });

    expect(wc1.send).toHaveBeenCalledWith('files-app:file-changed', { sessionId: 'sess_101_1', paths: ['goals.json'], timestamp: 1 });
    expect(wc1.send).toHaveBeenCalledWith('files-app:chat-event', expect.objectContaining({ kind: 'delta', content: 'hi' }));
    expect(wc2.send).not.toHaveBeenCalled();

    // Session revocation forwards to owning window and prunes listeners when session count drops to 0.
    sessionCounts.set(101, 0);
    sink.onSessionRevoked?.(101, { sessionId: 'sess_101_1', reason: 'revoked' });
    expect(wc1.send).toHaveBeenCalledWith('files-app:session-revoked', { sessionId: 'sess_101_1', reason: 'revoked' });
    expect(wc1.listenerCount('destroyed')).toBe(0);

    // Destroyed target WebContents is skipped safely without calling send().
    wc2.destroyed = true;
    sink.onFileChanged?.(202, { sessionId: 'sess_202', paths: ['goals.json'], timestamp: 3 });
    expect(wc2.send).not.toHaveBeenCalled();

    handlers.dispose();
  });

  // Story: If the owning tab or window closes while files-app:open-session is awaiting main-process setup, the newly created session is closed immediately instead of leaking
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 destroyed sender cleanup, SHOULD-2)
  // Catches: orphaned Files App sessions or lifecycle listeners when event.sender.isDestroyed() becomes true during await bridge.openSession()
  it('closes orphaned sessions and returns SESSION_EXPIRED when sender is destroyed during open-session', async () => {
    const { bridge, spies } = makeBridgeMock();
    const wc = makeWebContents(303);

    spies.openSession.mockImplementationOnce(async () => {
      wc.destroyed = true;

      return { ok: true, data: { sessionId: 'sess_orphaned_303' } };
    });

    const handlers = new FilesAppIpcHandlers(bridge, {
      isAgentWindow:      () => true,
      resolveWebContents: () => wc as unknown as WebContents,
    });

    const registered = new Map<string, (event: IpcMainInvokeEvent, ...args: any[]) => Promise<unknown>>();

    handlers.register({
      handle: (ch, fn) => { registered.set(ch, fn as any); },
    });

    const openFn = registered.get('files-app:open-session')!;
    const res = await openFn(makeEvent(wc), { fileId: 'f1' });

    expect(res).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(spies.closeSession).toHaveBeenCalledWith({ sessionId: 'sess_orphaned_303' }, 303);
    expect(wc.listenerCount('destroyed')).toBe(0);
    expect(wc.listenerCount('did-navigate')).toBe(0);

    handlers.dispose();
  });
});
