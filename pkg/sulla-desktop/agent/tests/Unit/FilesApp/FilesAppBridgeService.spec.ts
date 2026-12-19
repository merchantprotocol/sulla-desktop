// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:             { on: vi.fn(), getPath: vi.fn(() => '/tmp') },
  BrowserWindow:   { getAllWindows: vi.fn(() => []) },
  powerSaveBlocker: { start: vi.fn(() => 1), stop: vi.fn(), isStarted: vi.fn(() => false) },
  webContents:     { fromId: vi.fn(() => null) },
}));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({
  getSullaFilesWatcher: vi.fn(),
}));

import { FilesPreviewTokenRegistry } from '@pkg/main/FilesPreviewTokenRegistry';
import { FilesApiError } from '@pkg/main/sullaFilesClient';
import {
  FilesAppBridgeService,
  type FilesAppBridgeEventSink,
} from '@pkg/main/filesApp/FilesAppBridgeService';
import {
  FilesAppChatRelay,
  type FilesAppAgentLookupPort,
  type FilesAppChatWsPort,
  type FilesAppSleepHoldPort,
} from '@pkg/main/filesApp/FilesAppChatRelay';
import { FilesAppFilesService } from '@pkg/main/filesApp/FilesAppFilesService';
import { FilesAppPathPolicy } from '@pkg/main/filesApp/FilesAppPathPolicy';
import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
import { FilesAppScopeIdResolver } from '@pkg/main/filesApp/FilesAppScopeIdResolver';
import { FilesAppSessionRegistry } from '@pkg/main/filesApp/FilesAppSessionRegistry';
import { FilesAppTeardownBus, getFilesAppTeardownBus } from '@pkg/main/filesApp/FilesAppTeardownBus';
import type { SullaFilesIpcApi } from '@pkg/main/SullaFilesIpcSupport';
import type {
  FilesAppChatEvent,
  FilesAppFileChangedEvent,
  FilesAppSessionRevokedEvent,
} from '@pkg/shared/filesAppBridge';

const VALID_MANIFEST_YAML = `version: 1
name: Goal Journal
description: Morning report and check-in funnel
entry: morning-report.html
pages:
  - checkin.html
files:
  enabled: true
  read:
    - .json
  write:
    - .json
  maxFileBytes: 1048576
chat:
  enabled: true
  agentId: goal-coach
  allowedThreadKeys:
    - morning-report
    - checkin
  maxTurnsPerMinute: 6
  maxMessageBytes: 32768
`;

const MODIFIED_MANIFEST_YAML = VALID_MANIFEST_YAML
  .replace('Morning report and check-in funnel', 'Updated description live edit')
  .replace('maxTurnsPerMinute: 6', 'maxTurnsPerMinute: 8');

interface MockRepoState {
  authority:     string | null;
  manifestYaml:  string | null;
  files:         { id: string; collection_id: string; path: string; size?: number; current_version_id?: string }[];
  fileContents:  Record<string, string>;
  agentEnabled:  boolean;
}

