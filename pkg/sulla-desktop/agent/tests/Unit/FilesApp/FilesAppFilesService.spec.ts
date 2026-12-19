// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import {
  FilesAppFilesService,
  type FilesAppChangeFeedHandle,
} from '@pkg/main/filesApp/FilesAppFilesService';
import { FilesAppPathPolicy } from '@pkg/main/filesApp/FilesAppPathPolicy';
import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
import type { FilesAppSessionRecord } from '@pkg/main/filesApp/FilesAppSessionRegistry';
import type { SullaFilesIpcApi } from '@pkg/main/SullaFilesIpcSupport';
import {
  FILES_APP_DEFAULT_WRITES_PER_MINUTE,
  type FilesAppFileChangedEvent,
  type FilesAppManifest,
} from '@pkg/shared/filesAppBridge';

const VERSION_UUID_1 = '11111111-1111-4111-8111-111111111111';
const VERSION_UUID_2 = '22222222-2222-4222-8222-222222222222';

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
      read:         ['.json', '.md'],
      write:        ['.json'],
      maxFileBytes: 64,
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

function makeSession(overrides: Partial<FilesAppSessionRecord> = {}): FilesAppSessionRecord {
  return {
    sessionId:          'sess_files_1',
    ownerWebContentsId: 101,
    authorityId:        'acct_alpha',
    scopeId:            'scope_goal_journal',
    collectionId:       'col_home',
    rootFolder:         'Projects/goal-journal',
    manifestSha256:     'a'.repeat(64),
    manifest:           makeManifest(),
    activePage:         'morning-report.html',
    resolvedFileId:     'file_morning',
    previewToken:       'tok_morning',
    nonce:              'b'.repeat(64),
    createdAt:          1_765_100_000_000,
    ...overrides,
  };
}

function makeChunkedResponse(chunks: Uint8Array[], headers: Record<string, string> = {}): {
  response:  Response;
  cancelled: () => boolean;
} {
  let wasCancelled = false;
  let index = 0;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (index < chunks.length) {
        controller.enqueue(chunks[index++]);
      } else {
        controller.close();
      }
    },
    cancel() {
      wasCancelled = true;
    },
  });

  return {
    response:  new Response(stream, { status: 200, headers }),
    cancelled: () => wasCancelled,
  };
}

function makeMockApi() {
  const listingRequest = vi.fn<(url: string) => Promise<Response>>();
  const stream = vi.fn<(endpoint: string) => Promise<Response>>();
  const request = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
  const json = vi.fn<(endpoint: string, init?: RequestInit) => Promise<any>>();

  const api = {
    listingRequest,
    json,
    client: {
      stream,
      request,
      json,
    },
  } as unknown as SullaFilesIpcApi;

  return { api, listingRequest, stream, request, json };
}

