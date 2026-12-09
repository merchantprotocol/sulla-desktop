// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// The real ModelRouter and compatibility gate over a fixed live catalog. Only
// the worker-image CLI version source and settings storage are faked.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  saved:    null as any,
  versions: {} as Record<string, string | Error>,
}));

vi.mock('../../../database/models/SullaSettingsModel', () => ({ SullaSettingsModel: {
  get: vi.fn(async(key: string, fallback: unknown) => key === 'modelRouting' ? structuredClone(f.saved) : fallback),
  set: vi.fn(async() => undefined),
} }));
vi.mock('../../../languagemodels/index', () => ({ PROVIDER_FACTORIES: { 'claude-code': {}, codex: {}, antigravity: {} } }));
vi.mock('../../../tools/models/shared', () => ({ getCliStatus: async() => ({ required: true, installed: false }) }));
vi.mock('@pkg/backend/providerCliUpdates', () => ({
  getWorkerImageCliVersion: async(provider: string) => {
    const version = f.versions[provider];
    if (version instanceof Error) throw version;
    return version;
  },
}));

import { ModelRouter } from '../../../languagemodels/modelRouter';

const models: Record<string, any[]> = {
  'claude-code': [{ id: 'claude-opus-5-5', name: 'Opus 5.5', minimumClientVersion: '2.1.280' }],
  antigravity:   [{ id: 'antigravity', name: 'Auto (Antigravity default)' }],
  codex:         [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', minimumClientVersion: '0.160.0' }],
};
const providerService = (connected: string[]) => ({
  getAvailableProviders: async() => connected.map(id => ({ id, connected: true, accessMethod: 'subscription' })),
  getModelsForProvider:  async(id: string) => models[id] ?? [],
});
const router = (connected = ['claude-code', 'codex']) => new ModelRouter(() => providerService(connected));
const missingImage = () => new Error('the claude-code CLI version check in the worker image failed: exit 125: Unable to find image locally');

describe('model routing over per-candidate client compatibility', () => {
  beforeEach(() => {
    const row = (provider: string) => ({ provider, class: 'frontier', enabled: true });
    f.saved = {
      agentsList:       ['claude-code', 'codex'].map(row),
      subconsciousList: [],
      classes:          {
        frontier: [{ provider: 'claude-code', model: 'claude-opus-5-5' }, { provider: 'codex', model: 'gpt-6.2-sol' }],
        standard: [], fast: [], coding: [], local: [],
      },
      followProviderOrder: {},
      neverUse:            [],
    };
    f.versions = { 'claude-code': '2.1.327', codex: '0.170.0' };
  });

  it('routes a Claude-only install with no approved CLI selection to claude-code/claude-opus-5-5', async() => {
    // risk: the default Sulla agent cannot answer on a Claude-only install
    f.saved.agentsList = [{ provider: 'claude-code', class: 'frontier', enabled: true }];
    await expect(router(['claude-code']).resolve('agents')).resolves.toEqual([{ provider: 'claude-code', model: 'claude-opus-5-5' }]);
    await expect(router(['claude-code']).resolve('agents', { mode: 'pin', provider: 'claude-code', model: 'claude-opus-5-5' }))
      .resolves.toEqual([{ provider: 'claude-code', model: 'claude-opus-5-5' }]);
  });

  it('routes Antigravity role and list choices across desktop, agents, and subconscious', async() => {
    const antigravity = { provider: 'antigravity', model: 'antigravity' };
    const codex = { provider: 'codex', model: 'gpt-6.2-sol' };
    f.saved.classes = { frontier: [antigravity], standard: [codex], fast: [antigravity], coding: [antigravity], local: [] };
    f.saved.agentsList = [{ provider: 'antigravity', class: 'coding', enabled: true }];
    f.saved.subconsciousList = f.saved.agentsList;
    const subject = router(['antigravity', 'codex']);

    await expect(subject.resolve('desktop', { mode: 'class', class: 'fast' })).resolves.toEqual([antigravity]);
    await expect(subject.resolve('desktop')).resolves.toEqual([antigravity]);
    await expect(subject.resolve('agents', { mode: 'class', class: 'fast' })).resolves.toEqual([antigravity]);
    await expect(subject.resolve('subconscious')).resolves.toEqual([antigravity]);
  });

  it('uses each saved role’s order and waterfalls to the next available choice', async() => {
    const claude = { provider: 'claude-code', model: 'claude-opus-5-5' };
    const codex = { provider: 'codex', model: 'gpt-6.2-sol' };
    const antigravity = { provider: 'antigravity', model: 'antigravity' };
    f.saved.classes = {
      frontier: [antigravity, claude, codex],
      standard: [claude, codex, antigravity],
      fast: [codex, antigravity, claude],
      coding: [antigravity, codex, claude],
      local: [],
    };
    const desktop = router(['antigravity', 'claude-code', 'codex']);
    for (const role of ['frontier', 'standard', 'fast', 'coding'] as const) {
      await expect(desktop.resolve('desktop', { mode: 'class', class: role })).resolves.toEqual(f.saved.classes[role]);
    }

    const background = router(['antigravity', 'claude-code', 'codex']);
    await expect(background.resolve('agents', { mode: 'class', class: 'frontier' })).resolves.toEqual([antigravity, claude, codex]);
    const disconnected = router(['claude-code', 'codex']);
    await expect(disconnected.resolve('desktop', { mode: 'class', class: 'coding' })).resolves.toEqual([codex, claude]);
  });

  it('skips a list candidate whose client check fails and routes the next connected one', async() => {
    // risk: one broken CLI takes down every agent turn
    f.versions['claude-code'] = missingImage();
    await expect(router().resolve('agents')).resolves.toEqual([{ provider: 'codex', model: 'gpt-6.2-sol' }]);
  });

  it('fails with every reason when no list candidate can run', async() => {
    // risk: a silent fallback to an unrelated default provider
    f.versions['claude-code'] = missingImage();
    f.versions.codex = '0.100.0';
    await expect(router().resolve('agents')).rejects.toThrow(/No configured model can run: claude-code\/claude-opus-5-5: claude-code client is not installed \(.*Unable to find image.*codex\/gpt-6.2-sol: .*requires client 0.160.0/);
  });

  it('keeps an explicit pin hard: it throws with the underlying reason instead of substituting', async() => {
    // risk: silent model substitution for an explicit pin
    f.versions['claude-code'] = missingImage();
    await expect(router().resolve('agents', { mode: 'pin', provider: 'claude-code', model: 'claude-opus-5-5' }))
      .rejects.toThrow(/claude-code client is not installed \(.*Unable to find image/);
  });
});
