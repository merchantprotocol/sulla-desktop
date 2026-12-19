// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/main/sullaFilesWatcher', () => ({ getSullaFilesWatcher: vi.fn() }));

import { FilesPreviewFolderIndexCache } from '@pkg/main/FilesPreviewFolderIndexCache';
import { SullaFilesIpcBrowseHandlers } from '@pkg/main/SullaFilesIpcBrowseHandlers';
import { SullaFilesIpcOperationHandlers } from '@pkg/main/SullaFilesIpcOperationHandlers';
import type { SullaFilesIpcRegistrar } from '@pkg/main/SullaFilesIpcSupport';
import { SullaFilesIpcApi } from '@pkg/main/SullaFilesIpcSupport';
import { SullaFilesIpcUploadHandlers } from '@pkg/main/SullaFilesIpcUploadHandlers';
import { FilesAppFilesService } from '@pkg/main/filesApp/FilesAppFilesService';
import { FilesAppPathPolicy } from '@pkg/main/filesApp/FilesAppPathPolicy';
import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
import type { FilesAppSessionRecord } from '@pkg/main/filesApp/FilesAppSessionRegistry';

const COLLECTION = '11111111-1111-4111-8111-111111111111';

class FakeRegistrar implements SullaFilesIpcRegistrar {
  readonly handlers = new Map<string, (...args: any[]) => any>();
  handle(channel: string, listener: (...args: any[]) => unknown) {
    this.handlers.set(channel, listener as any);
  }
  call(channel: string, ...args: unknown[]) {
    return this.handlers.get(channel)!({ sender: { id: 1, send: vi.fn(), isDestroyed: () => false, once: vi.fn() } }, ...args);
  }
}

function fakeApi() {
  const client = {
    json:                vi.fn(async() => ({ id: 'f1', path: 'dash/data.json', versionId: 'v2' })),
    request:             vi.fn(async() => new Response(JSON.stringify({ status: 'saved', fileId: 'f1', path: 'dash/data.json', versionId: 'v2' }), { status: 200 })),
    stream:              vi.fn(),
    backupJson:          vi.fn(),
    folderOperationState: vi.fn(),
  };
  return { client, api: new SullaFilesIpcApi(client as any) };
}

