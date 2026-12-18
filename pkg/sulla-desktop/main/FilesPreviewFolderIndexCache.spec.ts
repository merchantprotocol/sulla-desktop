// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { FilesPreviewFolderIndexCache, type FilesPreviewFolderRow } from './FilesPreviewFolderIndexCache';

function pagesOf(pages: FilesPreviewFolderRow[][]): () => AsyncIterable<readonly FilesPreviewFolderRow[]> {
  return async function* () {
    for (const page of pages) {
      yield page;
    }
  };
}

describe('FilesPreviewFolderIndexCache', () => {
  // Story: Sibling HTML preview assets share a short-lived, in-flight-deduped folder index instead of re-listing /v1/files on every request
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N6)
  // Catches: duplicate concurrent /v1/files listings for sibling assets, returning deleted files, or failing to expire cached entries after TTL
  it('deduplicates concurrent lookups, serves cached siblings, excludes deleted rows, and expires after TTL', async() => {
    let now = 1_000;
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 10_000, now: () => now });
    let fetchCalls = 0;
    let releaseFirst!: () => void;
    const gate = new Promise<void>(resolve => { releaseFirst = resolve });

    const fetchPages = () => {
      fetchCalls += 1;
      const callNum = fetchCalls;
      return (async function* () {
        if (callNum === 1) await gate;
        yield [
          { id: 'f-html', path: 'dashboards/index.html' },
          { id: 'f-json', path: 'dashboards/data.json' },
          { id: 'f-del', path: 'dashboards/gone.js', deleted_at: '2026-12-18T12:00:00Z' },
        ];
        yield [
          { id: 'f-css', path: 'dashboards/site.css' },
        ];
      })();
    };

    // Two concurrent sibling lookups share a single in-flight folder listing.
    const p1 = cache.lookup('col-1', 'dashboards', 'dashboards/data.json', fetchPages);
    const p2 = cache.lookup('col-1', 'dashboards', 'dashboards/site.css', fetchPages);
    releaseFirst();
    const [jsonEntry, cssEntry] = await Promise.all([p1, p2]);

    expect(fetchCalls).toBe(1);
    expect(jsonEntry).toEqual({ id: 'f-json', path: 'dashboards/data.json' });
    expect(cssEntry).toEqual({ id: 'f-css', path: 'dashboards/site.css' });

    // Deleted rows are excluded and subsequent lookups within TTL hit cache without listing.
    expect(await cache.lookup('col-1', 'dashboards', 'dashboards/gone.js', fetchPages)).toBeUndefined();
    expect(await cache.lookup('col-1', 'dashboards', 'dashboards/index.html', fetchPages)).toEqual({
      id:   'f-html',
      path: 'dashboards/index.html',
    });
    expect(fetchCalls).toBe(1);

    // After TTL expiry, next lookup refreshes from upstream.
    now += 10_001;
    expect(await cache.lookup('col-1', 'dashboards', 'dashboards/data.json', fetchPages)).toEqual({
      id:   'f-json',
      path: 'dashboards/data.json',
    });
    expect(fetchCalls).toBe(2);
  });

  // Story: Oversized folders exceeding maxRowsPerFolder never poison the cache with partial pages
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N6)
  // Catches: partial-page caching causing false 404s for files on later pages of a large folder
  it('never caches partial listings when folder size exceeds maxRowsPerFolder', async() => {
    const cache = new FilesPreviewFolderIndexCache({ maxRowsPerFolder: 2, ttlMs: 10_000 });
    const fetchSpy = vi.fn(pagesOf([
      [{ id: '1', path: 'big/a.js' }, { id: '2', path: 'big/b.js' }],
      [{ id: '3', path: 'big/c.js' }],
    ]));

    const first = await cache.lookup('col-1', 'big', 'big/c.js', fetchSpy);
    expect(first).toEqual({ id: '3', path: 'big/c.js' });

    // Because folder overflowed maxRowsPerFolder, a follow-up lookup must scan again instead of returning a poisoned partial cache.
    const second = await cache.lookup('col-1', 'big', 'big/a.js', fetchSpy);
    expect(second).toEqual({ id: '1', path: 'big/a.js' });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  // Story: Invalidation by folder, paths, collection, or global epoch immediately clears cached entries and prevents stale in-flight writes
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N7)
  // Catches: stale cached file IDs surviving file edits/moves/deletes or an in-flight listing writing pre-invalidation data back into cache
  it('bumps monotonic epochs on invalidation and refuses to cache an in-flight listing invalidated mid-flight', async() => {
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 10_000 });
    let releaseStale!: () => void;
    const staleGate = new Promise<void>(resolve => { releaseStale = resolve });

    const staleFetch = vi.fn(() => (async function* () {
      await staleGate;
      yield [{ id: 'old-id', path: 'docs/data.json' }];
    })());

    const freshFetch = vi.fn(pagesOf([[{ id: 'new-id', path: 'docs/data.json' }]]));

    const epochBefore = cache.currentEpoch('col-1', 'docs');
    const inflight = cache.lookup('col-1', 'docs', 'docs/data.json', staleFetch);

    // File mutation invalidates the folder while staleFetch is still in flight.
    cache.invalidatePaths('col-1', ['docs/data.json']);
    expect(cache.currentEpoch('col-1', 'docs')).toBeGreaterThan(epochBefore);

    releaseStale();
    await inflight;

    // Stale result must NOT have been cached -> next lookup uses freshFetch and returns new-id.
    const entry = await cache.lookup('col-1', 'docs', 'docs/data.json', freshFetch);
    expect(entry).toEqual({ id: 'new-id', path: 'docs/data.json' });
    expect(freshFetch).toHaveBeenCalledTimes(1);

    // Collection and global invalidations also advance epochs and evict entries.
    const epochAfterFolder = cache.currentEpoch('col-1', 'docs');
    cache.invalidateCollection('col-1');
    expect(cache.currentEpoch('col-1', 'docs')).toBeGreaterThan(epochAfterFolder);
    const epochAfterCol = cache.currentEpoch('col-1', 'docs');
    cache.invalidateAll();
    expect(cache.currentEpoch('col-1', 'docs')).toBeGreaterThan(epochAfterCol);
  });

  // Story: Folder index cache enforces bounded maxFolders LRU eviction so memory cannot grow unbounded
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N6)
  // Catches: unbounded folder cache growth across many visited folders
  it('evicts the least-recently-used folder when exceeding maxFolders', async() => {
    const cache = new FilesPreviewFolderIndexCache({ maxFolders: 2, ttlMs: 60_000 });
    const fetchA = vi.fn(pagesOf([[{ id: 'a1', path: 'a/1.js' }]]));
    const fetchB = vi.fn(pagesOf([[{ id: 'b1', path: 'b/1.js' }]]));
    const fetchC = vi.fn(pagesOf([[{ id: 'c1', path: 'c/1.js' }]]));

    await cache.lookup('col-1', 'a', 'a/1.js', fetchA);
    await cache.lookup('col-1', 'b', 'b/1.js', fetchB);
    // Touch 'a' so 'b' becomes LRU.
    await cache.lookup('col-1', 'a', 'a/1.js', fetchA);
    // Insert 'c' -> evicts 'b', keeps 'a' and 'c'.
    await cache.lookup('col-1', 'c', 'c/1.js', fetchC);

    await cache.lookup('col-1', 'a', 'a/1.js', fetchA);
    await cache.lookup('col-1', 'b', 'b/1.js', fetchB);

    expect(fetchA).toHaveBeenCalledTimes(1);
    expect(fetchB).toHaveBeenCalledTimes(2);
    expect(fetchC).toHaveBeenCalledTimes(1);
  });

  // Story: Subtree invalidation clears the target folder and all nested descendant folders without disturbing sibling-prefix folders or other collections
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N7; PR #4261)
  // Catches: stale nested asset folder caches surviving a root preview reload or reopen, prefix collisions evicting sibling folders (e.g. reports vs reports-archive), or in-flight descendant fetches re-poisoning cache
  it('invalidates root and nested descendant folders via invalidateSubtree while preserving sibling prefixes and other collections', async() => {
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 60_000 });
    let releaseDescendant!: () => void;
    const descendantGate = new Promise<void>(resolve => { releaseDescendant = resolve });

    const fetchRoot = vi.fn(pagesOf([[{ id: 'r1', path: 'reports/index.html' }]]));
    const fetchAssets = vi.fn(pagesOf([[{ id: 'a1', path: 'reports/assets/app.css' }]]));
    const fetchDeep = vi.fn(pagesOf([[{ id: 'd1', path: 'reports/assets/fonts/font.woff2' }]]));
    const fetchSiblingPrefix = vi.fn(pagesOf([[{ id: 's1', path: 'reports-archive/old.css' }]]));
    const fetchOtherCol = vi.fn(pagesOf([[{ id: 'o1', path: 'reports/assets/app.css' }]]));

    await cache.lookup('col-1', 'reports', 'reports/index.html', fetchRoot);
    await cache.lookup('col-1', 'reports/assets', 'reports/assets/app.css', fetchAssets);
    await cache.lookup('col-1', 'reports/assets/fonts', 'reports/assets/fonts/font.woff2', fetchDeep);
    await cache.lookup('col-1', 'reports-archive', 'reports-archive/old.css', fetchSiblingPrefix);
    await cache.lookup('col-2', 'reports/assets', 'reports/assets/app.css', fetchOtherCol);

    const epochRootBefore = cache.currentEpoch('col-1', 'reports');
    const epochDeepBefore = cache.currentEpoch('col-1', 'reports/assets/fonts');
    const epochSiblingBefore = cache.currentEpoch('col-1', 'reports-archive');
    const epochOtherColBefore = cache.currentEpoch('col-2', 'reports/assets');

    // Start an in-flight lookup for a nested descendant folder before invalidating the parent subtree.
    const staleDescendantFetch = vi.fn(() => (async function* () {
      await descendantGate;
      yield [{ id: 'stale-img', path: 'reports/img/hero.png' }];
    })());
    const inflightDescendant = cache.lookup('col-1', 'reports/img', 'reports/img/hero.png', staleDescendantFetch);

    cache.invalidateSubtree('col-1', 'reports');

    expect(cache.currentEpoch('col-1', 'reports')).toBeGreaterThan(epochRootBefore);
    expect(cache.currentEpoch('col-1', 'reports/assets/fonts')).toBeGreaterThan(epochDeepBefore);
    expect(cache.currentEpoch('col-1', 'reports-archive')).toBe(epochSiblingBefore);
    expect(cache.currentEpoch('col-2', 'reports/assets')).toBe(epochOtherColBefore);

    releaseDescendant();
    await inflightDescendant;

    // Root and nested folders must miss cache; sibling-prefix and other-collection folders stay cached hits.
    await cache.lookup('col-1', 'reports', 'reports/index.html', fetchRoot);
    await cache.lookup('col-1', 'reports/assets', 'reports/assets/app.css', fetchAssets);
    await cache.lookup('col-1', 'reports/assets/fonts', 'reports/assets/fonts/font.woff2', fetchDeep);
    await cache.lookup('col-1', 'reports-archive', 'reports-archive/old.css', fetchSiblingPrefix);
    await cache.lookup('col-2', 'reports/assets', 'reports/assets/app.css', fetchOtherCol);

    const freshDescendantFetch = vi.fn(pagesOf([[{ id: 'fresh-img', path: 'reports/img/hero.png' }]]));
    expect(await cache.lookup('col-1', 'reports/img', 'reports/img/hero.png', freshDescendantFetch)).toEqual({
      id:   'fresh-img',
      path: 'reports/img/hero.png',
    });

    expect(fetchRoot).toHaveBeenCalledTimes(2);
    expect(fetchAssets).toHaveBeenCalledTimes(2);
    expect(fetchDeep).toHaveBeenCalledTimes(2);
    expect(fetchSiblingPrefix).toHaveBeenCalledTimes(1);
    expect(fetchOtherCol).toHaveBeenCalledTimes(1);
    expect(freshDescendantFetch).toHaveBeenCalledTimes(1);

    // Empty rootFolder invalidates the entire collection without affecting other collections.
    cache.invalidateSubtree('col-1', '');
    await cache.lookup('col-1', 'reports-archive', 'reports-archive/old.css', fetchSiblingPrefix);
    await cache.lookup('col-2', 'reports/assets', 'reports/assets/app.css', fetchOtherCol);
    expect(fetchSiblingPrefix).toHaveBeenCalledTimes(2);
    expect(fetchOtherCol).toHaveBeenCalledTimes(1);
  });
});
