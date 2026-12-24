// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { createAgentRecallQuery } from '@pkg/main/useCaseSuggestionIpc';
import {
  DirectUseCaseSuggestionQuery,
  IpcUseCaseSuggestionQuery,
  UseCaseSuggestionQueryResolver,
} from '../../../services/UseCaseSuggestionQueryClient';

describe('UseCaseSuggestionQueryClient', () => {
  it('crosses the dedicated recall channel with type and allowlist filters', async() => {
    // risk: process boundary — agent recall must query main-owned vectors via the recall IPC, not local state
    const items = [{ type: 'agent' as const, slug: 'writer', title: 'Writer', description: 'Writes', score: 0.84, reason: 'semantic match' }];
    const invoke = vi.fn(async() => ({ items, ms: 7 }));
    const query = new IpcUseCaseSuggestionQuery({ invoke });
    expect(await query.query('draft a memo', { types: ['agent'], allowedSlugs: ['writer'], limit: 50 })).toEqual(items);
    expect(invoke).toHaveBeenCalledWith('use-case-recall:query', 'draft a memo', { types: ['agent'], allowedSlugs: ['writer'], limit: 50 });
  });

  it('queries the main-process watcher directly without ipcRenderer and preserves type/allowlist/limit filters', async() => {
    // risk: main-process recall — when ipcRenderer is undefined, team and skill recall must still resolve through the watcher index.
    const watcher = {
      queryUseCaseSuggestions: vi.fn(async() => [
        { type: 'agent' as const, slug: 'builder', title: 'Builder', description: 'Builds code', score: 0.91, reason: 'keyword match' as const },
        { type: 'skill' as const, slug: 'git-ops', title: 'Git Ops', description: 'Git workflows', score: 0.82, reason: 'keyword match' as const },
        { type: 'workflow' as const, slug: 'nightly', title: 'Nightly', description: 'Not recallable', score: 0.99, reason: 'keyword match' as const },
        { type: 'agent' as const, slug: 'blocked', title: 'Blocked', description: 'Not allowlisted', score: 0.95, reason: 'keyword match' as const },
      ]),
    };
    const direct = new DirectUseCaseSuggestionQuery(createAgentRecallQuery(watcher));

    const agents = await direct.query('implement feature', { types: ['agent'], allowedSlugs: ['builder'], limit: 5 });
    expect(agents).toEqual([{ type: 'agent', slug: 'builder', title: 'Builder', description: 'Builds code', score: 0.91, reason: 'keyword match' }]);

    const skills = await direct.query('rebase branch', { types: ['skill'], limit: 2 });
    expect(skills).toEqual([{ type: 'skill', slug: 'git-ops', title: 'Git Ops', description: 'Git workflows', score: 0.82, reason: 'keyword match' }]);
  });

  it('resolves IPC when ipcRenderer.invoke exists and direct query when ipcRenderer is undefined', async() => {
    const invoke = vi.fn(async() => ({ items: [{ type: 'skill' as const, slug: 's1', title: 'S1', description: '', score: 0.8, reason: '' }], ms: 1 }));
    const directQuery = { query: vi.fn(async() => [{ type: 'agent' as const, slug: 'a1', title: 'A1', description: '', score: 0.9, reason: '' }]) };

    const rendererResolver = new UseCaseSuggestionQueryResolver({
      loadIpcRenderer: async() => ({ invoke }),
      loadDirectQuery: async() => directQuery,
    });
    const rendererQuery = await rendererResolver.resolve();
    expect(await rendererQuery.query('hello', { types: ['skill'], limit: 3 })).toHaveLength(1);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(directQuery.query).not.toHaveBeenCalled();

    const mainResolver = new UseCaseSuggestionQueryResolver({
      loadIpcRenderer: async() => undefined,
      loadDirectQuery: async() => directQuery,
    });
    const mainQuery = await mainResolver.resolve();
    expect(await mainQuery.query('hello', { types: ['agent'], limit: 3 })).toEqual([{ type: 'agent', slug: 'a1', title: 'A1', description: '', score: 0.9, reason: '' }]);
    expect(directQuery.query).toHaveBeenCalledTimes(1);
  });
});
