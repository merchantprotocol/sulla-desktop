// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import {
  AgentTranscriptStorageController,
  AgentTranscriptStorageInputParser,
  type AgentTranscriptStorageUsage,
} from '@pkg/composables/preferences/AgentTranscriptStorageSettings';
import { AgentTranscriptStorageSettingsReader } from '@pkg/agent/services/AgentTranscriptStorageSettingsReader';
import {
  AGENT_TRANSCRIPT_CAP_GB_SETTING,
  AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING,
  AgentTranscriptStorageSettingsNormalizer,
} from '@pkg/shared/storageRetentionSettingsContract';

class MemoryStore {
  readonly data = new Map<string, unknown>();
  failSet = false;
  async get(key: string, fallback: unknown) { return this.data.has(key) ? this.data.get(key) : fallback; }
  async set(key: string, value: unknown) {
    if (this.failSet) throw new Error('redis down');
    this.data.set(key, value);
  }
}

const usage: AgentTranscriptStorageUsage = { totalBytes: 3 * 1024 ** 3, rowCount: 10, capBytes: 2 * 1024 ** 3, lastPruneAt: null, lastReturnedBytes: 0 };

function controller(store = new MemoryStore(), usageSource = { getAgentTranscriptStorageUsage: async() => usage }) {
  let tick: (() => void) | undefined;
  const instance = new AgentTranscriptStorageController(
    store as never,
    usageSource,
    { every: (_ms, run) => { tick = run; return () => { tick = undefined; }; } },
    { isVisible: () => true },
  );
  return { instance, store, tick: () => tick?.() };
}

// Story: Jonathon's cap and age settings are refused when unusable so a typo can't disable or break the cap
// Asked: 2026-12-23 · Source: Feature Brief "Agent transcripts stay under a size cap" T1/Break-it (cap 0/negative/text/huge)
// Catches: a cap of 0, negative, text, below 0.5 GB or huge being accepted and saved
describe('S3 bad input is refused (Settings card)', () => {
  const parser = new AgentTranscriptStorageInputParser();
  it.each(['', 'abc', '-1', '0', '0.4', '1025', '1e3', '0x10', 'NaN', '2 GB'])('refuses cap %j', text => {
    expect(parser.parseCapGb(text).ok).toBe(false);
  });
  it.each(['0.5', '2', ' 1024 '])('accepts cap %j', text => {
    expect(parser.parseCapGb(text).ok).toBe(true);
  });
  it.each(['', 'x', '0', '-3', '1.5', '366', '1e2'])('refuses age %j', text => {
    expect(parser.parseMaxAgeDays(text).ok).toBe(false);
  });
  it.each(['1', '7', '365'])('accepts age %j', text => {
    expect(parser.parseMaxAgeDays(text).ok).toBe(true);
  });

  it('keeps the previous saved cap when a bad value is typed', async() => {
    const { instance, store } = controller();
    await instance.reload();
    await instance.saveCapText('5');
    expect(await instance.saveCapText('-2')).toBe(5);
    expect(store.data.get(AGENT_TRANSCRIPT_CAP_GB_SETTING)).toBe(5);
    expect(instance.capError.value).not.toBe('');
  });
});

// Story: A bad or hand-edited stored setting falls back to safe defaults (2 GB / 7 days) and out-of-range values are clamped
// Asked: 2026-12-23 · Source: Feature Brief Break-it (cap 0 / negative / text / huge) + T4
// Catches: the server pruning with cap 0, NaN, or no cap because of a corrupt setting
describe('S3 server-side normalization', () => {
  const normalizer = new AgentTranscriptStorageSettingsNormalizer();
  it('turns junk into the defaults and clamps ranges', () => {
    expect(normalizer.normalize({ agentTranscriptCapGb: 'abc', agentTranscriptMaxAgeDays: 'x' })).toEqual({ agentTranscriptCapGb: 2, agentTranscriptMaxAgeDays: 7 });
    expect(normalizer.normalizeCapGb(0)).toBe(2);
    expect(normalizer.normalizeCapGb(-4)).toBe(2);
    expect(normalizer.normalizeCapGb(NaN)).toBe(2);
    expect(normalizer.normalizeCapGb(0.1)).toBe(0.5);
    expect(normalizer.normalizeCapGb(99999)).toBe(1024);
    expect(normalizer.normalizeMaxAgeDays(0)).toBe(7);
    expect(normalizer.normalizeMaxAgeDays(9999)).toBe(365);
    expect(normalizer.normalizeMaxAgeDays(2.4)).toBe(2);
  });
  it('null means no cap and has no byte limit', () => {
    expect(normalizer.normalizeCapGb(null)).toBeNull();
    expect(normalizer.capBytes(null)).toBeNull();
    expect(normalizer.capBytes(2)).toBe(2 * 1024 ** 3);
  });
});

