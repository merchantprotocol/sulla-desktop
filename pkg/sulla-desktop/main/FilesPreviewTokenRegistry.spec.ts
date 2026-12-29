// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { FilesPreviewTokenRegistry } from './FilesPreviewTokenRegistry';

describe('FilesPreviewTokenRegistry', () => {
  // risk: file access control — expired, unknown and revoked capabilities never authorize reads.
  it('expires, slides valid access, and revokes tokens', () => {
    let now = 0;
    const registry = new FilesPreviewTokenRegistry(() => now, 100);
    const token = registry.issue('collection', 'site', 'index.html');
    now = 90;
    expect(registry.resolve(token)?.collectionId).toBe('collection');
    now = 180;
    expect(registry.resolve(token)).toBeDefined();
    now = 281;
    expect(registry.resolve(token)).toBeUndefined();
    expect(registry.resolve('unknown')).toBeUndefined();
    const revoked = registry.issue('collection', '', 'index.html');
    registry.revoke(revoked);
    expect(registry.resolve(revoked)).toBeUndefined();
  });

  // Story: Preview tokens carry a short-TTL verified rootFileId + cache epoch fast-path that can be inspected or cleared on reload/404
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N6, N7)
  // Catches: missing rootFileId/epoch metadata on issued tokens or clearRootFastPath failing to strip stale fast-path bindings
  it('stores short-TTL rootFileId fast-path metadata and clears it cleanly without revoking the token', () => {
    let now = 5_000;
    const registry = new FilesPreviewTokenRegistry(() => now, 60_000, 10_000);
    const token = registry.issue('col-1', 'dash', 'index.html', false, {
      rootFileId:     'file-root',
      rootCacheEpoch: 3,
    });

    expect(registry.currentTime()).toBe(5_000);
    expect(registry.peek(token)).toMatchObject({
      collectionId:        'col-1',
      rootFolder:          'dash',
      rootDocument:        'index.html',
      rootFileId:          'file-root',
      rootCacheEpoch:      3,
      rootFileIdExpiresAt: 15_000,
    });

    registry.clearRootFastPath(token);
    const afterClear = registry.resolve(token);
    expect(afterClear).toBeDefined();
    expect(afterClear?.rootFileId).toBeUndefined();
    expect(afterClear?.rootCacheEpoch).toBeUndefined();
    expect(afterClear?.rootFileIdExpiresAt).toBeUndefined();
  });
});
