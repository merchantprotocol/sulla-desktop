// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { FilesAppGrantStore } from '@pkg/main/filesApp/FilesAppGrantStore';
import { FilesAppManifestParser } from '@pkg/main/filesApp/FilesAppManifestParser';

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const AUTHORITY_A = 'acct_alpha';
const AUTHORITY_B = 'acct_beta';
const COLLECTION_HOME = 'col_home';
const COLLECTION_WORK = 'col_work';
const ROOT_JOURNAL = 'Projects/goal-journal';
const ROOT_OTHER = 'Projects/other-app';

describe('FilesAppGrantStore', () => {
  let tempDir: string;
  let storePath: string;
  let clockMs: number;
  let store: FilesAppGrantStore;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-files-app-grants-'));
    storePath = path.join(tempDir, 'nested', 'files-app-grants.json');
    clockMs = 1_765_000_000_000;
    store = new FilesAppGrantStore(storePath, () => clockMs);
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  // Story: Apps start untrusted (deny-by-default) until the human explicitly grants trust for the exact manifest SHA-256
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A deny-by-default)
  // Catches: an ungranted folder app receiving Files/Chat access without explicit approval
  it('defaults to untrusted ("none") before any grant is stored and persists an explicit grant across store reloads', () => {
    expect(store.getGrant(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL)).toBeNull();
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('none');

    const granted = store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A.toUpperCase(),
      appName:        '  Goal Journal  ',
    });

    expect(granted.decision).toBe('allow');
    expect(granted.manifestSha256).toBe(SHA_A);
    expect(granted.appName).toBe('Goal Journal');
    expect(granted.grantedAt).toBe(clockMs);
    expect(granted.updatedAt).toBe(clockMs);
    expect(granted.grantId).toBe(store.computeGrantId(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL));

    // Reload from disk via a fresh store instance to prove durability.
    const reloaded = new FilesAppGrantStore(storePath, () => clockMs);
    expect(reloaded.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');
    expect(reloaded.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A.toUpperCase())).toBe('granted');
    expect(reloaded.getGrant(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL)).toEqual(granted);
  });

  // Story: Editing _sulla-app.yaml changes manifestSha256 and automatically invalidates the prior grant until re-approved
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A manifest hash invalidation)
  // Catches: a tampered or edited manifest silently inheriting an older approval
  it('invalidates prior approval to "manifest-changed" on any edit to _sulla-app.yaml and requires re-approval', () => {
    const parser = new FilesAppManifestParser();
    const v1 = parser.parse(
      'version: 1\nname: Goal Journal\nentry: morning-report.html\nfiles:\n  enabled: true\n  read: [.json]\n',
      ROOT_JOURNAL,
    );
    const v2 = parser.parse(
      'version: 1\nname: Goal Journal\nentry: morning-report.html\nfiles:\n  enabled: true\n  read: [.json]\n  write: [.json]\n',
      ROOT_JOURNAL,
    );

    expect(v1.ok && v2.ok).toBe(true);
    if (!v1.ok || !v2.ok) return;

    store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: v1.manifestSha256,
      appName:        v1.manifest.name,
    });

    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, v1.manifestSha256)).toBe('granted');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, v2.manifestSha256)).toBe('manifest-changed');

    // Re-approving the new hash updates grantedAt and restores granted status for v2 only.
    clockMs += 5_000;
    const reapproved = store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: v2.manifestSha256,
      appName:        v2.manifest.name,
    });

    expect(reapproved.grantedAt).toBe(clockMs);
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, v2.manifestSha256)).toBe('granted');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, v1.manifestSha256)).toBe('manifest-changed');
  });

  // Story: Explicit deny decisions persist per manifest hash and never convert into trust
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A deny-by-default)
  // Catches: a denied app being treated as granted or losing its denied state on reload
  it('persists explicit deny decisions and transitions to manifest-changed if the denied manifest is edited', () => {
    store.deny({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });

    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('denied');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_B)).toBe('manifest-changed');

    // Preserves grantedAt on idempotent re-grant of the same hash and decision.
    clockMs += 1_000;
    const firstAllow = store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });
    const initialGrantedAt = firstAllow.grantedAt;

    clockMs += 2_000;
    const secondAllow = store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal Renamed',
    });

    expect(secondAllow.grantedAt).toBe(initialGrantedAt);
    expect(secondAllow.updatedAt).toBe(clockMs);
    expect(secondAllow.appName).toBe('Goal Journal Renamed');
  });

  // Story: Grants are strictly isolated by (authorityId, collectionId, rootFolder) so approving one app never trusts another folder, collection, or account
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A scoped trust)
  // Catches: cross-account, cross-collection, or cross-folder trust leakage
  it('isolates grants across authorityId, collectionId, and rootFolder boundaries', () => {
    store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });

    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');
    expect(store.inspectStatus(AUTHORITY_B, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('none');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_WORK, ROOT_JOURNAL, SHA_A)).toBe('none');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_OTHER, SHA_A)).toBe('none');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, 'Projects/goal-journal-evil', SHA_A)).toBe('none');
  });

  // Story: Revoking a grant or an authority immediately removes persisted trust without affecting unrelated grants
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A instant revocation)
  // Catches: revoked grants lingering on disk or revoking one app wiping another app's or account's grants
  it('removes only targeted grants on revoke and revokeByAuthority', () => {
    store.grant({ authorityId: AUTHORITY_A, collectionId: COLLECTION_HOME, rootFolder: ROOT_JOURNAL, manifestSha256: SHA_A, appName: 'Journal' });
    clockMs += 100;
    store.grant({ authorityId: AUTHORITY_A, collectionId: COLLECTION_WORK, rootFolder: ROOT_OTHER, manifestSha256: SHA_A, appName: 'Work App' });
    clockMs += 100;
    store.grant({ authorityId: AUTHORITY_B, collectionId: COLLECTION_HOME, rootFolder: ROOT_JOURNAL, manifestSha256: SHA_A, appName: 'Beta Journal' });

    expect(store.revoke(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL)).toBe(true);
    expect(store.revoke(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL)).toBe(false);
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('none');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_WORK, ROOT_OTHER, SHA_A)).toBe('granted');
    expect(store.inspectStatus(AUTHORITY_B, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');

    expect(store.revokeByAuthority(AUTHORITY_A)).toBe(1);
    expect(store.revokeByAuthority(AUTHORITY_A)).toBe(0);
    expect(store.listGrants(AUTHORITY_A)).toEqual([]);
    expect(store.listGrants(AUTHORITY_B)).toHaveLength(1);
    expect(store.inspectStatus(AUTHORITY_B, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');
  });

  // Story: Corrupted, truncated, wrong-version, or tampered grant files fail closed and never auto-grant trust
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A fail-closed persistence)
  // Catches: malformed JSON crashes, schema mismatches, or forged/mismatched grant entries being accepted as valid trust
  it.each([
    ['truncated JSON', '{ "schemaVersion": 1, "grants": '],
    ['JSON array', '[]'],
    ['JSON null', 'null'],
    ['unsupported schemaVersion', JSON.stringify({ schemaVersion: 2, grants: {} })],
    ['non-object grants field', JSON.stringify({ schemaVersion: 1, grants: [] })],
  ])('fails closed to empty trust state when grant store file contains %s', (_label, corruptBody) => {
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    fs.writeFileSync(storePath, corruptBody, 'utf8');

    expect(store.getGrant(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL)).toBeNull();
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('none');
    expect(store.listGrants()).toEqual([]);

    // Explicit approval recovers cleanly by atomically replacing the corrupt file.
    store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');
  });

  // Story: Tampered individual records inside the grant file are dropped without crashing or corrupting valid sibling grants
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A fail-closed persistence)
  // Catches: key-swapped records granting trust to a different folder, or invalid decisions/hashes bypassing checks
  it('drops tampered or malformed grant entries while preserving untouched valid sibling grants', () => {
    const valid = store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });

    const victimGrantId = store.computeGrantId(AUTHORITY_A, COLLECTION_HOME, ROOT_OTHER);
    const tamperedPayload = {
      schemaVersion: 1,
      grants:        {
        [valid.grantId]: valid,
        // Key matches ROOT_OTHER, but record fields claim ROOT_JOURNAL (key swap forgery)
        [victimGrantId]: {
          ...valid,
          grantId:    victimGrantId,
          rootFolder: ROOT_JOURNAL,
        },
        // Invalid decision string
        deadbeef00000001: {
          grantId:        'deadbeef00000001',
          authorityId:    AUTHORITY_A,
          collectionId:   COLLECTION_HOME,
          rootFolder:     'Projects/bad-decision',
          manifestSha256: SHA_A,
          decision:       'always',
          appName:        'Bad',
          grantedAt:      clockMs,
          updatedAt:      clockMs,
        },
        // Forbidden rootFolder
        deadbeef00000002: {
          grantId:        'deadbeef00000002',
          authorityId:    AUTHORITY_A,
          collectionId:   COLLECTION_HOME,
          rootFolder:     'Use Cases/agents/evil',
          manifestSha256: SHA_A,
          decision:       'allow',
          appName:        'Evil',
          grantedAt:      clockMs,
          updatedAt:      clockMs,
        },
      },
    };

    fs.writeFileSync(storePath, JSON.stringify(tamperedPayload, null, 2), 'utf8');

    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, SHA_A)).toBe('granted');
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_OTHER, SHA_A)).toBe('none');
    expect(store.listGrants()).toEqual([valid]);
  });

  // Story: Grant writes are atomic, restrict file permissions to owner-only (0600), and leave no temporary files behind on success or failure
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A atomic grant persistence)
  // Catches: torn grant writes, leftover .tmp files, or world-readable grant files
  it('writes grants atomically with 0600 permissions and cleans up temp files on success and write failure', () => {
    store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
      appName:        'Goal Journal',
    });

    const dirEntries = fs.readdirSync(path.dirname(storePath));
    expect(dirEntries).toEqual(['files-app-grants.json']);

    const mode = fs.statSync(storePath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Force renameSync failure by pointing a store at an existing directory path and verify no .tmp leftovers.
    const dirTarget = path.join(tempDir, 'as-directory');
    fs.mkdirSync(dirTarget, { recursive: true });
    const failingStore = new FilesAppGrantStore(dirTarget, () => clockMs);

    expect(() => failingStore.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
    })).toThrow();

    const parentEntries = fs.readdirSync(tempDir);
    expect(parentEntries.filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  // Story: Invalid scope identifiers or malformed SHA-256 digests are rejected on grant mutation and fail closed on lookup
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A input validation)
  // Catches: NUL-injected identifiers, empty authority/collection IDs, or non-hex hashes corrupting grant keys
  it('rejects invalid scopes or manifest digests on mutation and fails closed on lookup', () => {
    expect(store.inspectStatus(AUTHORITY_A, COLLECTION_HOME, ROOT_JOURNAL, 'not-a-sha')).toBe('none');
    expect(store.getGrant('', COLLECTION_HOME, ROOT_JOURNAL)).toBeNull();
    expect(store.getGrant('acct\0evil', COLLECTION_HOME, ROOT_JOURNAL)).toBeNull();
    expect(store.getGrant(AUTHORITY_A, COLLECTION_HOME, '../escape')).toBeNull();

    expect(() => store.grant({
      authorityId:    'acct\0evil',
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: SHA_A,
    })).toThrow();

    expect(() => store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     'Use Cases/agents/coach',
      manifestSha256: SHA_A,
    })).toThrow();

    expect(() => store.grant({
      authorityId:    AUTHORITY_A,
      collectionId:   COLLECTION_HOME,
      rootFolder:     ROOT_JOURNAL,
      manifestSha256: 'short-hash',
    })).toThrow();
  });
});
