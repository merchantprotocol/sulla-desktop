// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
import { FilesAppGrantStore } from '@pkg/main/filesApp/FilesAppGrantStore';
import { FilesAppPathPolicy } from '@pkg/main/filesApp/FilesAppPathPolicy';
import { FilesAppRateLimiter } from '@pkg/main/filesApp/FilesAppRateLimiter';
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

const MODIFIED_MANIFEST_YAML = VALID_MANIFEST_YAML.replace('maxTurnsPerMinute: 6', 'maxTurnsPerMinute: 8');

interface MockRepoState {
  authority:     string | null;
  manifestYaml:  string | null;
  files:         { id: string; collection_id: string; path: string; size?: number; current_version_id?: string }[];
  fileContents:  Record<string, string>;
  agentEnabled:  boolean;
}

describe('FilesAppTeardownBus & FilesAppBridgeService', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'files-app-bridge-svc-'));
  });

  afterEach(() => {
    getFilesAppTeardownBus().clear();
    fs.rmSync(tempDir, { recursive: true, force: true });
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
    const grantStore = new FilesAppGrantStore(path.join(tempDir, 'grants.json'));
    const sessions = new FilesAppSessionRegistry();
    const rateLimiter = new FilesAppRateLimiter();
    const stopWatchSpy = vi.fn();
    const startWatchSpy = vi.fn();
    const filesService = new FilesAppFilesService(
      api,
      new FilesAppPathPolicy(),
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
      grantStore,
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
      grantStore,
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
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 teardown bus)
  // Catches: throwing teardown listener blocking other listeners, or vault-locked failing to map to authority-changed
  it('maps vault-locked to authority-changed and isolates listener exceptions in FilesAppTeardownBus', () => {
    const bus = new FilesAppTeardownBus();
    const received: string[] = [];

    expect(FilesAppTeardownBus.toSessionRevokeReason('vault-locked')).toBe('authority-changed');
    expect(FilesAppTeardownBus.toSessionRevokeReason('authority-changed')).toBe('authority-changed');
    expect(FilesAppTeardownBus.toSessionRevokeReason('revoked')).toBe('revoked');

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

  // Story: Inspecting an HTML file reports valid manifest, allowed pages, agent availability, and rejects collection-root or Use Cases folders
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 manifest inspect)
  // Catches: granting apps in collection root or Use Cases, misreporting pageAllowed/agentAvailable, or ignoring invalid/missing manifests
  it('inspects valid, invalid, missing, and disallowed-root HTML files accurately', async () => {
    const h = createHarness();

    // Collection root HTML is rejected with rootFolderRejectedReason.
    const rootRes = await h.bridge.inspect({ fileId: 'f_root_html' });

    expect(rootRes).toMatchObject({
      ok:   true,
      data: { hasManifest: false, valid: false, pageAllowed: false, grantStatus: 'none' },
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
        grantStatus:    'none',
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
      data: { hasManifest: true, valid: false, grantStatus: 'none' },
    });
    expect(invalidRes.ok && invalidRes.data.validationError).toBeTruthy();

    // Missing manifest surfaces hasManifest: false.
    h.state.manifestYaml = null;
    const missingRes = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(missingRes).toMatchObject({
      ok:   true,
      data: { hasManifest: false, valid: false, grantStatus: 'none' },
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

  // Story: Users grant, navigate across allowed pages with atomic previousSessionId handoff, and revoke apps with instant token/watch/chat teardown
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Stories 2 & 5 full grant/session/revoke lifecycle)
  // Catches: opening ungranted sessions, stale hash grant acceptance, leaked preview tokens on navigation/revoke, or cross-window session hijacking
  it('enforces hash-pinned grant/deny/revoke, atomic page navigation, cross-window isolation, and manifest-change invalidation', async () => {
    const h = createHarness();

    const inspected = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(inspected.ok).toBe(true);
    if (!inspected.ok || !inspected.data.manifestSha256) return;
    const sha = inspected.data.manifestSha256;

    // Opening before grant fails with NOT_GRANTED.
    await expect(h.bridge.openSession({ fileId: 'f_morning' }, 101)).resolves.toMatchObject({
      ok:   false,
      code: 'NOT_GRANTED',
    });

    // Granting with a mismatched manifestSha256 fails with MANIFEST_CHANGED.
    await expect(h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: 'f'.repeat(64),
    })).resolves.toMatchObject({ ok: false, code: 'MANIFEST_CHANGED' });

    // Grant with matching SHA succeeds.
    const granted = await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: sha,
    });

    expect(granted.ok).toBe(true);

    // Open session on morning-report.html?day=1#top for WebContents 101.
    const sess1 = await h.bridge.openSession({
      collectionId: 'col_home',
      rootFolder:   'Projects/goal-journal',
      page:         'morning-report.html?day=1#top',
    }, 101);

    expect(sess1.ok).toBe(true);
    if (!sess1.ok) return;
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

    // Owning window can read files, start watch, and send chat.
    const readRes = await h.bridge.readFile({ sessionId: sess1.data.sessionId, path: 'goals.json' }, 101);

    expect(readRes).toMatchObject({ ok: true, data: { path: 'goals.json', content: '{"day":1}' } });
    await expect(h.bridge.startWatch({ sessionId: sess1.data.sessionId }, 101)).resolves.toEqual({ ok: true, data: { watching: true } });
    await expect(h.bridge.sendChat({ sessionId: sess1.data.sessionId, threadKey: 'checkin', text: 'ready' }, 101)).resolves.toMatchObject({ ok: true });

    // Multi-page navigation with previousSessionId atomically closes sess1 (revoking token1, stopping watch, aborting chat).
    const sess2 = await h.bridge.openSession({
      collectionId:      'col_home',
      rootFolder:        'Projects/goal-journal',
      page:              'checkin.html',
      previousSessionId: sess1.data.sessionId,
    }, 101);

    expect(sess2.ok).toBe(true);
    if (!sess2.ok) return;
    expect(h.sessions.getOwned(sess1.data.sessionId, 101)).toBeNull();
    expect(h.previewTokens.resolve(token1)).toBeUndefined();
    expect(h.stopWatchSpy).toHaveBeenCalledTimes(1);
    expect(h.wsSent.some((p) => p.type === 'stop_run')).toBe(true);

    // Modifying manifest invalidates the grant and revokes active sessions on next openSession with reason 'manifest-changed'.
    h.state.manifestYaml = MODIFIED_MANIFEST_YAML;
    const reopened = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(reopened).toMatchObject({ ok: false, code: 'MANIFEST_CHANGED' });
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sess2.data.sessionId, reason: 'manifest-changed' },
    });

    // Re-grant modified manifest, open a session, and revoke(): instantly invalidates session + token + emits 'revoked'.
    const reInspected = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(reInspected.ok && reInspected.data.grantStatus).toBe('manifest-changed');
    if (!reInspected.ok || !reInspected.data.manifestSha256) return;
    await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: reInspected.data.manifestSha256,
    });
    const sess3 = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(sess3.ok).toBe(true);
    if (!sess3.ok) return;
    const token3 = new URL(sess3.data.previewUrl).hostname;

    const revRes = await h.bridge.revoke({ collectionId: 'col_home', rootFolder: 'Projects/goal-journal' });

    expect(revRes).toEqual({ ok: true, data: { revoked: true } });
    expect(h.previewTokens.resolve(token3)).toBeUndefined();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sess3.data.sessionId, reason: 'revoked' },
    });

    // deny() after a grant revokes active sessions and blocks opening new sessions with NOT_GRANTED.
    await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: reInspected.data.manifestSha256,
    });
    const sess4 = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(sess4.ok).toBe(true);
    if (!sess4.ok) return;
    const denyRes = await h.bridge.deny({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: reInspected.data.manifestSha256,
    });

    expect(denyRes.ok && denyRes.data.decision).toBe('deny');
    expect(h.sessions.getOwned(sess4.data.sessionId, 101)).toBeNull();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sess4.data.sessionId, reason: 'revoked' },
    });
    await expect(h.bridge.openSession({ fileId: 'f_morning' }, 101)).resolves.toMatchObject({
      ok:   false,
      code: 'NOT_GRANTED',
    });
  });

  // Story: Authority changes, vault locks, and WebContents teardown immediately revoke affected sessions and prevent further RPCs
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 authority & teardown safety)
  // Catches: sessions surviving account switch, cloud sign-out, vault lock, or window close
  it('revokes sessions on authority change, vault-locked teardownAll, and per-WebContents teardown', async () => {
    const h = createHarness();
    const inspected = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(inspected.ok).toBe(true);
    if (!inspected.ok || !inspected.data.manifestSha256) return;
    await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected.data.manifestSha256,
    });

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

    // Vault lock teardownAll('vault-locked') revokes all active sessions and emits mapped 'authority-changed' reason.
    h.state.authority = 'acct_alpha';
    const sessWin3 = await h.bridge.openSession({ fileId: 'f_morning' }, 303);

    expect(sessWin3.ok).toBe(true);
    if (!sessWin3.ok) return;
    const token3 = new URL(sessWin3.data.previewUrl).hostname;

    h.bridge.teardownAll('vault-locked');
    expect(h.previewTokens.resolve(token3)).toBeUndefined();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 303,
      event:   { sessionId: sessWin3.data.sessionId, reason: 'authority-changed' },
    });

    h.bridge.dispose();
  });

  // Story: Re-approving a modified manifest immediately revokes stale sessions with manifest-changed, resets rate limits, and clears cached chat buffers; owned-session RPCs also fail closed if the stored grant is no longer granted
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 manifest re-approval & live grant check, MUST-3 & SHOULD-1)
  // Catches: stale sessions staying live after manifest re-approval, rate limiters or chat buffers surviving manifest change/revoke/deny/teardownAll, or RPCs continuing after an out-of-band grant revocation
  it('revokes stale sessions and clears chat buffers on manifest re-approval, enforces live grant status in resolveOwnedSession, and clears buffers on revoke/deny/teardownAll', async () => {
    const h = createHarness();
    const clearGrantSpy = vi.spyOn(h.chatRelay, 'clearGrantBuffers');
    const clearAllSpy = vi.spyOn(h.chatRelay, 'clearAllBuffers');
    const resetGrantSpy = vi.spyOn(h.rateLimiter, 'resetGrant');

    const inspected1 = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(inspected1.ok).toBe(true);
    if (!inspected1.ok || !inspected1.data.manifestSha256) return;

    const grant1 = await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected1.data.manifestSha256,
    });

    expect(grant1.ok).toBe(true);
    if (!grant1.ok) return;

    const sessOld = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(sessOld.ok).toBe(true);
    if (!sessOld.ok) return;
    const oldToken = new URL(sessOld.data.previewUrl).hostname;

    await h.bridge.sendChat({ sessionId: sessOld.data.sessionId, threadKey: 'checkin', text: 'before manifest change' }, 101);

    // Manifest changes on disk; user re-approves directly with the new SHA while sessOld is still open.
    h.state.manifestYaml = MODIFIED_MANIFEST_YAML;
    const inspected2 = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(inspected2.ok).toBe(true);
    if (!inspected2.ok || !inspected2.data.manifestSha256) return;

    const grant2 = await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected2.data.manifestSha256,
    });

    expect(grant2.ok).toBe(true);
    expect(h.sessions.getOwned(sessOld.data.sessionId, 101)).toBeNull();
    expect(h.previewTokens.resolve(oldToken)).toBeUndefined();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sessOld.data.sessionId, reason: 'manifest-changed' },
    });
    expect(resetGrantSpy).toHaveBeenCalledWith(grant1.data.grantId);
    expect(clearGrantSpy).toHaveBeenCalledWith(grant1.data.grantId);

    // Opening a new session sees an empty live chat buffer (cleared by manifest-changed allow).
    const sessNew = await h.bridge.openSession({ fileId: 'f_morning' }, 101);

    expect(sessNew.ok).toBe(true);
    if (!sessNew.ok) return;
    const histAfterReapprove = await h.bridge.chatHistory({ sessionId: sessNew.data.sessionId, threadKey: 'checkin' }, 101);

    expect(histAfterReapprove.ok && histAfterReapprove.data.messages).toEqual([]);

    // Out-of-band grant revocation in grantStore causes resolveOwnedSession to fail closed with SESSION_EXPIRED and revoke the session.
    h.grantStore.revoke('acct_alpha', 'col_home', 'Projects/goal-journal');
    const readAfterOutOfBandRevoke = await h.bridge.readFile({ sessionId: sessNew.data.sessionId, path: 'goals.json' }, 101);

    expect(readAfterOutOfBandRevoke).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(h.sessions.getOwned(sessNew.data.sessionId, 101)).toBeNull();
    expect(h.revokedEvents).toContainEqual({
      ownerId: 101,
      event:   { sessionId: sessNew.data.sessionId, reason: 'revoked' },
    });

    // Re-grant, verify deny(), revoke(), and teardownAll() all clear chat buffers (SHOULD-1).
    await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected2.data.manifestSha256,
    });
    clearGrantSpy.mockClear();
    await h.bridge.deny({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected2.data.manifestSha256,
    });
    expect(clearGrantSpy).toHaveBeenCalledWith(grant1.data.grantId);

    clearGrantSpy.mockClear();
    await h.bridge.revoke({ collectionId: 'col_home', rootFolder: 'Projects/goal-journal' });
    expect(clearGrantSpy).toHaveBeenCalledWith(grant1.data.grantId);

    h.bridge.teardownAll('shutdown');
    expect(clearAllSpy).toHaveBeenCalledTimes(1);

    h.bridge.dispose();
  });

  // Story: Revoking or closing a session while startWatch() awaits authority verification never leaks a live file watcher
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 & 3 async revocation race in startWatch, MUST-4)
  // Catches: file watcher started for a session that was closed/revoked during await resolveAuthorityId()
  it('prevents watcher leaks in startWatch when session is closed while awaiting resolveAuthorityId()', async () => {
    const h = createHarness();
    const inspected = await h.bridge.inspect({ fileId: 'f_morning' });

    expect(inspected.ok).toBe(true);
    if (!inspected.ok || !inspected.data.manifestSha256) return;

    await h.bridge.grant({
      collectionId:   'col_home',
      rootFolder:     'Projects/goal-journal',
      manifestSha256: inspected.data.manifestSha256,
    });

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
