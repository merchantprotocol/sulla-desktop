// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import '../../Support/TestHomeEnv';
import { InheritedModelUnavailableError, modelRouter } from '../../../languagemodels/modelRouter';
import type { ModelCandidate } from '../../../languagemodels/modelRouter';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

const inherited = { provider: 'codex', model: 'gpt-6.2-sol' };
const replacement = { provider: 'claude-code', model: 'claude-current' };

async function resolveContainerModel(metadata: Record<string, unknown>): Promise<ModelCandidate | undefined> {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  return service.resolveConversationContainerModel({ metadata, messages: [] } as any);
}

afterEach(() => vi.restoreAllMocks());

describe('conversation container inherited model fallback', () => {
  it('chooses the normal route from the thread model slot after confirmed removal', async() => {
    // risk: a stale inherited route prevents the conversation container from starting on its resolved fallback.
    vi.spyOn(modelRouter, 'checkInheritedResume').mockRejectedValue(new InheritedModelUnavailableError(inherited, 'model-unavailable'));
    const resolve = vi.spyOn(modelRouter, 'resolve').mockResolvedValue([replacement]);

    await expect(resolveContainerModel({ inheritedResumeModel: inherited, modelSlot: 'subconscious' })).resolves.toEqual(replacement);
    expect(resolve).toHaveBeenCalledWith('subconscious', { mode: 'list' });
  });

  it('keeps an explicit pin exact when the inherited route is unavailable', async() => {
    // risk: handling stale inheritance accidentally relaxes a user-selected provider/model pin.
    vi.spyOn(modelRouter, 'checkInheritedResume').mockRejectedValue(new InheritedModelUnavailableError(inherited, 'effort-unavailable'));
    const pinError = new Error('pinned model unavailable');
    const resolve = vi.spyOn(modelRouter, 'resolve').mockRejectedValue(pinError);
    const metadata = {
      inheritedResumeModel: inherited,
      modelSlot: 'primary',
      agent: { provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' },
    };

    await expect(resolveContainerModel(metadata)).rejects.toBe(pinError);
    expect(resolve).toHaveBeenCalledWith('agents', { mode: 'pin', provider: 'codex', model: 'gpt-6.2-sol', effort: 'high' });
  });
});
