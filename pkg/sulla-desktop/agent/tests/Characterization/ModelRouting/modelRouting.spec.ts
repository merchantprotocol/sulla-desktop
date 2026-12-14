// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// ModelRouter's production module reads the process-global provider factory table at import time.
// This narrow replacement is the only available seam; provider behavior itself is injected publicly below.
vi.mock('../../../languagemodels/index', () => ({ PROVIDER_FACTORIES: { openai: {}, anthropic: {} } }));
import { SullaSettingsModel } from '../../../database/models/SullaSettingsModel';
import { Interrupted } from '../../../languagemodels/failures';
import { CliFaultError, CliHandoffFailure, markSullaInternalFault } from '../../../languagemodels/cliFaultRecovery';
import { BACKOFF_FREE_FAILURES, ModelRouter, backoffMs, type EditableState } from '../../../languagemodels/modelRouter';
import { InfrastructureFailure, classifyLLMFailure } from '../../../languagemodels/providerRecovery';

const state: EditableState = {
  agentsList: [
    { provider: 'openai', class: 'standard', enabled: true },
    { provider: 'anthropic', class: 'standard', enabled: true },
  ],
  subconsciousList: [],
  classes: {
    frontier: [], fast: [], coding: [], subconscious: [], local: [],
    standard: [{ provider: 'openai', model: 'top' }, { provider: 'anthropic', model: 'next' }],
  },
  followProviderOrder: { frontier: true, standard: true, fast: true, coding: true, subconscious: true, local: true },
  neverUse: [],
};

function router(): ModelRouter {
  return new ModelRouter(() => ({
    getAvailableProviders: async () => [
      { id: 'openai', connected: true }, { id: 'anthropic', connected: true },
    ],
    getModelsForProvider: async (id: string) => [{ id: id === 'openai' ? 'top' : 'next' }],
  }));
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-11-03T00:00:00Z'));
  vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, fallback: any) => key === 'modelRouting' ? state : fallback);
  vi.spyOn(SullaSettingsModel, 'set').mockResolvedValue(undefined as never);
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers() });

describe('BL-044 provider health is a temporary routing hint', () => {
  it('gives the first failures free and grows backoff only with consecutive provider failures', () => {
    fc.assert(fc.property(fc.integer({ min: 0, max: 30 }), failures => {
      const delay = backoffMs(failures);
      if (failures <= BACKOFF_FREE_FAILURES) expect(delay).toBe(0);
      else expect(delay).toBeGreaterThan(0);
      expect(backoffMs(failures + 1)).toBeGreaterThanOrEqual(delay);
    }));
  });

  it('one success fully resets any failure history', async () => {
    await fc.assert(fc.asyncProperty(fc.integer({ min: 1, max: 12 }), async failures => {
      const subject = router();
      for (let i = 0; i < failures; i++) await subject.markFailure('openai', new Error('provider unavailable'));
      await subject.markSuccess('openai');
      expect(await subject.isUnavailable('openai')).toBe(false);
      for (let i = 0; i < BACKOFF_FREE_FAILURES; i++) await subject.markFailure('openai', new Error('provider unavailable'));
      expect(await subject.isUnavailable('openai')).toBe(false);
    }));
  });

  it('never changes provider health for interruption, abort, infrastructure, or handoff failures', async () => {
    const subject = router();
    const internal = markSullaInternalFault(new CliFaultError('spawn', 'spawn failed'));
    const failures = [new Interrupted('openai'), Object.assign(new Error('aborted'), { name: 'AbortError' }), new InfrastructureFailure('container lifecycle'), internal, new CliHandoffFailure('transport', internal)];
    for (const error of failures) {
      expect(['interrupted', 'infrastructure']).toContain(classifyLLMFailure(error).kind);
      await subject.markFailure('openai', error);
    }
    expect(await subject.isUnavailable('openai')).toBe(false);
  });

  it('starts each message at the configured top healthy provider and never returns no provider when all are backed off', async () => {
    const subject = router();
    expect((await subject.resolve('agents'))[0]).toEqual({ provider: 'openai', model: 'top' });
    for (let i = 0; i <= BACKOFF_FREE_FAILURES; i++) await subject.markFailure('openai', new Error('down'));
    expect((await subject.resolve('agents'))[0]?.provider).toBe('anthropic');
    for (let i = 0; i <= BACKOFF_FREE_FAILURES; i++) await subject.markFailure('anthropic', new Error('down'));
    expect(await subject.resolve('agents')).toEqual([{ provider: 'openai', model: 'top' }, { provider: 'anthropic', model: 'next' }]);
  });

  it('an explicit request is a hard pin with no alternate-provider candidates', async () => {
    const subject = router();
    expect(await subject.resolve('agents', { mode: 'pin', provider: 'anthropic', model: 'next' })).toEqual([{ provider: 'anthropic', model: 'next' }]);
    expect((await subject.resolve('agents'))[0]?.provider).toBe('openai');
  });

  it('a pin to a model the validated catalog does not advertise is refused, never swapped for another route', async () => {
    // risk: data accuracy, because an explicit human choice must not silently run on a different provider or model.
    await expect(router().resolve('agents', { mode: 'pin', provider: 'anthropic', model: 'fixed' })).rejects.toThrow('Model anthropic/fixed is unavailable in the validated catalog; saved pin retained');
  });

  it('matches the consecutive-failure reset model across random health event sequences', async () => {
    type Event = 'provider-fail' | 'provider-success' | 'internal-error' | 'clock-advance';
    await fc.assert(fc.asyncProperty(fc.array(fc.constantFrom<Event>('provider-fail', 'provider-success', 'internal-error', 'clock-advance'), { minLength: 1, maxLength: 80 }), async events => {
      const subject = router(); let consecutive = 0; let now = Date.now(); let unavailableUntil = 0;
      for (const event of events) {
        if (event === 'provider-fail') { consecutive++; unavailableUntil = now + backoffMs(consecutive); await subject.markFailure('openai', new Error('provider down')) }
        else if (event === 'provider-success') { consecutive = 0; unavailableUntil = 0; await subject.markSuccess('openai') }
        else if (event === 'internal-error') await subject.markFailure('openai', new InfrastructureFailure('runtime'));
        else { now += 1_000; vi.advanceTimersByTime(1_000) }
        expect(await subject.isUnavailable('openai')).toBe(unavailableUntil > now);
      }
    }), { numRuns: Number.parseInt(process.env.FC_NUM_RUNS ?? '50', 10) });
  });
});

