// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { DirectUseCaseSuggestionQuery, IpcUseCaseSuggestionQuery, UseCaseSuggestionQueryResolver } from '../../../services/UseCaseSuggestionQueryClient';

describe('IpcUseCaseSuggestionQuery', () => {
  it('crosses the dedicated recall channel with type and allowlist filters', async() => {
    // risk: process boundary — agent recall must query main-owned vectors via the recall IPC, not local state
    const items = [{ type: 'agent' as const, slug: 'writer', title: 'Writer', description: 'Writes', score: 0.84, reason: 'semantic match' }];
    const invoke = vi.fn(async() => ({ items, ms: 7 }));
    const query = new IpcUseCaseSuggestionQuery({ invoke });
    expect(await query.query('draft a memo', { types: ['agent'], allowedSlugs: ['writer'], limit: 50 })).toEqual(items);
    expect(invoke).toHaveBeenCalledWith('use-case-recall:query', 'draft a memo', { types: ['agent'], allowedSlugs: ['writer'], limit: 50 });
  });

  it('falls back to DirectUseCaseSuggestionQuery in Electron main when ipcRenderer is undefined', async() => {
    const queryUseCaseSuggestions = vi.fn(async() => [
      { type: 'agent' as const, slug: 'builder', title: 'Builder', description: 'Builds code', score: 0.88, reason: 'keyword match' as const },
      { type: 'workflow' as const, slug: 'deploy', title: 'Deploy', description: 'Ignored workflow', score: 0.9, reason: 'keyword match' as const },
      { type: 'agent' as const, slug: 'forbidden', title: 'Forbidden', description: 'Not in allowlist', score: 0.95, reason: 'keyword match' as const },
    ]);
    const resolver = UseCaseSuggestionQueryResolver.resolve(undefined, async() => ({ queryUseCaseSuggestions }));
    expect(resolver).toBeInstanceOf(DirectUseCaseSuggestionQuery);

    const results = await resolver.query('fix staging build', { types: ['agent'], allowedSlugs: ['builder'], limit: 5 });
    expect(results).toEqual([
      { type: 'agent', slug: 'builder', title: 'Builder', description: 'Builds code', score: 0.88, reason: 'keyword match' },
    ]);
    expect(queryUseCaseSuggestions).toHaveBeenCalledWith('fix staging build', { types: ['agent'], allowedSlugs: ['builder'], limit: 5 });
  });

  it('returns empty safely when the main-process suggestion source is unavailable', async() => {
    const query = new DirectUseCaseSuggestionQuery(async() => null);
    expect(await query.query('find skill', { types: ['skill'], limit: 4 })).toEqual([]);
  });
});
