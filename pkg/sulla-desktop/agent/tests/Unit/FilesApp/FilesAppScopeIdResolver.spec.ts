// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { FilesAppScopeIdResolver } from '@pkg/main/filesApp/FilesAppScopeIdResolver';

function legacyHashGrantScope(authorityId: string, collectionId: string, normalizedRootFolder: string): string {
  return createHash('sha256')
    .update(`${ authorityId }\0${ collectionId }\0${ normalizedRootFolder }`)
    .digest('hex')
    .slice(0, 16);
}

describe('FilesAppScopeIdResolver', () => {
  const resolver = new FilesAppScopeIdResolver();

  // Story: Interactive Files Apps compute the exact same 16-char SHA-256 scopeId as the legacy scope hash so existing files-app:<scopeId>:<threadKey> chat history stays intact
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S3)
  // Catches: any formula drift, delimiter change, truncation mismatch, or path normalization mismatch that would orphan Morning Report or Goal Journal chat history
  it('matches the legacy SHA-256(authorityId\\0collectionId\\0rootFolder).slice(0, 16) formula byte-for-byte and preserves scoped thread IDs', () => {
    const cases: Array<[string, string, string]> = [
      ['acct_jonathon', 'col_home', 'Dashboards/morning-report'],
      ['  acct_jonathon  ', '  col_home  ', 'Dashboards/morning-report'],
      ['acct_alpha', 'col_home', 'Projects/goal-journal'],
      ['acct_beta', 'col_work', 'Apps/daily/sub-app'],
    ];

    for (const [authorityId, collectionId, rootFolder] of cases) {
      const expected = legacyHashGrantScope(authorityId.trim(), collectionId.trim(), rootFolder);
      const actual = resolver.resolve(authorityId, collectionId, rootFolder);

      expect(actual).toBe(expected);
      expect(actual).toMatch(/^[a-f0-9]{16}$/);
    }

    // Trimmed inputs produce identical scopeIds for Morning Report chat history.
    const morningClean = resolver.resolve('acct_jonathon', 'col_home', 'Dashboards/morning-report');
    const morningPadded = resolver.resolve('  acct_jonathon ', ' col_home ', 'Dashboards/morning-report');

    expect(morningPadded).toBe(morningClean);
    expect(`files-app:${ morningClean }:morning-checkin`).toBe(
      `files-app:${ legacyHashGrantScope('acct_jonathon', 'col_home', 'Dashboards/morning-report') }:morning-checkin`,
    );
    expect(`files-app:${ morningClean }:evening-autopsy`).toBe(
      `files-app:${ legacyHashGrantScope('acct_jonathon', 'col_home', 'Dashboards/morning-report') }:evening-autopsy`,
    );
  });

  // Story: Scope IDs are isolated across authorityId, collectionId, and rootFolder boundaries so separate apps, collections, or accounts never share chat threads or rate-limit buckets
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S3)
  // Catches: collisions across authority, collection, or sibling folder prefixes (e.g. goal-journal vs goal-journal-evil)
  it('isolates scopeIds across authorityId, collectionId, and sibling rootFolder boundaries', () => {
    const base = resolver.resolve('acct_alpha', 'col_home', 'Projects/goal-journal');
    const otherAuthority = resolver.resolve('acct_beta', 'col_home', 'Projects/goal-journal');
    const otherCollection = resolver.resolve('acct_alpha', 'col_work', 'Projects/goal-journal');
    const otherRoot = resolver.resolve('acct_alpha', 'col_home', 'Projects/other-app');
    const prefixSibling = resolver.resolve('acct_alpha', 'col_home', 'Projects/goal-journal-evil');

    const unique = new Set([base, otherAuthority, otherCollection, otherRoot, prefixSibling]);

    expect(unique.size).toBe(5);
  });

  // Story: Invalid authorityId, collectionId, or disallowed rootFolder values are rejected before deriving a scopeId
  // Asked: 2026-12-18 · Source: Memory/sulla/files-app-permissions/FILES-APP-PERMISSIONS-BRIEF.md (S3)
  // Catches: empty, whitespace, NUL-injected identifiers, collection-root folders, traversal paths, or Use Cases folders producing scopeIds
  it('rejects invalid authorityId, collectionId, and disallowed rootFolder inputs', () => {
    // Invalid authorityId
    expect(() => resolver.resolve('', 'col_home', 'Projects/goal-journal')).toThrow(/authorityId/i);
    expect(() => resolver.resolve('   ', 'col_home', 'Projects/goal-journal')).toThrow(/authorityId/i);
    expect(() => resolver.resolve('acct\0evil', 'col_home', 'Projects/goal-journal')).toThrow(/authorityId/i);
    expect(() => resolver.resolve(null as unknown as string, 'col_home', 'Projects/goal-journal')).toThrow(/authorityId/i);

    // Invalid collectionId
    expect(() => resolver.resolve('acct_alpha', '', 'Projects/goal-journal')).toThrow(/collectionId/i);
    expect(() => resolver.resolve('acct_alpha', '   ', 'Projects/goal-journal')).toThrow(/collectionId/i);
    expect(() => resolver.resolve('acct_alpha', 'col\0evil', 'Projects/goal-journal')).toThrow(/collectionId/i);
    expect(() => resolver.resolve('acct_alpha', undefined as unknown as string, 'Projects/goal-journal')).toThrow(/collectionId/i);

    // Invalid / disallowed rootFolder
    expect(() => resolver.resolve('acct_alpha', 'col_home', '')).toThrow();
    expect(() => resolver.resolve('acct_alpha', 'col_home', '/')).toThrow();
    expect(() => resolver.resolve('acct_alpha', 'col_home', '/Dashboards/morning-report')).toThrow();
    expect(() => resolver.resolve('acct_alpha', 'col_home', 'Dashboards/morning-report/')).toThrow();
    expect(() => resolver.resolve('acct_alpha', 'col_home', '../escape')).toThrow();
    expect(() => resolver.resolve('acct_alpha', 'col_home', 'Use Cases/agents/coach')).toThrow(/Use Cases/i);
    expect(() => resolver.resolve('acct_alpha', 'col_home', 'Projects/goal\0journal')).toThrow();
  });
});
