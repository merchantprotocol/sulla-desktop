// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  FilesAppGrantStore,
  FilesAppManifestParser,
  FilesAppPathPolicy,
  FilesAppRateLimiter,
  FilesAppSessionRegistry,
  type FilesAppCreateSessionInput,
} from '@pkg/main/filesApp';
import {
  FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS,
  type FilesAppManifest,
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

function makeSessionInput(overrides: Partial<FilesAppCreateSessionInput> = {}): FilesAppCreateSessionInput {
  return {
    ownerWebContentsId: 101,
    authorityId:        'acct_alpha',
    grantId:            'grant_goal_journal',
    collectionId:       'col_home',
    rootFolder:         'Projects/goal-journal',
    manifestSha256:     'a'.repeat(64),
    manifest:           makeManifest(),
    activePage:         'morning-report.html',
    resolvedFileId:     'file_morning_1',
    previewToken:       'tok_morning_1',
    ...overrides,
  };
}

describe('FilesAppSessionRegistry', () => {
  // Story: Bridge sessions enforce strict ownerWebContentsId binding so another window or tab can never hijack an active session
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A session ownership)
  // Catches: cross-window or cross-tab IPC calls reading or mutating another view's Files App session
  it('binds sessions to ownerWebContentsId, issues unique nonces, and indexes active previewTokens', () => {
    let nowMs = 1_765_100_000_000;
    const registry = new FilesAppSessionRegistry(() => nowMs);

    const first = registry.create(makeSessionInput({ ownerWebContentsId: 101, previewToken: 'tok_1' }));
    nowMs += 500;
    const second = registry.create(makeSessionInput({
      ownerWebContentsId: 202,
      activePage:         'checkin.html',
      resolvedFileId:     'file_checkin_1',
      previewToken:       'tok_2',
    }));

    expect(first.sessionId).not.toBe(second.sessionId);
    expect(first.nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(second.nonce).toMatch(/^[a-f0-9]{64}$/);
    expect(first.nonce).not.toBe(second.nonce);
    expect(first.createdAt).toBe(1_765_100_000_000);

    // Owner lookup succeeds; cross-window lookup is denied.
    expect(registry.getOwned(first.sessionId, 101)).toBe(first);
    expect(registry.getOwned(first.sessionId, 202)).toBeNull();
    expect(registry.getOwned('non-existent', 101)).toBeNull();

    // Preview token resolves to active session and rejects duplicate or empty tokens.
    expect(registry.getByPreviewToken('tok_1')).toBe(first);
    expect(registry.getByPreviewToken('tok_missing')).toBeNull();
    expect(() => registry.create(makeSessionInput({ previewToken: '' }))).toThrow();
    expect(() => registry.create(makeSessionInput({ ownerWebContentsId: 303, previewToken: 'tok_1' }))).toThrow();
  });

  // Story: Per-WebContents session cap prevents unbounded session leaks and frees capacity as soon as a session closes
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A session bounds)
  // Catches: runaway session creation exhausting main-process memory, or closed sessions failing to release their cap slot and previewToken
  it('enforces the per-WebContents session cap and releases slots and previewTokens on close', () => {
    const registry = new FilesAppSessionRegistry(() => 1_000, FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS);
    const createdIds: string[] = [];

    for (let i = 0; i < FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS; i += 1) {
      const rec = registry.create(makeSessionInput({
        ownerWebContentsId: 42,
        previewToken:       `tok_cap_${ i }`,
      }));
      createdIds.push(rec.sessionId);
    }

    expect(() => registry.create(makeSessionInput({
      ownerWebContentsId: 42,
      previewToken:       'tok_cap_overflow',
    }))).toThrow();

    // Another window still has its full quota.
    const otherWindow = registry.create(makeSessionInput({
      ownerWebContentsId: 99,
      previewToken:       'tok_other_win',
    }));
    expect(otherWindow.ownerWebContentsId).toBe(99);

    // SHOULD-3: At the per-WebContents cap, replaceSessionId belonging to another owner or unknown ID still throws,
    // while a valid owned replaceSessionId succeeds so in-app page navigation works at 16/16.
    expect(() => registry.create(makeSessionInput({
      ownerWebContentsId: 42,
      previewToken:       'tok_cap_wrong_owner_replace',
      replaceSessionId:   otherWindow.sessionId,
    }))).toThrow();
    expect(() => registry.create(makeSessionInput({
      ownerWebContentsId: 42,
      previewToken:       'tok_cap_unknown_replace',
      replaceSessionId:   'sess_does_not_exist',
    }))).toThrow();

    const atomicReplacement = registry.create(makeSessionInput({
      ownerWebContentsId: 42,
      previewToken:       'tok_cap_atomic_replace',
      replaceSessionId:   createdIds[0],
    }));

    expect(atomicReplacement.ownerWebContentsId).toBe(42);
    expect(registry.close(createdIds[0])?.sessionId).toBe(createdIds[0]);
    expect(registry.getByPreviewToken('tok_cap_0')).toBeNull();
    expect(registry.getByPreviewToken('tok_cap_atomic_replace')).toBe(atomicReplacement);
  });

  // Story: Revoking a grant, closing a tab/window, switching accounts, or locking the vault tears down matching sessions and runs every cleanup hook safely
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A instant revocation & cleanup)
  // Catches: orphaned file watchers or live bridge sessions surviving grant revocation, tab unmount, account switch, or a throwing cleanup hook
  it('runs all cleanup hooks safely on close and scoped revocations even when a hook throws or re-enters', () => {
    const registry = new FilesAppSessionRegistry();

    const s1 = registry.create(makeSessionInput({
      ownerWebContentsId: 10,
      authorityId:        'acct_a',
      collectionId:       'col_1',
      rootFolder:         'Projects/goal-journal',
      previewToken:       'tok_s1',
    }));
    const s2 = registry.create(makeSessionInput({
      ownerWebContentsId: 10,
      authorityId:        'acct_a',
      collectionId:       'col_1',
      rootFolder:         'Projects/other',
      previewToken:       'tok_s2',
    }));
    const s3 = registry.create(makeSessionInput({
      ownerWebContentsId: 20,
      authorityId:        'acct_a',
      collectionId:       'col_1',
      rootFolder:         'Projects/goal-journal',
      previewToken:       'tok_s3',
    }));
    const s4 = registry.create(makeSessionInput({
      ownerWebContentsId: 30,
      authorityId:        'acct_b',
      collectionId:       'col_1',
      rootFolder:         'Projects/goal-journal',
      previewToken:       'tok_s4',
    }));

    const events: string[] = [];

    expect(registry.addCleanup('missing', () => events.push('never'))).toBe(false);
    expect(registry.addCleanup(s1.sessionId, () => {
      events.push('s1-throws');
      throw new Error('simulated watcher teardown failure');
    })).toBe(true);
    expect(registry.addCleanup(s1.sessionId, () => {
      events.push('s1-reentrant');
      // Re-entrant close must be a safe no-op because session is already removed before cleanups execute.
      expect(registry.close(s1.sessionId)).toBeNull();
    })).toBe(true);
    expect(registry.addCleanup(s3.sessionId, () => events.push('s3-cleaned'))).toBe(true);
    expect(registry.addCleanup(s2.sessionId, () => events.push('s2-cleaned'))).toBe(true);
    expect(registry.addCleanup(s4.sessionId, () => events.push('s4-cleaned'))).toBe(true);

    // Revoking grant for (acct_a, col_1, Projects/goal-journal) tears down s1 and s3 only.
    const byGrant = registry.revokeByGrant('acct_a', 'col_1', 'Projects/goal-journal');
    expect(byGrant.map((r) => r.sessionId).sort()).toEqual([s1.sessionId, s3.sessionId].sort());
    expect(events).toEqual(['s1-throws', 's1-reentrant', 's3-cleaned']);
    expect(registry.getOwned(s1.sessionId, 10)).toBeNull();
    expect(registry.getOwned(s3.sessionId, 20)).toBeNull();
    expect(registry.getOwned(s2.sessionId, 10)).toBe(s2);
    expect(registry.getOwned(s4.sessionId, 30)).toBe(s4);

    // Closing window 10 tears down s2 only.
    const byWc = registry.revokeByWebContents(10);
    expect(byWc.map((r) => r.sessionId)).toEqual([s2.sessionId]);
    expect(events).toContain('s2-cleaned');
    expect(registry.listByWebContents(10)).toEqual([]);
    expect(registry.getOwned(s4.sessionId, 30)).toBe(s4);

    // Switching/locking authority acct_b tears down s4.
    const byAuth = registry.revokeByAuthority('acct_b');
    expect(byAuth.map((r) => r.sessionId)).toEqual([s4.sessionId]);
    expect(events).toContain('s4-cleaned');
    expect(registry.listAll()).toEqual([]);

    // Repeated close/revoke never re-fires cleanup hooks.
    const hook = vi.fn();
    const s5 = registry.create(makeSessionInput({ previewToken: 'tok_s5' }));
    registry.addCleanup(s5.sessionId, hook);
    expect(registry.revokeAll()).toHaveLength(1);
    expect(registry.close(s5.sessionId)).toBeNull();
    expect(hook).toHaveBeenCalledTimes(1);
  });

  describe('Story 1 core modules end-to-end trust, multi-page, and revocation lifecycle', () => {
    let tempDir: string;

    beforeEach(() => {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-files-app-e2e-core-'));
    });

    afterEach(() => {
      fs.rmSync(tempDir, { recursive: true, force: true });
    });

    // Story: Goal Journal Morning Report and Check-In Funnel share one grant and folder storage, and revoking the grant immediately invalidates trust, active sessions, and in-flight locks
    // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcomes #1-#4 & Epic A)
    // Catches: contract drift between manifest parsing, path confinement, persistent grants, rate limiting, and session teardown
    it('coordinates manifest parsing, shared multi-page trust, path confinement, rate limiting, and instant revocation', () => {
      let nowMs = 1_765_200_000_000;
      const pathPolicy = new FilesAppPathPolicy();
      const parser = new FilesAppManifestParser(pathPolicy);
      const grantStore = new FilesAppGrantStore(path.join(tempDir, 'grants.json'), () => nowMs, pathPolicy);
      const rateLimiter = new FilesAppRateLimiter(() => nowMs);
      const sessions = new FilesAppSessionRegistry(() => nowMs);

      const rootFolder = 'Projects/goal-journal';
      const parsed = parser.parse([
        'version: 1',
        'name: Goal Journal',
        'entry: morning-report.html',
        'pages:',
        '  - checkin.html',
        'files:',
        '  enabled: true',
        '  read: [.json, .md]',
        '  write: [.json]',
        'chat:',
        '  enabled: true',
        '  agentId: goal-coach',
        '  allowedThreadKeys: [morning-report, checkin]',
        '  maxTurnsPerMinute: 4',
      ].join('\n'), rootFolder);

      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      // 1. Deny-by-default before approval.
      expect(grantStore.inspectStatus('acct_jonathon', 'col_home', rootFolder, parsed.manifestSha256)).toBe('none');

      // 2. Human grants trust once for the folder + manifest hash.
      const grant = grantStore.grant({
        authorityId:    'acct_jonathon',
        collectionId:   'col_home',
        rootFolder,
        manifestSha256: parsed.manifestSha256,
        appName:        parsed.manifest.name,
      });

      // 3. Both Morning Report and Check-In Funnel pages resolve under the shared grant and share journal.json.
      const morningPage = pathPolicy.resolveAllowedPage(rootFolder, 'morning-report.html', parsed.manifest.allowedPages);
      const checkinPage = pathPolicy.resolveAllowedPage(rootFolder, 'checkin.html', parsed.manifest.allowedPages);
      const journalWrite = pathPolicy.resolveDataPath(rootFolder, 'journal.json', 'write', parsed.manifest.files.write);
      const manifestOverwrite = pathPolicy.resolveDataPath(rootFolder, '_sulla-app.yaml', 'write', parsed.manifest.files.write);

      expect(morningPage.ok && checkinPage.ok && journalWrite.ok).toBe(true);
      expect(manifestOverwrite.ok).toBe(false);

      const morningSession = sessions.create({
        ownerWebContentsId: 501,
        authorityId:        grant.authorityId,
        grantId:            grant.grantId,
        collectionId:       grant.collectionId,
        rootFolder:         grant.rootFolder,
        manifestSha256:     grant.manifestSha256,
        manifest:           parsed.manifest,
        activePage:         'morning-report.html',
        resolvedFileId:     'file_morning',
        previewToken:       'tok_morning',
      });
      const checkinSession = sessions.create({
        ownerWebContentsId: 501,
        authorityId:        grant.authorityId,
        grantId:            grant.grantId,
        collectionId:       grant.collectionId,
        rootFolder:         grant.rootFolder,
        manifestSha256:     grant.manifestSha256,
        manifest:           parsed.manifest,
        activePage:         'checkin.html',
        resolvedFileId:     'file_checkin',
        previewToken:       'tok_checkin',
      });

      const turn = rateLimiter.tryAcquireChatTurn(grant.grantId, 'checkin', parsed.manifest.chat.maxTurnsPerMinute);
      expect(turn.ok).toBe(true);

      // 4. Instant revocation removes stored trust, tears down both page sessions, and resets grant locks.
      expect(grantStore.revoke(grant.authorityId, grant.collectionId, grant.rootFolder)).toBe(true);
      const tornDown = sessions.revokeByGrant(grant.authorityId, grant.collectionId, grant.rootFolder);
      rateLimiter.resetGrant(grant.grantId);

      expect(grantStore.inspectStatus(grant.authorityId, grant.collectionId, grant.rootFolder, parsed.manifestSha256)).toBe('none');
      expect(tornDown.map((s) => s.sessionId).sort()).toEqual([morningSession.sessionId, checkinSession.sessionId].sort());
      expect(sessions.getOwned(morningSession.sessionId, 501)).toBeNull();
      expect(sessions.getOwned(checkinSession.sessionId, 501)).toBeNull();
      expect(rateLimiter.isChatTurnInFlight(grant.grantId, 'checkin')).toBe(false);
    });
  });
});