// Connection metadata is a routing hint, never an authentication grant.
describe('vault discovery outages', () => {
  it('tries configured unknown-status providers through their normal authenticated execution path', async () => {
    const subject = new ModelRouter(() => ({
      getAvailableProviders: async () => [{ id: 'openai', connected: false, connectionStatus: 'unknown' }, { id: 'anthropic', connected: false }],
      getModelsForProvider: async (id: string) => [{ id: id === 'openai' ? 'top' : 'next' }],
    }));
    // risk: availability, because a status-lookup outage must not hide a configured provider; a plain disconnect still does.
    expect(await subject.resolve('agents')).toEqual([{ provider: 'openai', model: 'top' }]);
    expect((await subject.providerInfo()).find(provider => provider.id === 'openai')).toMatchObject({ connected: false, status: 'error' });
  });
});

describe('top-level Subconscious role lane routing', () => {
  it('routes subconscious directly from classes.subconscious when configured, with effort and backoff', async () => {
    const subState: EditableState = {
      ...state,
      subconsciousList: [{ provider: 'anthropic', class: 'standard', enabled: true }],
      classes: {
        ...state.classes,
        subconscious: [
          { provider: 'openai', model: 'top', effort: 'low' },
          { provider: 'anthropic', model: 'next' },
        ],
      },
    };
    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, fallback: any) => key === 'modelRouting' ? subState : fallback);
    const subject = router();
    expect(await subject.resolve('subconscious')).toEqual([
      { provider: 'openai', model: 'top', effort: 'low' },
      { provider: 'anthropic', model: 'next' },
    ]);
    for (let i = 0; i <= BACKOFF_FREE_FAILURES; i++) await subject.markFailure('openai', new Error('down'));
    expect((await subject.resolve('subconscious'))[0]).toEqual({ provider: 'anthropic', model: 'next' });
  });

  it('falls back to legacy subconsciousList and then fast/standard when classes.subconscious is empty', async () => {
    const legacyState: EditableState = {
      ...state,
      subconsciousList: [{ provider: 'anthropic', class: 'standard', enabled: true }],
    };
    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, fallback: any) => key === 'modelRouting' ? legacyState : fallback);
    expect(await router().resolve('subconscious')).toEqual([{ provider: 'anthropic', model: 'next' }]);

    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, fallback: any) => key === 'modelRouting' ? state : fallback);
    // When both classes.subconscious and subconsciousList are empty, falls back along subconscious → fast → standard.
    expect(await router().resolve('subconscious')).toEqual([
      { provider: 'openai', model: 'top' },
      { provider: 'anthropic', model: 'next' },
    ]);
  });

  it('falls through stale disconnected legacy rows and blocked subconscious lane entries to runnable fast/standard models', async () => {
    const staleLegacyState: EditableState = {
      ...state,
      subconsciousList: [{ provider: 'openai', class: 'standard', enabled: true }],
      classes: {
        ...state.classes,
        subconscious: [{ provider: 'openai', model: 'top' }],
        fast:         [{ provider: 'anthropic', model: 'next' }],
      },
    };
    vi.spyOn(SullaSettingsModel, 'get').mockImplementation(async (key: string, fallback: any) => key === 'modelRouting' ? staleLegacyState : fallback);
    const partialConnected = new ModelRouter(() => ({
      getAvailableProviders: async () => [
        { id: 'openai', connected: false },
        { id: 'anthropic', connected: true },
      ],
      getModelsForProvider: async (id: string) => [{ id: id === 'openai' ? 'top' : 'next' }],
    }));
    expect(await partialConnected.resolve('subconscious')).toEqual([{ provider: 'anthropic', model: 'next' }]);
    expect(() => partialConnected.validatePatch({ agentsList: [{ provider: 'anthropic', class: 'subconscious', enabled: true }] })).toThrow(/Unknown model class/);
  });
});