describe('FilesPreviewFolderIndexCache invalidation wiring across all mutating handlers (N7)', () => {
  // Story: Saving, moving, creating, trashing, restoring, uploading, or writing files invalidates the preview folder cache so stale cached IDs are never served
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N7)
  // Catches: any mutating IPC or Files App write path forgetting to advance the shared FilesPreviewFolderIndexCache epoch
  it('invalidates the shared preview folder cache across browse, durable operation, save/conflict, trash/restore, upload, and FilesApp write handlers', async() => {
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 60_000 });
    const { client, api } = fakeApi();
    const ipc = new FakeRegistrar();

    const browse = new SullaFilesIpcBrowseHandlers(api, cache);
    browse.registerFolders(ipc);
    browse.register(ipc);

    const ops = new SullaFilesIpcOperationHandlers(api, cache);
    ops.registerOperations(ipc);
    ops.register(ipc);

    const uploads = new SullaFilesIpcUploadHandlers(
      api,
      { importPaths: vi.fn(async() => 1) } as any,
      { capability: vi.fn() },
      {
        ownerWindow:    vi.fn(),
        showOpenDialog: vi.fn(async() => ({ canceled: false, filePaths: ['/tmp/new.json'] })),
      },
      { warn: vi.fn(), error: vi.fn(), info: vi.fn() } as any,
      cache,
    );
    uploads.registerMedia(ipc);
    uploads.registerPaths(ipc);

    const epoch = () => cache.currentEpoch(COLLECTION, 'dash');

    // 1. create-empty-file
    let prev = epoch();
    await ipc.call('sulla-files:create-empty-file', { collectionId: COLLECTION, path: 'dash/new.html' });
    expect(epoch()).toBeGreaterThan(prev);

    // 2. legacy operate (move/copy)
    prev = epoch();
    await ipc.call('sulla-files:operate', { action: 'move', collectionId: COLLECTION, items: [{ fileId: 'f1', targetPath: 'dash/renamed.html' }] });
    expect(epoch()).toBeGreaterThan(prev);

    // 3. durable operation submit, retry, undo
    prev = epoch();
    await ipc.call('sulla-files:operation-submit', {
      action:       'move',
      collectionId: COLLECTION,
      items:        [{ fileId: 'f1', sourcePath: 'dash/a.html', targetPath: 'dash/b.html' }],
    });
    expect(epoch()).toBeGreaterThan(prev);

    prev = epoch();
    await ipc.call('sulla-files:operation-retry', { operationId: 'op-1', request: { resolution: 'keep_both' } });
    expect(epoch()).toBeGreaterThan(prev);

    prev = epoch();
    await ipc.call('sulla-files:operation-undo', { operationId: 'op-1' });
    expect(epoch()).toBeGreaterThan(prev);

    // 4. save-content (both 200 success and 409 conflict)
    prev = epoch();
    await ipc.call('sulla-files:save-content', { fileId: 'f1', baseVersionId: 'v1', content: '<h1>hi</h1>' });
    expect(epoch()).toBeGreaterThan(prev);

    prev = epoch();
    client.request.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Conflict', currentVersionId: 'v3' }), { status: 409 }));
    await ipc.call('sulla-files:save-content', { fileId: 'f1', baseVersionId: 'v1', content: '<h1>hi</h1>' });
    expect(epoch()).toBeGreaterThan(prev);

    // 5. trash, restore, purge, restore-version, keep, keep-conflict-copies, upload
    for (const [channel, payload] of [
      ['sulla-files:trash', { fileId: 'f1' }],
      ['sulla-files:trash-restore', { id: 't1', kind: 'file', expectedRevision: '1', currentTombstone: { id: 't1' } }],
      ['sulla-files:trash-purge', { id: 't1', expectedRevision: '1', currentTombstone: { id: 't1' } }],
      ['sulla-files:restore-version', { fileId: 'f1', versionId: 'v1', expectedVersionId: 'v2' }],
      ['sulla-files:keep', { fileId: 'f1', collectionId: COLLECTION, path: 'dash/data.json' }],
      ['sulla-files:keep-conflict-copies', { fileId: 'f1', currentVersionId: 'v2', sourceFileId: 'f2', sourceVersionId: 'v1' }],
      ['sulla-files:upload', { collectionId: COLLECTION, path: 'dash/uploaded.json', data: new Uint8Array([1]) }],
    ] as const) {
      prev = epoch();
      await ipc.call(channel, payload);
      expect(epoch(), channel).toBeGreaterThan(prev);
    }

    // 6. uploads (pick-upload and upload-paths)
    prev = epoch();
    await ipc.call('files-ui:pick-upload', { destination: 'dash', collectionId: COLLECTION });
    expect(epoch()).toBeGreaterThan(prev);

    prev = epoch();
    await ipc.call('files-ui:upload-paths', { paths: ['/tmp/data.json'], destination: 'dash', collectionId: COLLECTION });
    expect(epoch()).toBeGreaterThan(prev);

    // 7. FilesAppFilesService.write (both success and 409 conflict)
    const filesAppService = new FilesAppFilesService(
      api,
      new FilesAppPathPolicy(),
      new FilesAppRateLimiter(),
      undefined,
      undefined,
      cache,
    );
    const session: FilesAppSessionRecord = {
      sessionId:          'sess-1',
      ownerWebContentsId: 1,
      authorityId:        'auth-1',
      grantId:            'grant-1',
      collectionId:       COLLECTION,
      rootFolder:         'dash',
      activePage:         'index.html',
      resolvedFileId:     'f-root',
      previewToken:       'tok-1',
      nonce:              'n'.repeat(64),
      manifestSha256:     'a'.repeat(64),
      manifest:           {
        version:      1,
        name:         'Dash',
        description:  'Dashboard app',
        entry:        'index.html',
        pages:        [],
        allowedPages: ['index.html'],
        files:        { enabled: true, read: ['.json'], write: ['.json'], maxFileBytes: 1024 * 1024 },
        chat:         { enabled: false, agentId: null, allowedThreadKeys: [], maxTurnsPerMinute: 1, maxMessageBytes: 1024 },
      },
      createdAt: Date.now(),
    };

    const versionUuid = '22222222-2222-4222-8222-222222222222';
    // PUT /v1/files/upload (200 success and 409 conflict)
    client.request
      .mockResolvedValueOnce(new Response(JSON.stringify({ id: 'f-data', path: 'dash/data.json', versionId: '33333333-3333-4333-8333-333333333333', updatedAt: '2026-12-18T12:00:00Z' }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: 'Conflict', currentVersionId: '44444444-4444-4444-8444-444444444444' }), { status: 409 }));

    prev = epoch();
    const writeRes = await filesAppService.write(session, 'data.json', '{"ok":true}', versionUuid);
    expect(writeRes.ok).toBe(true);
    expect(epoch()).toBeGreaterThan(prev);

    prev = epoch();
    const conflictRes = await filesAppService.write(session, 'data.json', '{"ok":false}', versionUuid);
    expect(conflictRes.ok).toBe(false);
    expect(epoch()).toBeGreaterThan(prev);
  });
});