describe('FilesAppTeardownBus & FilesAppBridgeService', () => {
  afterEach(() => {
    getFilesAppTeardownBus().clear();
  });

  function createHarness(initial: Partial<MockRepoState> = {}) {
    const state: MockRepoState = {
      authority:    'acct_alpha',
      manifestYaml: VALID_MANIFEST_YAML,
      files:        [
        { id: 'f_manifest', collection_id: 'col_home', path: 'Projects/goal-journal/_sulla-app.yaml', size: 350, current_version_id: '11111111-1111-4111-8111-111111111111' },
        { id: 'f_morning', collection_id: 'col_home', path: 'Projects/goal-journal/morning-report.html', size: 120 },
        { id: 'f_checkin', collection_id: 'col_home', path: 'Projects/goal-journal/checkin.html', size: 120 },
        { id: 'f_unlisted', collection_id: 'col_home', path: 'Projects/goal-journal/unlisted.html', size: 120 },
        { id: 'f_goals', collection_id: 'col_home', path: 'Projects/goal-journal/goals.json', size: 20, current_version_id: '22222222-2222-4222-8222-222222222222' },
        { id: 'f_root_html', collection_id: 'col_home', path: 'index.html', size: 40 },
        { id: 'f_usecase', collection_id: 'col_home', path: 'Use Cases/agents/page.html', size: 40 },
      ],
      fileContents: {
        f_goals: '{"day":1}',
      },
      agentEnabled: true,
      ...initial,
    };

    const api = {
      json: vi.fn(async (endpoint: string) => {
        const match = /^\/v1\/files\/([^/?]+)/.exec(endpoint);

        if (match) {
          const id = decodeURIComponent(match[1]);
          const found = state.files.find((f) => f.id === id);

          if (!found) {
            throw new Error('Not found');
          }

          return found;
        }

        return {};
      }),
      listingRequest: vi.fn(async (url: string) => {
        const parsed = new URL(url, 'http://localhost');
        const col = parsed.searchParams.get('collectionId');
        const folder = parsed.searchParams.get('path') ?? '';
        const matching = state.files.filter((f) => {
          if (f.collection_id !== col) return false;
          if (f.id === 'f_manifest' && state.manifestYaml === null) return false;
          const dir = path.posix.dirname(f.path);
          const normDir = dir === '.' ? '' : dir;

          return normDir === folder || (folder !== '' && f.path.startsWith(`${ folder }/`));
        });

        return new Response(JSON.stringify(matching), { status: 200 });
      }),
      client: {
        stream: vi.fn(async (endpoint: string) => {
          const match = /^\/v1\/files\/([^/?]+)\/preview/.exec(endpoint);
          const id = match ? decodeURIComponent(match[1]) : '';

          if (id === 'f_manifest') {
            if (state.manifestYaml === null) {
              return new Response(null, { status: 404 });
            }

            return new Response(state.manifestYaml, { status: 200 });
          }

          const content = state.fileContents[id];

          if (content === undefined) {
            return new Response(null, { status: 404 });
          }

          return new Response(content, { status: 200 });
        }),
        request: vi.fn(async () => new Response(JSON.stringify({ versionId: '33333333-3333-4333-8333-333333333333' }), { status: 200 })),
        currentAuthorityId: vi.fn(async () => state.authority ?? ''),
      },
    } as unknown as SullaFilesIpcApi;

    const previewTokens = new FilesPreviewTokenRegistry();
    const pathPolicy = new FilesAppPathPolicy();
    const scopeIdResolver = new FilesAppScopeIdResolver(pathPolicy);
    const sessions = new FilesAppSessionRegistry();
    const rateLimiter = new FilesAppRateLimiter();
    const stopWatchSpy = vi.fn();
    const startWatchSpy = vi.fn();
    const filesService = new FilesAppFilesService(
      api,
      pathPolicy,
      rateLimiter,
      () => ({ start: startWatchSpy, stop: stopWatchSpy }),
    );
    const wsSent: Record<string, unknown>[] = [];
    const ws: FilesAppChatWsPort = {
      connect:   vi.fn(),
      send:      vi.fn((_ch, payload) => { wsSent.push(payload); }),
      onMessage: vi.fn(() => () => undefined),
    };
    const agentLookup: FilesAppAgentLookupPort = {
      findBySlug: vi.fn(async (slug: string) => (slug === 'goal-coach' && state.agentEnabled ? { slug, enabled: true } : null)),
    };
    const sleepHold: FilesAppSleepHoldPort = { acquire: vi.fn(), release: vi.fn() };
    const chatRelay = new FilesAppChatRelay({
      ws,
      agentLookup,
      historyStore: { loadThreadMessages: vi.fn(async () => []) },
      rateLimiter,
      sleepHold,
    });

    const revokedEvents: { ownerId: number; event: FilesAppSessionRevokedEvent }[] = [];
    const fileEvents: { ownerId: number; event: FilesAppFileChangedEvent }[] = [];
    const chatEvents: { ownerId: number; event: FilesAppChatEvent }[] = [];

    const eventSink: FilesAppBridgeEventSink = {
      onSessionRevoked: (ownerId, event) => revokedEvents.push({ ownerId, event }),
      onFileChanged:    (ownerId, event) => fileEvents.push({ ownerId, event }),
      onChatEvent:      (ownerId, event) => chatEvents.push({ ownerId, event }),
    };

    const bridge = new FilesAppBridgeService({
      api,
      previewTokens,
      pathPolicy,
      scopeIdResolver,
      sessions,
      rateLimiter,
      filesService,
      chatRelay,
      authorityProvider: async () => state.authority ?? '',
      ...eventSink,
    });

    return {
      state,
      bridge,
      previewTokens,
      scopeIdResolver,
      sessions,
      rateLimiter,
      filesService,
      chatRelay,
      wsSent,
      startWatchSpy,
      stopWatchSpy,
      revokedEvents,
      fileEvents,
      chatEvents,
    };
  }

  // Story: Vault lock and cloud sign-out broadcast through FilesAppTeardownBus and normalize vault-locked to authority-changed
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S4)
  // Catches: throwing teardown listener blocking other listeners, or vault-locked failing to map to authority-changed
  it('maps vault-locked to authority-changed and isolates listener exceptions in FilesAppTeardownBus', () => {
    const bus = new FilesAppTeardownBus();
    const received: string[] = [];

    expect(FilesAppTeardownBus.toSessionRevokeReason('vault-locked')).toBe('authority-changed');
    expect(FilesAppTeardownBus.toSessionRevokeReason('authority-changed')).toBe('authority-changed');
    expect(FilesAppTeardownBus.toSessionRevokeReason('closed')).toBe('closed');
    expect(FilesAppTeardownBus.toSessionRevokeReason('shutdown')).toBe('shutdown');

    bus.subscribe(() => {
      throw new Error('observer crash');
    });
    const unsub = bus.subscribe((reason) => received.push(reason));

    bus.emit('vault-locked');
    bus.emit('authority-changed');
    unsub();
    bus.emit('shutdown');

    expect(received).toEqual(['vault-locked', 'authority-changed']);
  });

  // Story: Inspecting an HTML file reports valid manifest, allowed pages, agent availability, and rejects collection-root or Use Cases folders with no permission state
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S1, A6)
  // Catches: allowing apps in collection root or Use Cases, misreporting pageAllowed/agentAvailable, or ignoring invalid/missing manifests
  it('inspects valid, invalid, missing, and disallowed-root HTML files accurately', async () => {
    const h = createHarness();

    // Collection root HTML is rejected with rootFolderRejectedReason.
    const rootRes = await h.bridge.inspect({ fileId: 'f_root_html' });

    expect(rootRes).toMatchObject({
      ok:   true,
      data: { hasManifest: false, valid: false, pageAllowed: false },
    });
    expect(rootRes.ok && rootRes.data.rootFolderRejectedReason).toBeTruthy();

    // Use Cases folder is rejected.
    const useCaseRes = await h.bridge.inspect({ fileId: 'f_usecase' });

    expect(useCaseRes.ok && useCaseRes.data.rootFolderRejectedReason).toMatch(/Use Cases/i);

    // Valid manifest + available agent + allowed page.
    const validRes = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(validRes).toMatchObject({
      ok:   true,
      data: {
        hasManifest:    true,
        valid:          true,
        collectionId:   'col_home',
        rootFolder:     'Projects/goal-journal',
        requestedPage:  'morning-report.html',
        pageAllowed:    true,
        agentAvailable: true,
      },
    });

    // Unlisted HTML in the same folder has pageAllowed: false.
    const unlistedRes = await h.bridge.inspect({ fileId: 'f_unlisted' });

    expect(unlistedRes).toMatchObject({
      ok:   true,
      data: { hasManifest: true, valid: true, pageAllowed: false },
    });

    // Unavailable agent surfaces agentAvailable: false + reason.
    h.state.agentEnabled = false;
    const noAgent = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(noAgent).toMatchObject({
      ok:   true,
      data: { hasManifest: true, valid: true, agentAvailable: false },
    });
    expect(noAgent.ok && noAgent.data.agentUnavailableReason).toBeTruthy();

    // Invalid manifest YAML surfaces validationError.
    h.state.manifestYaml = 'version: 99\nname: bad\n';
    const invalidRes = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(invalidRes).toMatchObject({
      ok:   true,
      data: { hasManifest: true, valid: false },
    });
    expect(invalidRes.ok && invalidRes.data.validationError).toBeTruthy();

    // Missing manifest surfaces hasManifest: false.
    h.state.manifestYaml = null;
    const missingRes = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(missingRes).toMatchObject({
      ok:   true,
      data: { hasManifest: false, valid: false },
    });

    // Upstream FilesApiError HTTP statuses map accurately (404 -> NOT_FOUND, 403 -> FORBIDDEN, 413 -> TOO_LARGE).
    const apiJsonMock = (h.bridge as unknown as { api: { json: ReturnType<typeof vi.fn> } }).api.json;

    apiJsonMock.mockRejectedValueOnce(new FilesApiError('missing', 404));
    await expect(h.bridge.inspect({ fileId: 'f_404' })).resolves.toMatchObject({ ok: false, code: 'NOT_FOUND' });

    apiJsonMock.mockRejectedValueOnce(new FilesApiError('denied', 403));
    await expect(h.bridge.inspect({ fileId: 'f_403' })).resolves.toMatchObject({ ok: false, code: 'FORBIDDEN' });

    apiJsonMock.mockRejectedValueOnce(new FilesApiError('huge', 413));
    await expect(h.bridge.inspect({ fileId: 'f_413' })).resolves.toMatchObject({ ok: false, code: 'TOO_LARGE' });
  });

  // Story: Opening a valid interactive Files App succeeds immediately on first open without any prior approval, preserves deterministic SHA-256 scopeId for chat history, and reloads seamlessly after live _sulla-app.yaml edits
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md & ACCEPTANCE-files-app-permissions.md (S1, S2, S3, A1, A2, A3)
  // Catches: first-open session blocked for missing approval, live manifest edits blocked for hash mismatch, scopeId drift breaking chat history, leaked tokens on navigation, or cross-window session hijacking
  it('opens sessions immediately without prior approval, preserves deterministic scopeId across live _sulla-app.yaml edits, and enforces page allowlist and cross-window isolation', async () => {
    const h = createHarness();
    const expectedScopeId = createHash('sha256')
      .update('acct_alpha\0col_home\0Projects/goal-journal')
      .digest('hex')
      .slice(0, 16);

    // S1 · First open succeeds immediately with zero approval step and emits exact SHA-256 scopeId.
    const sess1 = await h.bridge.openSession({
      collectionId: 'col_home',
      rootFolder:   'Projects/goal-journal',
      page:         'morning-report.html?day=1#top',
    }, 101);

    expect(sess1.ok).toBe(true);
    if (!sess1.ok) return;
    expect(sess1.data.scopeId).toBe(expectedScopeId);
    expect(sess1.data.activePage).toBe('morning-report.html');
    expect(sess1.data.previewUrl).toMatch(/^sulla-files-preview:\/\/[A-Za-z0-9-]+\/morning-report\.html\?day=1#top$/);
    expect(sess1.data.query).toBe('?day=1');
    expect(sess1.data.hash).toBe('#top');

    const token1 = new URL(sess1.data.previewUrl).hostname;

    expect(h.previewTokens.resolve(token1)?.filesApp).toBe(true);

    // Disallowed sibling page fails with PATH_DENIED.
    await expect(h.bridge.openSession({
      collectionId: 'col_home',
      rootFolder:   'Projects/goal-journal',
      page:         'unlisted.html',
    }, 101)).resolves.toMatchObject({ ok: false, code: 'PATH_DENIED' });

    // Cross-window read and close are rejected (ownerWebContentsId isolation).
    await expect(h.bridge.readFile({ sessionId: sess1.data.sessionId, path: 'goals.json' }, 202)).resolves.toMatchObject({
      ok:   false,
      code: 'SESSION_EXPIRED',
    });
    expect(h.bridge.closeSession({ sessionId: sess1.data.sessionId }, 202)).toEqual({ ok: true, data: { closed: false } });

    // Owning window can read files, start watch, and send chat immediately on first open; chat routes to files-app:<scopeId>:<threadKey>.
    const readRes = await h.bridge.readFile({ sessionId: sess1.data.sessionId, path: 'goals.json' }, 101);

    expect(readRes).toMatchObject({ ok: true, data: { path: 'goals.json', content: '{"day":1}' } });
    await expect(h.bridge.startWatch({ sessionId: sess1.data.sessionId }, 101)).resolves.toEqual({ ok: true, data: { watching: true } });

    const chatRes = await h.bridge.sendChat({ sessionId: sess1.data.sessionId, threadKey: 'checkin', text: 'ready' }, 101);

    expect(chatRes).toMatchObject({
      ok:   true,
      data: {
        threadKey: 'checkin',
        threadId:  `files-app:${ expectedScopeId }:checkin`,
      },
    });

    // Multi-page navigation with previousSessionId atomically closes sess1 (revoking token1, stopping watch, aborting chat).
    const sess2 = await h.bridge.openSession({
      collectionId:      'col_home',
      rootFolder:        'Projects/goal-journal',
      page:              'checkin.html',
      previousSessionId: sess1.data.sessionId,
    }, 101);

    expect(sess2.ok).toBe(true);
    if (!sess2.ok) return;
    expect(sess2.data.scopeId).toBe(expectedScopeId);
    expect(h.sessions.getOwned(sess1.data.sessionId, 101)).toBeNull();
    expect(h.previewTokens.resolve(token1)).toBeUndefined();
    expect(h.stopWatchSpy).toHaveBeenCalledTimes(1);
    expect(h.wsSent.some((p) => p.type === 'stop_run')).toBe(true);

    // S2 · Editing _sulla-app.yaml live and reopening immediately succeeds with updated manifest, new manifestSha256, and identical scopeId.
    h.state.manifestYaml = MODIFIED_MANIFEST_YAML;
    const reopened = await h.bridge.openSession({
      fileId:            'f_morning',
      previousSessionId: sess2.data.sessionId,
    }, 101);

    expect(reopened.ok).toBe(true);
    if (!reopened.ok) return;
    expect(reopened.data.scopeId).toBe(expectedScopeId);
    expect(reopened.data.manifest.description).toBe('Updated description live edit');
    expect(reopened.data.manifest.chat.maxTurnsPerMinute).toBe(8);
    expect(reopened.data.manifestSha256).not.toBe(sess1.data.manifestSha256);

    // Existing chat history remains accessible under the unchanged deterministic scopeId after manifest edit.
    const histAfterEdit = await h.bridge.chatHistory({ sessionId: reopened.data.sessionId, threadKey: 'checkin' }, 101);

    expect(histAfterEdit).toMatchObject({
      ok:   true,
      data: {
        threadKey: 'checkin',
        threadId:  `files-app:${ expectedScopeId }:checkin`,
      },
    });

    h.bridge.dispose();
  });

  // Story: Authority changes, vault locks, shutdown, and WebContents teardown immediately revoke affected sessions, clear live chat buffers on teardownAll, and prevent further RPCs
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S4)
  // Catches: sessions surviving account switch, cloud sign-out, vault lock, or window close, or chat buffers leaking across teardownAll
  it('revokes sessions on authority change, vault-locked teardownAll, and per-WebContents teardown, and clears buffers on teardownAll', async () => {
    const h = createHarness();
    const clearAllSpy = vi.spyOn(h.chatRelay, 'clearAllBuffers');

    const sessWin1 = await h.bridge.openSession({ fileId: 'f_morning' }, 101);
    const sessWin2 = await h.bridge.openSession({ fileId: 'f_checkin' }, 202);

    expect(sessWin1.ok && sessWin2.ok).toBe(true);
    if (!sessWin1.ok || !sessWin2.ok) return;

    // WebContents 101 teardown only affects window 101; window 202 remains live.
    h.bridge.teardownWebContents(101, 'closed');
    expect(h.sessions.getOwned(sessWin1.data.sessionId, 101)).toBeNull();
    expect(h.sessions.getOwned(sessWin2.data.sessionId, 202)).not.toBeNull();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sessWin1.data.sessionId, reason: 'closed' },
    });

    // Switching authority causes the next RPC on window 202 to fail with AUTHORITY_CHANGED and revoke the session.
    h.state.authority = 'acct_beta';
    const switchedRead = await h.bridge.readFile({ sessionId: sessWin2.data.sessionId, path: 'goals.json' }, 202);

    expect(switchedRead).toMatchObject({ ok: false, code: 'AUTHORITY_CHANGED' });
    expect(h.sessions.getOwned(sessWin2.data.sessionId, 202)).toBeNull();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 202,
      event:   { sessionId: sessWin2.data.sessionId, reason: 'authority-changed' },
    });

    // Vault lock teardownAll('vault-locked') revokes all active sessions, clears buffers, and emits mapped 'authority-changed' reason.
    h.state.authority = 'acct_alpha';
    const sessWin3 = await h.bridge.openSession({ fileId: 'f_morning' }, 303);

    expect(sessWin3.ok).toBe(true);
    if (!sessWin3.ok) return;
    const token3 = new URL(sessWin3.data.previewUrl).hostname;

    h.bridge.teardownAll('vault-locked');
    expect(h.previewTokens.resolve(token3)).toBeUndefined();
    expect(clearAllSpy).toHaveBeenCalledTimes(1);
    expect(h.revokedEvents).toContainEqual({
      ownerId: 303,
      event:   { sessionId: sessWin3.data.sessionId, reason: 'authority-changed' },
    });

    h.bridge.dispose();
  });

  // Story: Closing a session while startWatch() awaits authority verification never leaks a live file watcher
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 & 3 async close race in startWatch, MUST-4)
  // Catches: file watcher started for a session that was closed during await resolveAuthorityId()
  it('prevents watcher leaks in startWatch when session is closed while awaiting resolveAuthorityId()', async () => {
    const h = createHarness();
    const sess = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(sess.ok).toBe(true);
    if (!sess.ok) return;

    // Suspend the next resolveAuthorityId() inside startWatch().
    let releaseAuthority!: (value: string) => void;
    const bridgeInternals = h.bridge as unknown as { authorityProvider: () => Promise<string> };

    bridgeInternals.authorityProvider = () => new Promise<string>((resolve) => {
      releaseAuthority = resolve;
    });

    const watchPromise = h.bridge.startWatch({ sessionId: sess.data.sessionId }, 101);

    // Close the session while resolveAuthorityId() is still pending.
    h.bridge.closeSession({ sessionId: sess.data.sessionId }, 101);
    releaseAuthority('acct_alpha');

    await expect(watchPromise).resolves.toMatchObject({
      ok:   false,
      code: 'SESSION_EXPIRED',
    });
    expect(h.startWatchSpy).not.toHaveBeenCalled();

    h.bridge.dispose();
  });
});
