// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createCodexService } from '@pkg/agent/languagemodels/CodexService';
import { providerSessionStore } from '@pkg/agent/languagemodels/providerSessionStore';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

describe('Codex session id authority', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stops resuming a remembered thread once the launcher dropped it from the durable store', async() => {
    // risk: availability — the long-lived Codex service kept resuming a rollout that a fresh container's empty ~/.codex lacks
    const durable = new Map<string, string>();
    vi.spyOn(providerSessionStore, 'get').mockImplementation(async key => durable.get(key));
    vi.spyOn(providerSessionStore, 'set').mockImplementation(async(key, value) => { durable.set(key, value) });
    vi.spyOn(providerSessionStore, 'delete').mockImplementation(async key => { durable.delete(key) });
    const service = createCodexService('gpt-6-luna') as any;

    await service.setSession('thread-1', 'rollout-1');
    await expect(service.getSession('thread-1')).resolves.toBe('rollout-1');

    durable.clear(); // ContainerProviderSessionReset at the next container launch
    await expect(service.getSession('thread-1')).resolves.toBeUndefined();
  });

  it('falls back to its in-process copy only while the durable store is unavailable', async() => {
    // risk: availability — a brief Redis/file outage must not discard a live thread mid-conversation
    const service = createCodexService('gpt-6-luna') as any;
    vi.spyOn(providerSessionStore, 'set').mockResolvedValue(undefined);
    await service.setSession('thread-2', 'rollout-2');
    vi.spyOn(providerSessionStore, 'get').mockRejectedValue(new Error('store unavailable'));

    await expect(service.getSession('thread-2')).resolves.toBe('rollout-2');
  });
});