describe('FilesAppFilesService', () => {
  // Story: Goal Journal reads folder-confined JSON/MD files with bounded stream enforcement so oversized files never exhaust memory
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 3 bounded read)
  // Catches: path traversal reads, disabled files access, missing size caps, or unbounded streaming past maxFileBytes
  it('reads allowed folder files and enforces maxFileBytes on metadata, content-length, and streaming chunks', async () => {
    const { api, listingRequest, stream } = makeMockApi();
    const service = new FilesAppFilesService(api);
    const session = makeSession();

    // 1. Disabled files capability fails closed.
    const disabled = await service.read(
      makeSession({ manifest: makeManifest({ files: { enabled: false, read: ['.json'], write: [], maxFileBytes: 64 } }) }),
      'goals.json',
    );

    expect(disabled).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // 2. Traversal, reserved manifest, and executable extensions are blocked before any API call.
    for (const badPath of ['../secret.json', '_sulla-app.yaml', 'morning-report.html', 'payload.js', 'notes.txt']) {
      const denied = await service.read(session, badPath);

      expect(denied).toMatchObject({ ok: false, code: 'PATH_DENIED' });
    }
    expect(listingRequest).not.toHaveBeenCalled();

    // 3. Normal read returns content, versionId, size, mime, and updatedAt.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      {
        id:                 'file_goals',
        path:               'Projects/goal-journal/data/goals.json',
        size:               15,
        mime:               'application/json',
        current_version_id: VERSION_UUID_1,
        updated_at:         '2026-12-17T08:00:00Z',
      },
    ]), { status: 200 }));
    stream.mockResolvedValueOnce(new Response('{"sprint":12}', { status: 200 }));

    const okRead = await service.read(session, 'data/goals.json');

    expect(okRead).toEqual({
      ok:   true,
      data: {
        path:      'data/goals.json',
        content:   '{"sprint":12}',
        versionId: VERSION_UUID_1,
        size:      13,
        mime:      'application/json',
        updatedAt: '2026-12-17T08:00:00Z',
      },
    });
    expect(stream).toHaveBeenCalledWith(`/v1/files/file_goals/preview?versionId=${ encodeURIComponent(VERSION_UUID_1) }`);

    // 4. Metadata size > maxFileBytes fails with TOO_LARGE before streaming.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      { id: 'file_big', path: 'Projects/goal-journal/big.json', size: 128, current_version_id: VERSION_UUID_1 },
    ]), { status: 200 }));

    const tooLargeMeta = await service.read(session, 'big.json');

    expect(tooLargeMeta).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(stream).toHaveBeenCalledTimes(1);

    // 5. Lying metadata but huge content-length header cancels stream and fails with TOO_LARGE.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      { id: 'file_hdr', path: 'Projects/goal-journal/hdr.json', size: 10 },
    ]), { status: 200 }));
    const hdrStream = makeChunkedResponse([Buffer.from('{"a":1}')], { 'content-length': '200' });

    stream.mockResolvedValueOnce(hdrStream.response);
    const tooLargeHdr = await service.read(session, 'hdr.json');

    expect(tooLargeHdr).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(hdrStream.cancelled()).toBe(true);

    // 6. Stream without content-length that exceeds maxFileBytes mid-stream aborts and cancels reader.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      { id: 'file_chunked', path: 'Projects/goal-journal/chunked.json', size: 10 },
    ]), { status: 200 }));
    const chunked = makeChunkedResponse([
      Buffer.alloc(40, 0x61),
      Buffer.alloc(40, 0x62),
      Buffer.alloc(40, 0x63),
    ]);

    stream.mockResolvedValueOnce(chunked.response);
    const tooLargeStream = await service.read(session, 'chunked.json');

    expect(tooLargeStream).toMatchObject({ ok: false, code: 'TOO_LARGE' });
    expect(chunked.cancelled()).toBe(true);

    // 7. Missing file returns NOT_FOUND.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    await expect(service.read(session, 'missing.json')).resolves.toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  // Story: Goal Journal writes use optimistic concurrency (create-new conflict + 409 VERSION_CONFLICT), hard extension denylist, and rate limiting
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 3 safe writes & 409 conflicts)
  // Catches: silent overwrites on concurrent edits, writing executable/manifest files, oversized payloads, or runaway write loops
  it('enforces optimistic concurrency, hard denylist, byte caps, and write rate limits on write()', async () => {
    const { api, listingRequest, request } = makeMockApi();
    let nowMs = 1_765_100_000_000;
    const rateLimiter = new FilesAppRateLimiter(() => nowMs);
    const service = new FilesAppFilesService(api, new FilesAppPathPolicy(), rateLimiter);
    const session = makeSession();

    // 1. Hard denylist blocks .html, .js, _sulla-app.yaml, and read-only .md (write allowlist is ['.json']).
    for (const deniedPath of ['evil.html', 'inject.js', '_sulla-app.yaml', 'notes.md', '../escape.json']) {
      const res = await service.write(session, deniedPath, '{}', null);

      expect(res).toMatchObject({ ok: false, code: 'PATH_DENIED' });
    }
    expect(request).not.toHaveBeenCalled();

    // 2. Invalid expectedVersionId fails with INVALID_REQUEST.
    await expect(service.write(session, 'goals.json', '{}', 'not-a-uuid')).resolves.toMatchObject({
      ok:   false,
      code: 'INVALID_REQUEST',
    });

    // 3. Oversized payload fails with TOO_LARGE before hitting rate limiter or network.
    await expect(service.write(session, 'goals.json', 'x'.repeat(65), null)).resolves.toMatchObject({
      ok:   false,
      code: 'TOO_LARGE',
    });

    // 4. Create-new (expectedVersionId: null) when file already exists returns VERSION_CONFLICT with currentVersionId and skips upload.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      { id: 'f1', path: 'Projects/goal-journal/goals.json', current_version_id: VERSION_UUID_1 },
    ]), { status: 200 }));

    const createConflict = await service.write(session, 'goals.json', '{"v":2}', null);

    expect(createConflict).toEqual({
      ok:               false,
      code:             'VERSION_CONFLICT',
      error:            'File already exists.',
      currentVersionId: VERSION_UUID_1,
    });
    expect(request).not.toHaveBeenCalled();

    // 5. Create-new when file does not exist issues PUT /v1/files/upload without baseVersionId.
    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([]), { status: 200 }));
    request.mockResolvedValueOnce(new Response(JSON.stringify({
      current_version_id: VERSION_UUID_1,
      size:               11,
      updated_at:         '2026-12-17T09:00:00Z',
    }), { status: 200 }));

    const created = await service.write(session, 'goals.json', '{"day":1}', null);

    expect(created).toEqual({
      ok:   true,
      data: {
        path:      'goals.json',
        versionId: VERSION_UUID_1,
        size:      11,
        updatedAt: '2026-12-17T09:00:00Z',
      },
    });
    const [createUrl, createInit] = request.mock.calls[0];

    expect(createUrl).toContain('/v1/files/upload?');
    expect(createUrl).toContain('collectionId=col_home');
    expect(createUrl).toContain('path=Projects%2Fgoal-journal%2Fgoals.json');
    expect(createUrl).not.toContain('baseVersionId=');
    expect(createInit?.method).toBe('PUT');

    // 6. Update with stale expectedVersionId passes baseVersionId and surfaces 409 VERSION_CONFLICT + currentVersionId.
    request.mockResolvedValueOnce(new Response(JSON.stringify({
      error:              'Version mismatch',
      current_version_id: VERSION_UUID_2,
    }), { status: 409 }));

    const updateConflict = await service.write(session, 'goals.json', '{"day":2}', VERSION_UUID_1);

    expect(updateConflict).toEqual({
      ok:               false,
      code:             'VERSION_CONFLICT',
      error:            'Version mismatch',
      currentVersionId: VERSION_UUID_2,
    });
    expect(request.mock.calls[1][0]).toContain(`baseVersionId=${ VERSION_UUID_1 }`);

    // 7. Exhausting write rate limit returns RATE_LIMITED with retryAfterMs before network call.
    // We already consumed 3 write checks above (createConflict, created, updateConflict).
    for (let i = 3; i < FILES_APP_DEFAULT_WRITES_PER_MINUTE; i += 1) {
      request.mockResolvedValueOnce(new Response(JSON.stringify({ versionId: VERSION_UUID_2 }), { status: 200 }));
      const res = await service.write(session, 'goals.json', '{}', VERSION_UUID_2);

      expect(res.ok).toBe(true);
    }

    const callsBeforeLimit = request.mock.calls.length;
    const limited = await service.write(session, 'goals.json', '{}', VERSION_UUID_2);

    expect(limited).toMatchObject({ ok: false, code: 'RATE_LIMITED' });
    expect(!limited.ok && typeof limited.retryAfterMs === 'number' && limited.retryAfterMs > 0).toBe(true);
    expect(request.mock.calls.length).toBe(callsBeforeLimit);
  });

  // Story: Goal Journal lists only allowed data files inside its root folder so sibling HTML, scripts, manifests, and outside folders stay hidden
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 3 safe list filtering)
  // Catches: leaking manifest, executable files, sibling folder entries, or unpermitted extensions in files.list()
  it('lists only safe allowed data files within the requested subpath, sorted lexicographically', async () => {
    const { api, listingRequest } = makeMockApi();
    const service = new FilesAppFilesService(api);
    const session = makeSession();

    // Traversal subpath fails closed.
    await expect(service.list(session, '../other')).resolves.toMatchObject({ ok: false, code: 'PATH_DENIED' });

    listingRequest.mockResolvedValueOnce(new Response(JSON.stringify([
      { path: 'Projects/goal-journal/data/2026-12-17.json', size: 20, mime: 'application/json', current_version_id: VERSION_UUID_1 },
      { path: 'Projects/goal-journal/data/2026-12-16.md', size: 12, mime: 'text/markdown', current_version_id: VERSION_UUID_2 },
      { path: 'Projects/goal-journal/data/_sulla-app.yaml', size: 10 },
      { path: 'Projects/goal-journal/data/injected.html', size: 10 },
      { path: 'Projects/goal-journal/data/script.js', size: 10 },
      { path: 'Projects/goal-journal/data/notes.txt', size: 10 },
      { path: 'Projects/goal-journal/other/outside-subpath.json', size: 10 },
      { path: 'Projects/other-project/leak.json', size: 10 },
    ]), { status: 200 }));

    const listed = await service.list(session, 'data');

    expect(listed).toEqual({
      ok:   true,
      data: {
        files: [
          {
            path:      'data/2026-12-16.md',
            name:      '2026-12-16.md',
            size:      12,
            mime:      'text/markdown',
            versionId: VERSION_UUID_2,
            updatedAt: null,
          },
          {
            path:      'data/2026-12-17.json',
            name:      '2026-12-17.json',
            size:      20,
            mime:      'application/json',
            versionId: VERSION_UUID_1,
            updatedAt: null,
          },
        ],
      },
    });
  });

  // Story: File change watching shares one ref-counted FilesChangeFeed per collection and delivers only safe in-folder paths per subscriber
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 3 dedicated change watch)
  // Catches: cross-folder change leakage, unpermitted extension events, duplicate feeds per collection, or leaked feeds after stopWatch/dispose
  it('ref-counts per-collection change feeds and filters events to each session rootFolder and read allowlist', () => {
    const { api } = makeMockApi();
    const createdFeeds: {
      start:   ReturnType<typeof vi.fn>;
      stop:    ReturnType<typeof vi.fn>;
      changed: (seq: string, paths: string[]) => void;
    }[] = [];

    const service = new FilesAppFilesService(
      api,
      new FilesAppPathPolicy(),
      new FilesAppRateLimiter(),
      (_read, changed): FilesAppChangeFeedHandle => {
        const start = vi.fn();
        const stop = vi.fn();

        createdFeeds.push({ start, stop, changed });

        return { start, stop };
      },
      () => 1_765_100_000_555,
    );

    const sessionA = makeSession({ sessionId: 'sess_a', collectionId: 'col_home', rootFolder: 'Projects/goal-journal' });
    const sessionB = makeSession({
      sessionId:    'sess_b',
      collectionId: 'col_home',
      rootFolder:   'Projects/other-app',
      manifest:     makeManifest({ files: { enabled: true, read: ['.txt'], write: [], maxFileBytes: 64 } }),
    });

    const eventsA: FilesAppFileChangedEvent[] = [];
    const eventsB: FilesAppFileChangedEvent[] = [];

    expect(service.startWatch(sessionA, (ev) => eventsA.push(ev))).toEqual({ ok: true, data: { watching: true } });
    expect(service.startWatch(sessionB, (ev) => eventsB.push(ev))).toEqual({ ok: true, data: { watching: true } });

    // Both sessions in the same collection share one feed.
    expect(createdFeeds).toHaveLength(1);
    expect(createdFeeds[0].start).toHaveBeenCalledTimes(1);

    // Initial empty head tick is ignored.
    createdFeeds[0].changed('1', []);
    expect(eventsA).toHaveLength(0);
    expect(eventsB).toHaveLength(0);

    // Mixed paths: only in-folder, safe, read-permitted files reach each subscriber, deduplicated.
    createdFeeds[0].changed('2', [
      'Projects/goal-journal/goals.json',
      'Projects/goal-journal/goals.json',
      'Projects/goal-journal/_sulla-app.yaml',
      'Projects/goal-journal/morning-report.html',
      'Projects/goal-journal/notes.txt',
      'Projects/other-app/daily.txt',
      'Projects/other-app/secret.json',
      'Outside/leak.json',
    ]);

    expect(eventsA).toEqual([
      { sessionId: 'sess_a', paths: ['goals.json'], timestamp: 1_765_100_000_555 },
    ]);
    expect(eventsB).toEqual([
      { sessionId: 'sess_b', paths: ['daily.txt'], timestamp: 1_765_100_000_555 },
    ]);

    // Stopping first subscriber keeps feed alive; stopping last subscriber stops feed.
    expect(service.stopWatch('sess_a')).toEqual({ ok: true, data: { watching: false } });
    expect(createdFeeds[0].stop).not.toHaveBeenCalled();

    expect(service.stopWatch('sess_b')).toEqual({ ok: true, data: { watching: false } });
    expect(createdFeeds[0].stop).toHaveBeenCalledTimes(1);

    // Stopping unknown session is idempotent.
    expect(service.stopWatch('sess_unknown')).toEqual({ ok: true, data: { watching: false } });

    // dispose() stops any remaining active feeds.
    service.startWatch(sessionA, () => undefined);
    expect(createdFeeds).toHaveLength(2);
    service.dispose();
    expect(createdFeeds[1].stop).toHaveBeenCalledTimes(1);
  });
});
