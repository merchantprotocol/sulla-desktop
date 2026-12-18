// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: null,
}));

import {
  FilesAppIpcClient,
  type FilesAppIpcTransport,
} from '@pkg/pages/files/apps/FilesAppIpcClient';
import type {
  FilesAppChatEvent,
  FilesAppFileChangedEvent,
  FilesAppSessionRevokedEvent,
} from '@pkg/shared/filesAppBridge';

function makeFakeTransport() {
  const listeners = new Map<string, Set<(event: unknown, ...args: unknown[]) => void>>();
  const invoke = vi.fn<(channel: string, ...args: unknown[]) => Promise<unknown>>();
  const on = vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
    let set = listeners.get(channel);

    if (!set) {
      set = new Set();
      listeners.set(channel, set);
    }

    set.add(fn);
  });
  const removeListener = vi.fn((channel: string, fn: (event: unknown, ...args: unknown[]) => void) => {
    listeners.get(channel)?.delete(fn);
  });

  const transport: FilesAppIpcTransport = { invoke, on, removeListener };

  return {
    transport,
    invoke,
    on,
    removeListener,
    emit(channel: string, payload: unknown) {
      for (const fn of Array.from(listeners.get(channel) ?? [])) {
        fn({}, payload);
      }
    },
    listenerCount(channel: string) {
      return listeners.get(channel)?.size ?? 0;
    },
  };
}

