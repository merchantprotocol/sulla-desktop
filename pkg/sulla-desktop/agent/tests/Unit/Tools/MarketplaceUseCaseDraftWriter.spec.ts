// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { writeMarketplaceUseCaseDraft } from '@pkg/agent/tools/files/common';
import type { FilesTool } from '@pkg/agent/tools/files/common';

const listing = (rows: unknown[]) => new Response(JSON.stringify(rows), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

describe('marketplace use-case draft writes', () => {
  // Story: Jonathon can install a marketplace item over an existing Files item so the install creates a new draft version instead of failing on Files concurrency.
  // Asked: 2026-12-10 · Source: PUBLISHED-SKILL-NOT-LOADED-BUG.md
  // Catches: an existing Files item being written without its current version, or a concurrent edit preventing the one allowed rebase retry.
  it('rebases an existing Files item once and writes the marketplace draft on the refreshed version', async() => {
    const writes: Array<Record<string, unknown>> = [];
    let reads = 0;
    const tool = {
      agentFilesRequest: vi.fn(async(url: string) => url.includes('trash=true') ? listing([]) : listing([{
        path: 'Use Cases/skills/example/SKILL.md',
        current_version_id: ++reads === 1 ? 'version-1' : 'version-2',
      }])),
      agentFilesJson: vi.fn(async(path: string, _input: unknown, init?: RequestInit) => {
        if (path === '/v1/agent-files/use-case-collection') return { collectionId: 'home' };
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
        writes.push(body);
        if (writes.length === 1) throw new Error('file version conflict; current version is version-2');
        return { fileId: 'file-1', versionId: 'version-3', path: body.path };
      }),
    } as unknown as FilesTool;

    const result = await writeMarketplaceUseCaseDraft(tool, {}, 'skills', 'example', { 'SKILL.md': '# Example' });

    expect(writes.map(write => write.expectedVersionId)).toEqual(['version-1', 'version-2']);
    expect(result).toEqual([{
      fileId: 'file-1', versionId: 'version-3', path: 'Use Cases/skills/example/SKILL.md', previousVersionId: 'version-2',
    }]);
  });

  // Story: Jonathon can install a marketplace item that does not exist in Files yet so the first draft is created without a fake concurrency base.
  // Asked: 2026-12-10 · Source: PUBLISHED-SKILL-NOT-LOADED-BUG.md
  // Catches: a fresh marketplace install sending an invented expectedVersionId and being rejected by Files.
  it('creates a fresh marketplace draft without an expected version', async() => {
    let written: Record<string, unknown> | undefined;
    const tool = {
      agentFilesRequest: vi.fn(async() => listing([])),
      agentFilesJson: vi.fn(async(path: string, _input: unknown, init?: RequestInit) => {
        if (path === '/v1/agent-files/use-case-collection') return { collectionId: 'home' };
        written = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return { fileId: 'file-new', versionId: 'version-1', path: written.path };
      }),
    } as unknown as FilesTool;

    await writeMarketplaceUseCaseDraft(tool, {}, 'skills', 'new-skill', { 'SKILL.md': '# New skill' });

    expect(written).toMatchObject({ path: 'Use Cases/skills/new-skill/SKILL.md' });
    expect(written).not.toHaveProperty('expectedVersionId');
  });

  // Story: Jonathon can reinstall a marketplace item whose prior Files item is in trash so the replacement writes against the trashed current version.
  // Asked: 2026-12-10 · Source: PUBLISHED-SKILL-NOT-LOADED-BUG.md
  // Catches: ignoring trashed Files rows and attempting a fresh create that collides with the existing item.
  it('uses the trashed Files version as the marketplace reinstall base', async() => {
    let written: Record<string, unknown> | undefined;
    const requests: string[] = [];
    const tool = {
      agentFilesRequest: vi.fn(async(url: string) => {
        requests.push(url);
        return url.includes('trash=true') ? listing([{
          path: 'Use Cases/skills/restored/SKILL.md',
          current_version_id: 'trashed-version',
        }]) : listing([]);
      }),
      agentFilesJson: vi.fn(async(path: string, _input: unknown, init?: RequestInit) => {
        if (path === '/v1/agent-files/use-case-collection') return { collectionId: 'home' };
        written = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return { fileId: 'file-restored', versionId: 'replacement-version', path: written.path };
      }),
    } as unknown as FilesTool;

    const result = await writeMarketplaceUseCaseDraft(tool, {}, 'skills', 'restored', { 'SKILL.md': '# Restored' });

    expect(requests.some(url => url.includes('trash=true'))).toBe(true);
    expect(written).toMatchObject({
      path: 'Use Cases/skills/restored/SKILL.md',
      expectedVersionId: 'trashed-version',
    });
    expect(result).toEqual([{
      fileId: 'file-restored', versionId: 'replacement-version', path: 'Use Cases/skills/restored/SKILL.md',
      previousVersionId: 'trashed-version',
    }]);
  });
});