// Story: Changing the cap or age in Settings applies on the next retention run (within a minute) with no restart
// Asked: 2026-12-23 · Source: Feature Brief T1 ("Saving takes effect within 1 minute, no restart") and T4
// Catches: the cap/age being read once at startup, so a Settings save is ignored until restart
describe('S3 setting change applies without restart', () => {
  it('the retention settings reader sees a value saved from the card on the very next read', async() => {
    const { instance, store } = controller();
    const reader = new AgentTranscriptStorageSettingsReader({ ready: true, get: (k, d) => store.get(k, d) }, undefined);
    expect((await reader.read()).capBytes).toBe(2 * 1024 ** 3);
    await instance.saveCapText('6');
    await instance.saveMaxAgeText('3');
    const limits = await reader.read();
    expect(limits.capBytes).toBe(6 * 1024 ** 3);
    expect(limits.settings.agentTranscriptMaxAgeDays).toBe(3);
    expect(store.data.get(AGENT_TRANSCRIPT_MAX_AGE_DAYS_SETTING)).toBe(3);
  });

  it('"No cap" saved from the card reaches the reader as no cap, and turning it off restores the last cap', async() => {
    const { instance, store } = controller();
    const reader = new AgentTranscriptStorageSettingsReader({ ready: true, get: (k, d) => store.get(k, d) });
    await instance.saveCapText('8');
    await instance.setNoCap(true);
    expect((await reader.read()).capBytes).toBeNull();
    await instance.setNoCap(false);
    expect((await reader.read()).capBytes).toBe(8 * 1024 ** 3);
  });

  it('before settings finish loading the reader uses the safe defaults, never "no cap"', async() => {
    const reader = new AgentTranscriptStorageSettingsReader({ ready: false, get: async() => null });
    const limits = await reader.read();
    expect(limits.capBytes).toBe(2 * 1024 ** 3);
    expect(limits.settings.agentTranscriptMaxAgeDays).toBe(7);
  });
});

// Story: The Settings card shows current transcript usage next to the cap, and saves both values
// Asked: 2026-12-23 · Source: Feature Brief T1 ("current usage shown next to it", age becomes a setting per T4)
// Catches: the card not showing usage, saving the wrong value, or showing a saved value as saved when the save failed
describe('S6 Settings card behaviour', () => {
  it('shows measured usage against the cap and refreshes it on the timer', async() => {
    let bytes = usage.totalBytes;
    const { instance, tick } = controller(new MemoryStore(), { getAgentTranscriptStorageUsage: async() => ({ ...usage, totalBytes: bytes }) });
    expect(instance.usageLine()).toContain('Measuring');
    await instance.start();
    expect(instance.usageLine()).toContain('Using 3 GB of 2 GB');
    bytes = 1024 ** 3;
    tick();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(instance.usageLine()).toContain('Using 1 GB of 2 GB');
    instance.stop();
  });

  it('says usage is unavailable instead of inventing a number when the readout fails', async() => {
    const { instance } = controller(new MemoryStore(), { getAgentTranscriptStorageUsage: async() => { throw new Error('ipc down'); } });
    await instance.refreshUsage();
    expect(instance.usageLine()).toBe('Usage unavailable');
  });

  it('saves the cap and the age, loads them back, and rolls back when the store rejects the save', async() => {
    const { instance, store } = controller();
    await instance.saveCapText('4');
    await instance.saveMaxAgeText('14');
    await instance.reload();
    expect([instance.capGb.value, instance.maxAgeDays.value]).toEqual([4, 14]);
    store.failSet = true;
    await instance.saveCapText('9');
    await instance.saveMaxAgeText('30');
    expect([instance.capGb.value, instance.maxAgeDays.value]).toEqual([4, 14]);
    expect(instance.capError.value).toContain('Could not save');
    expect(instance.maxAgeError.value).toContain('Could not save');
  });
});