describe('FilesAppIpcClient', () => {
  // Story: Sulla Cloud web builds without Electron IPC fail soft without throwing exceptions
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 Cloud fail-soft client)
  // Catches: uncaught TypeErrors on Sulla Cloud web builds when Files App UI checks availability or subscribes
  it('fails soft when desktop IPC transport is null or incomplete', async () => {
    const nullClient = new FilesAppIpcClient(null);
    const defaultMockClient = new FilesAppIpcClient();
    const partialClient = new FilesAppIpcClient({ invoke: vi.fn() } as unknown as FilesAppIpcTransport);

    expect(nullClient.isAvailable()).toBe(false);
    expect(defaultMockClient.isAvailable()).toBe(false);
    expect(partialClient.isAvailable()).toBe(false);

    await expect(nullClient.inspect('file-1')).resolves.toEqual({
      ok:    false,
      code:  'INTERNAL_ERROR',
      error: 'Files App IPC is unavailable.',
    });
    await expect(nullClient.openSession({ fileId: 'file-1' })).resolves.toMatchObject({
      ok:   false,
      code: 'INTERNAL_ERROR',
    });

    const unsubChat = nullClient.onChatEvent('s1', () => undefined);
    const unsubFile = nullClient.onFileChanged('s1', () => undefined);
    const unsubRevoke = nullClient.onSessionRevoked('s1', () => undefined);

    expect(() => {
      unsubChat();
      unsubFile();
      unsubRevoke();
    }).not.toThrow();
  });

  // Story: All 14 typed invoke channels forward exact request payloads and normalize malformed or rejected IPC responses
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 typed IPC surface)
  // Catches: miswired channel names, unhandled IPC rejections, or unvalidated response payloads crashing the renderer
  it('dispatches all 14 invoke methods to the expected files-app:* channels and normalizes errors/malformed replies', async () => {
    const fake = makeFakeTransport();
    const client = new FilesAppIpcClient(fake.transport);

    expect(client.isAvailable()).toBe(true);
    fake.invoke.mockImplementation(async (channel) => ({ ok: true, data: { channel } }));

    const invocations: [string, unknown, Promise<unknown>][] = [
      ['files-app:inspect', { fileId: 'f1' }, client.inspect('f1')],
      ['files-app:grant', { collectionId: 'c1', rootFolder: 'Projects/a', manifestSha256: 'a'.repeat(64) }, client.grant({ collectionId: 'c1', rootFolder: 'Projects/a', manifestSha256: 'a'.repeat(64) })],
      ['files-app:deny', { collectionId: 'c1', rootFolder: 'Projects/a', manifestSha256: 'a'.repeat(64) }, client.deny({ collectionId: 'c1', rootFolder: 'Projects/a', manifestSha256: 'a'.repeat(64) })],
      ['files-app:revoke', { collectionId: 'c1', rootFolder: 'Projects/a' }, client.revoke({ collectionId: 'c1', rootFolder: 'Projects/a' })],
      ['files-app:open-session', { fileId: 'f1' }, client.openSession({ fileId: 'f1' })],
      ['files-app:close-session', { sessionId: 's1' }, client.closeSession({ sessionId: 's1' })],
      ['files-app:files-read', { sessionId: 's1', path: 'goals.json' }, client.filesRead({ sessionId: 's1', path: 'goals.json' })],
      ['files-app:files-write', { sessionId: 's1', path: 'goals.json', content: '{}', expectedVersionId: null }, client.filesWrite({ sessionId: 's1', path: 'goals.json', content: '{}', expectedVersionId: null })],
      ['files-app:files-list', { sessionId: 's1', subpath: 'data' }, client.filesList({ sessionId: 's1', subpath: 'data' })],
      ['files-app:files-watch-start', { sessionId: 's1' }, client.filesWatchStart({ sessionId: 's1' })],
      ['files-app:files-watch-stop', { sessionId: 's1' }, client.filesWatchStop({ sessionId: 's1' })],
      ['files-app:chat-send', { sessionId: 's1', threadKey: 'checkin', text: 'hi' }, client.chatSend({ sessionId: 's1', threadKey: 'checkin', text: 'hi' })],
      ['files-app:chat-stop', { sessionId: 's1', threadKey: 'checkin' }, client.chatStop({ sessionId: 's1', threadKey: 'checkin' })],
      ['files-app:chat-history', { sessionId: 's1', threadKey: 'checkin', limit: 20 }, client.chatHistory({ sessionId: 's1', threadKey: 'checkin', limit: 20 })],
    ];

    for (let i = 0; i < invocations.length; i += 1) {
      const [expectedChannel, expectedPayload, promise] = invocations[i];
      const result = await promise;

      expect(result).toEqual({ ok: true, data: { channel: expectedChannel } });
      expect(fake.invoke).toHaveBeenNthCalledWith(i + 1, expectedChannel, expectedPayload);
    }

    // Valid failure results (including currentVersionId / retryAfterMs) pass through verbatim.
    fake.invoke.mockResolvedValueOnce({
      ok:               false,
      code:             'VERSION_CONFLICT',
      error:            'Stale',
      currentVersionId: 'ver-2',
    });
    await expect(client.filesWrite({ sessionId: 's1', path: 'a.json', content: '{}', expectedVersionId: 'ver-1' })).resolves.toEqual({
      ok:               false,
      code:             'VERSION_CONFLICT',
      error:            'Stale',
      currentVersionId: 'ver-2',
    });

    // Malformed payloads are rejected safely as INTERNAL_ERROR.
    for (const malformed of [null, 'string', { ok: true }, { ok: false, code: 123 }]) {
      fake.invoke.mockResolvedValueOnce(malformed);
      await expect(client.inspect('f1')).resolves.toMatchObject({
        ok:   false,
        code: 'INTERNAL_ERROR',
      });
    }

    // Thrown/rejected IPC errors are caught and returned as INTERNAL_ERROR.
    fake.invoke.mockRejectedValueOnce(new Error('No handler registered'));
    await expect(client.inspect('f1')).resolves.toEqual({
      ok:    false,
      code:  'INTERNAL_ERROR',
      error: 'No handler registered',
    });
  });

  // Story: Push subscriptions strictly isolate events by sessionId and cleanly detach on unsubscribe
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 session-scoped push channels)
  // Catches: chat, file-change, or revocation events leaking between two open Files App tabs or firing after unsubscribe
  it('filters push events strictly by sessionId across all 3 channels and handles idempotent unsubscribe', () => {
    const fake = makeFakeTransport();
    const client = new FilesAppIpcClient(fake.transport);

    const chatA: FilesAppChatEvent[] = [];
    const fileA: FilesAppFileChangedEvent[] = [];
    const revokeA: FilesAppSessionRevokedEvent[] = [];

    const unsubChat = client.onChatEvent('sess_A', (e) => chatA.push(e));
    const unsubFile = client.onFileChanged('sess_A', (e) => fileA.push(e));
    const unsubRevoke = client.onSessionRevoked('sess_A', (e) => revokeA.push(e));

    // Empty sessionId does not attach a listener.
    const noop = client.onChatEvent('', () => undefined);

    expect(fake.listenerCount('files-app:chat-event')).toBe(1);
    noop();

    // Events for another session or malformed payloads are ignored.
    fake.emit('files-app:chat-event', null);
    fake.emit('files-app:chat-event', { sessionId: 'sess_B', threadKey: 'checkin', kind: 'delta', content: 'other', timestamp: 1 });
    fake.emit('files-app:file-changed', { sessionId: 'sess_B', paths: ['other.json'], timestamp: 1 });
    fake.emit('files-app:session-revoked', { sessionId: 'sess_B', reason: 'revoked' });

    expect(chatA).toHaveLength(0);
    expect(fileA).toHaveLength(0);
    expect(revokeA).toHaveLength(0);

    // Matching session events are delivered.
    fake.emit('files-app:chat-event', { sessionId: 'sess_A', threadKey: 'checkin', kind: 'delta', content: 'mine', timestamp: 2 });
    fake.emit('files-app:file-changed', { sessionId: 'sess_A', paths: ['goals.json'], timestamp: 3 });
    fake.emit('files-app:session-revoked', { sessionId: 'sess_A', reason: 'authority-changed' });

    expect(chatA).toEqual([{ sessionId: 'sess_A', threadKey: 'checkin', kind: 'delta', content: 'mine', timestamp: 2 }]);
    expect(fileA).toEqual([{ sessionId: 'sess_A', paths: ['goals.json'], timestamp: 3 }]);
    expect(revokeA).toEqual([{ sessionId: 'sess_A', reason: 'authority-changed' }]);

    // Unsubscribing removes listeners cleanly and double-unsubscribe is a no-op.
    unsubChat();
    unsubChat();
    unsubFile();
    unsubRevoke();

    expect(fake.removeListener).toHaveBeenCalledTimes(3);
    expect(fake.listenerCount('files-app:chat-event')).toBe(0);
    expect(fake.listenerCount('files-app:file-changed')).toBe(0);
    expect(fake.listenerCount('files-app:session-revoked')).toBe(0);

    fake.emit('files-app:chat-event', { sessionId: 'sess_A', threadKey: 'checkin', kind: 'done', timestamp: 4 });
    expect(chatA).toHaveLength(1);
  });
});
