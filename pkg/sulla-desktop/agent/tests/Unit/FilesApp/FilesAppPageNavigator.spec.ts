// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  FilesAppNavigationError,
  FilesAppPageNavigator,
} from '@pkg/pages/files/apps/FilesAppPageNavigator';
import type { FilesAppSessionInfo } from '@pkg/shared/filesAppBridge';

function makeSessionInfo(overrides: Partial<FilesAppSessionInfo> = {}): FilesAppSessionInfo {
  return {
    sessionId:      'sess_nav_1',
    scopeId:        'scope_goal_journal',
    collectionId:   'col_home',
    rootFolder:     'Projects/goal-journal',
    activePage:     'checkin.html',
    resolvedFileId: 'file_checkin',
    previewUrl:     'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/checkin.html',
    nonce:          'a'.repeat(64),
    manifest:       {
      version:      1,
      name:         'Goal Journal',
      description:  'Morning report and check-in funnel',
      entry:        'morning-report.html',
      pages:        ['checkin.html', 'views/weekly.html'],
      allowedPages: ['morning-report.html', 'checkin.html', 'views/weekly.html'],
      files:        {
        enabled:      true,
        read:         ['.json'],
        write:        ['.json'],
        maxFileBytes: 1024 * 1024,
      },
      chat: {
        enabled:           true,
        agentId:           'goal-coach',
        allowedThreadKeys: ['checkin'],
        maxTurnsPerMinute: 6,
        maxMessageBytes:   32 * 1024,
      },
    },
    manifestSha256: 'a'.repeat(64),
    allowedPages:   ['morning-report.html', 'checkin.html', 'views/weekly.html'],
    ...overrides,
  };
}

describe('FilesAppPageNavigator', () => {
  const navigator = new FilesAppPageNavigator();

  // Story: Relative page navigation inside a multi-page Files App resolves nested pages while preserving leading `/` and underflowing `..` raw so main-process policy fails closed with PATH_DENIED
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 multi-page confinement, MUST-2 & SHOULD-4)
  // Catches: silently normalizing `/page.html` or `../secret.html` into an allowed path instead of letting main-process policy reject traversal
  it('resolves valid relative pages and preserves leading slashes and underflowing parent traversals raw', () => {
    // Sibling and nested relative paths resolve cleanly while preserving query/hash suffixes.
    expect(navigator.resolveRelativePage('morning-report.html', 'checkin.html')).toBe('checkin.html');
    expect(navigator.resolveRelativePage('morning-report.html', './views/weekly.html?day=3#summary')).toBe('views/weekly.html?day=3#summary');
    expect(navigator.resolveRelativePage('views/weekly.html', '../checkin.html?step=2#top')).toBe('checkin.html?step=2#top');
    expect(navigator.resolveRelativePage('views/deep/detail.html', './sub/../index.html')).toBe('views/deep/index.html');

    // Leading `/` is preserved raw (never stripped into a valid relative page).
    expect(navigator.resolveRelativePage('morning-report.html', '/checkin.html')).toBe('/checkin.html');
    expect(navigator.resolveRelativePage('views/weekly.html', '/etc/passwd?x=1#y')).toBe('/etc/passwd?x=1#y');

    // Underflowing `..` traversal is preserved raw so main-process FilesAppPathPolicy rejects with PATH_DENIED.
    expect(navigator.resolveRelativePage('morning-report.html', '../outside.html')).toBe('../outside.html');
    expect(navigator.resolveRelativePage('views/weekly.html', '../../outside.html?tab=1#sec')).toBe('../../outside.html?tab=1#sec');
    expect(navigator.resolveRelativePage('morning-report.html', 'views/../../secret.html')).toBe('views/../../secret.html');

    // Empty / query-only / dot-only targets pass through trimmed without inventing a page.
    expect(navigator.resolveRelativePage('morning-report.html', '  ?day=2#top  ')).toBe('?day=2#top');
    expect(navigator.resolveRelativePage('morning-report.html', './')).toBe('./');
  });

  // Story: Navigating between pages preserves query parameters and URL hashes without duplicating them on previewUrl
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 query/hash preservation)
  // Catches: dropped query/hash state across multi-page transitions or duplicated `?` / `#` suffixes
  it('splits suffixes and preserves query/hash on previewUrl without duplication', () => {
    expect(navigator.splitPageAndSuffix('  checkin.html?day=4#review  ')).toEqual({
      pathname: 'checkin.html',
      suffix:   '?day=4#review',
    });
    expect(navigator.splitPageAndSuffix('checkin.html#only-hash')).toEqual({
      pathname: 'checkin.html',
      suffix:   '#only-hash',
    });
    expect(navigator.splitPageAndSuffix('checkin.html')).toEqual({
      pathname: 'checkin.html',
      suffix:   '',
    });

    // Uses session.query and session.hash (normalizing missing `?` / `#` prefixes).
    const withFields = makeSessionInfo({ query: 'day=2', hash: 'step-3' });

    expect(navigator.withPreservedQueryHash(withFields, '?fallback=1')).toBe(
      'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/checkin.html?day=2#step-3',
    );

    // Falls back to fallbackSuffix when session has no query/hash.
    const noFields = makeSessionInfo();

    expect(navigator.withPreservedQueryHash(noFields, '?day=5#end')).toBe(
      'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/checkin.html?day=5#end',
    );

    // Never duplicates query/hash if previewUrl already carries one.
    const alreadyHasQuery = makeSessionInfo({
      previewUrl: 'sulla-files-preview://550e8400-e29b-41d4-a716-446655440000/checkin.html?day=1#top',
      query:      '?day=1',
      hash:       '#top',
    });

    expect(navigator.withPreservedQueryHash(alreadyHasQuery, '?extra=1')).toBe(alreadyHasQuery.previewUrl);

    // Empty previewUrl returns empty string safely.
    expect(navigator.withPreservedQueryHash(makeSessionInfo({ previewUrl: '' }), '?x=1')).toBe('');
  });

  // Story: Navigation errors preserve structured FilesAppErrorCode values such as PATH_DENIED for guest callers
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 5 structured navigation error codes, MUST-2)
  // Catches: FilesAppNavigationError losing its FilesAppErrorCode or Error prototype chain
  it('preserves FilesAppErrorCode and message on FilesAppNavigationError', () => {
    const err = new FilesAppNavigationError('PATH_DENIED', 'Page is outside manifest allowlist.');

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(FilesAppNavigationError);
    expect(err.name).toBe('FilesAppNavigationError');
    expect(err.code).toBe('PATH_DENIED');
    expect(err.message).toBe('Page is outside manifest allowlist.');
  });
});
