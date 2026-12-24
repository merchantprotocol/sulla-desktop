// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  requireBrokeredContainerAuth: (context: { providerConfig?: unknown }) => context.providerConfig,
}));
vi.mock('../../../languagemodels/ModelCliStartAdmission', () => ({
  ModelCliStartAdmission: class {},
}));

import { CodexRateLimitProbe } from '../../../app/Services/ProviderUsage/CodexRateLimitProbe';

function fixture(start: (signal: AbortSignal, priority: string, spawn: () => unknown) => Promise<unknown>, providerConfig: Record<string, unknown> = { environment: {} }) {
  const spawn = vi.fn();
  const transport = {
    context: vi.fn(async() => ({ runtime: 'container', providerConfig })),
    spawn,
    terminate: vi.fn(),
  };
  const probe = new CodexRateLimitProbe(
    { normalize: vi.fn() } as any,
    () => transport as any,
    vi.fn(),
    () => '/synthetic/runtime',
    () => new Date('2026-12-23T12:00:00.000Z'),
    { start: vi.fn(start) } as any,
    25,
  );
  return { probe, spawn };
}

describe('Codex rate-limit probe wake admission', () => {
  // Story: Jonathon's background Codex quota reads obey the shared wake/start gate
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: an automatic quota probe spawning Codex after wake admission rejects it
  it('returns null without spawning when admission rejects the start', async() => {
    const { probe, spawn } = fixture(async() => { throw new Error('synthetic admission rejection'); });
    expect(await probe.capture()).toBeNull();
    expect(spawn).not.toHaveBeenCalled();
  });

  // Story: Jonathon's admitted background Codex quota read starts with automatic priority
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: the probe bypassing admission or using interactive priority
  it('spawns only through admission with automatic priority', async() => {
    const priorities: string[] = [];
    const { probe, spawn } = fixture(async(_signal, priority, factory) => {
      priorities.push(priority);
      factory();
      throw new Error('stop after observing admitted spawn');
    });
    expect(await probe.capture()).toBeNull();
    expect(priorities).toEqual(['automatic']);
    expect(spawn).toHaveBeenCalledOnce();
  });

  // Story: Jonathon's Codex quota probe does not start app-server when the connected Codex provider is the Sulla bridge.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5
  // Catches: a redundant app-server launch failing bridge-backed Heartbeat quota reads.
  it('skips app-server entirely in provider bridge mode', async() => {
    const admission = vi.fn(async() => { throw new Error('admission must not run'); });
    const { probe, spawn } = fixture(admission, { environment: {}, codexConfigOverrides: ['model_providers.sulla.base_url="http://synthetic"'] });
    expect(await probe.capture()).toBeNull();
    expect(admission).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

});
