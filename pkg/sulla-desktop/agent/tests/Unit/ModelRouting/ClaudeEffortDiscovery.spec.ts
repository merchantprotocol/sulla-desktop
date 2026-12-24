// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { listClaudeCodeModels } from '@pkg/agent/languagemodels/claudeModelCatalog';
import type { SharedCatalogModel } from '@pkg/agent/languagemodels/sharedModelCatalog';

// Claude effort levels come from the Cloud shared catalog (the listing authority); the
// desktop no longer parses `claude --help`. These specs cover that mapping.
const f = vi.hoisted(() => ({ listModels: vi.fn(), runCommand: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/sharedModelCatalog', () => ({ sharedModelCatalog: { listModels: f.listModels } }));
vi.mock('@pkg/agent/tools/util/CommandRunner', () => ({ runCommand: f.runCommand }));

const opus = (models: Awaited<ReturnType<typeof listClaudeCodeModels>>) => models.find(model => model.id === 'opus');
const catalog = (...models: SharedCatalogModel[]) => f.listModels.mockResolvedValue(models);

beforeEach(() => { f.listModels.mockReset(); f.runCommand.mockReset() });

describe('Claude effort discovery', () => {
  it('offers exactly the efforts and default the shared catalog lists for a model', async() => {
    // risk: data accuracy — a wrong effort list lets a user pick a level the Claude CLI rejects at launch.
    catalog({ id: 'opus', name: 'Opus', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultReasoningEffort: 'high' });

    const model = opus(await listClaudeCodeModels());

    expect(f.listModels).toHaveBeenCalledWith('claude-code');
    expect(model?.efforts).toEqual([{ id: 'low' }, { id: 'medium' }, { id: 'high' }, { id: 'xhigh' }, { id: 'max' }]);
    expect(model?.defaultEffort).toBe('high');
    expect(f.runCommand).not.toHaveBeenCalled();
  });

  it('keeps a model without catalog effort support unsupported instead of inventing levels', async() => {
    // risk: data accuracy — inventing efforts for a model that has none sends an invalid --effort flag.
    catalog({ id: 'opus', name: 'Opus' });

    const model = opus(await listClaudeCodeModels());

    expect(model).toBeDefined();
    expect(model).not.toHaveProperty('efforts');
    expect(model).not.toHaveProperty('defaultEffort');
  });

  it('presents the catalog auto entry as automatic selection', async() => {
    // risk: routing — the auto entry must stay distinguishable from an exact model pin.
    catalog({ id: 'claude-code', name: 'Auto (Claude picks)', selectionMode: 'auto' }, { id: 'opus', name: 'Opus', selectionMode: 'exact' });

    const models = await listClaudeCodeModels();

    expect(models.map(model => [model.id, model.selectionMode])).toEqual([['claude-code', 'automatic'], ['opus', 'exact']]);
  });

  it('returns no models when the catalog has none for Claude', async() => {
    // risk: availability — an empty catalog must not fall back to a stale bundled list.
    catalog();

    await expect(listClaudeCodeModels()).resolves.toEqual([]);
  });
});
