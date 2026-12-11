// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { AntigravityModelCatalog, resolveAntigravityModelAndEffort } from '../../../languagemodels/AntigravityModelCatalog';
import { effectiveModelChoice } from '../../../languagemodels/threadModelChoice';
import { assertWorkerSubscription } from '../../../languagemodels/workerSubscriptionGuard';

import { workflowCompany } from '@pkg/shared/productOwnerWorkflow';

const SAMPLE_AGY_MODELS = [
  'Fetching available models...',
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-neon-medium\tGemini 4 Neon (Medium)',
  'gemini-4-neon-low\tGemini 4 Neon (Low)',
  'gemini-4-carbon-medium\tGemini 4 Carbon (Medium)',
  'gemini-4-carbon-high\tGemini 4 Carbon (High)',
  'gemini-4-carbon-low\tGemini 4 Carbon (Low)',
  'gemini-pro-orchestrator-neon\tOrchestrator (Neon)',
  'claude-opus-5-5-low\tClaude Opus 5.5 (Low)',
  'claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n');

describe('AntigravityModelCatalog', () => {
  it('groups effort-suffixed agy models into exact models with ordered efforts and defaults', () => {
    const models = AntigravityModelCatalog.parseModelsOutput(SAMPLE_AGY_MODELS);
    expect(models.map(m => m.id)).toEqual([
      'gemini-4-neon',
      'gemini-4-carbon',
      'gemini-pro-orchestrator-neon',
      'claude-opus-5-5',
    ]);
    expect(models[0]).toMatchObject({
      id:            'gemini-4-neon',
      name:          'Gemini 4 Neon',
      defaultEffort: 'high',
      efforts:       expect.arrayContaining([
        expect.objectContaining({ id: 'low' }),
        expect.objectContaining({ id: 'medium' }),
        expect.objectContaining({ id: 'high' }),
        expect.objectContaining({ id: 'xhigh' }),
      ]),
    });
    expect(models[0].efforts?.map(e => e.id)).toEqual(['low', 'medium', 'high', 'xhigh']);
    expect(models[1]).toMatchObject({ id: 'gemini-4-carbon', defaultEffort: 'medium' });
    expect(models[1].efforts?.map(e => e.id)).toEqual(['low', 'medium', 'high']);
    expect(models[2]).toEqual({ id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)' });
    expect(models[3]).toMatchObject({ id: 'claude-opus-5-5', name: 'Claude Opus 5.5', defaultEffort: 'medium' });
  });

  it('resolves base+effort, legacy suffixed IDs, and Auto sentinel cleanly', () => {
    expect(resolveAntigravityModelAndEffort('gemini-4-neon', 'xhigh')).toEqual({ modelId: 'gemini-4-neon', thoughtLevel: 'xhigh' });
    expect(resolveAntigravityModelAndEffort('gemini-4-neon-xhigh')).toEqual({ modelId: 'gemini-4-neon', thoughtLevel: 'xhigh' });
    expect(resolveAntigravityModelAndEffort('gemini-4-neon-low', 'high')).toEqual({ modelId: 'gemini-4-neon', thoughtLevel: 'high' });
    expect(resolveAntigravityModelAndEffort('gemini-pro-orchestrator-neon')).toEqual({ modelId: 'gemini-pro-orchestrator-neon' });
    expect(resolveAntigravityModelAndEffort('antigravity')).toEqual({});
    expect(resolveAntigravityModelAndEffort('antigravity', 'medium')).toEqual({ thoughtLevel: 'medium' });
  });

  it('caches discovered models and clears the cache on reset', async() => {
    const run = vi.fn(async() => ({ exitCode: 0, stdout: SAMPLE_AGY_MODELS, stderr: '' }));
    const catalog = new AntigravityModelCatalog({ run });

    const first = await catalog.list();
    const second = await catalog.list();
    expect(first).toHaveLength(4);
    expect(second).toHaveLength(4);
    expect(run).toHaveBeenCalledTimes(1);

    catalog.clear();
    await catalog.list();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('strips ANSI escapes, accepts multi-space separators, and reuses seedFromOutput without re-running agy', async() => {
    const ansiOutput = [
      'ID  NAME',
      '\u001b[36mgemini-4-neon-high\u001b[0m  Gemini 4 Neon (High)',
      '\u001b[36mgemini-4-neon-xhigh\u001b[0m\t\u001b[1mGemini 4 Neon (XHigh)\u001b[0m',
    ].join('\n');
    const run = vi.fn(async() => ({ exitCode: 0, stdout: ansiOutput, stderr: '' }));
    const catalog = new AntigravityModelCatalog({ run });

    const seeded = catalog.seedFromOutput(ansiOutput);
    expect(seeded).toEqual([
      expect.objectContaining({
        id:            'gemini-4-neon',
        name:          'Gemini 4 Neon',
        defaultEffort: 'high',
        efforts:       [
          expect.objectContaining({ id: 'high' }),
          expect.objectContaining({ id: 'xhigh' }),
        ],
      }),
    ]);
    await expect(catalog.list()).resolves.toEqual(seeded);
    expect(run).not.toHaveBeenCalled();
  });

  it('integrates Antigravity into cross-vendor company detection, worker subscription guard, and per-job effort routing', () => {
    expect(workflowCompany('antigravity', 'gemini-4-neon')).toBe('google');
    expect(workflowCompany('antigravity', 'gemini-pro-orchestrator-neon')).toBe('google');
    expect(workflowCompany('antigravity', 'claude-opus-5-5')).toBe('anthropic');
    expect(workflowCompany('antigravity')).toBe('google');

    expect(effectiveModelChoice({ model: 'gemini-4-neon', effort: 'xhigh' })).toEqual({
      mode:     'pin',
      provider: 'antigravity',
      model:    'gemini-4-neon',
      effort:   'xhigh',
    });
    expect(effectiveModelChoice({ provider: 'antigravity', model: 'claude-opus-5-5', effort: 'high' })).toEqual({
      mode:     'pin',
      provider: 'antigravity',
      model:    'claude-opus-5-5',
      effort:   'high',
    });

    const routedState = {
      metadata: {
        workerModelRoute: {
          version:     1,
          slug:        'coding-manager',
          agentId:     'agent-1',
          revision:    1,
          selected:    0,
          candidates:  [{ provider: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }],
          connections: { antigravity: 'profile-gen-1' },
        },
      },
    } as any;
    expect(() => assertWorkerSubscription(routedState, 'antigravity', 'antigravity', 'profile-gen-1', 'oauth')).not.toThrow();
    expect(() => assertWorkerSubscription(routedState, 'antigravity', 'antigravity', 'profile-gen-2', 'oauth')).toThrow();
    expect(() => assertWorkerSubscription(routedState, 'antigravity', 'antigravity', 'profile-gen-1', 'api-key')).toThrow();
  });
});
