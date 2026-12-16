// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import '../../Support/TestHomeEnv';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createAntigravityService } from '@pkg/agent/languagemodels/AntigravityService';
import { providerSessionStore } from '@pkg/agent/languagemodels/providerSessionStore';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

describe('CLI agent (Antigravity) session id authority', () => {
  afterEach(() => vi.restoreAllMocks());

  it('stops resuming a remembered session once the launcher dropped it from the durable store', async() => {
    // risk: availability — the cached Antigravity service kept resuming a session a fresh container's empty ~/.gemini lacks
    const durable = new Map<string, string>();
    vi.spyOn(providerSessionStore, 'get').mockImplementation(async key => durable.get(key));
    vi.spyOn(providerSessionStore, 'set').mockImplementation(async(key, value) => { durable.set(key, value) });
    vi.spyOn(providerSessionStore, 'delete').mockImplementation(async key => { durable.delete(key) });
    const service = createAntigravityService() as any;

    await service.setSession('container:job-1', 'session-1');
    expect([...durable.keys()]).toEqual(['antigravity_session:container:job-1']);
    await expect(service.getSession('container:job-1')).resolves.toBe('session-1');

    durable.clear(); // ContainerProviderSessionReset at the next container launch
    await expect(service.getSession('container:job-1')).resolves.toBeUndefined();

    // The evicted memory copy must not resurface when the store later fails.
    vi.spyOn(providerSessionStore, 'get').mockRejectedValue(new Error('store unavailable'));
    await expect(service.getSession('container:job-1')).resolves.toBeUndefined();
  });

  it('falls back to its in-process copy only while the durable store is unavailable', async() => {
    // risk: availability — a brief Redis/file outage must not discard a live session mid-conversation
    const service = createAntigravityService() as any;
    vi.spyOn(providerSessionStore, 'set').mockResolvedValue(undefined);
    await service.setSession('container:job-2', 'session-2');
    vi.spyOn(providerSessionStore, 'get').mockRejectedValue(new Error('store unavailable'));

    await expect(service.getSession('container:job-2')).resolves.toBe('session-2');
  });
});
