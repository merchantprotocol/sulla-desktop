// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { BudgetPolicyService } from '../../../services/BudgetPolicyService';
import { BudgetWorkerAdmission } from '../../../services/BudgetWorkerAdmission';

class MemorySettings {
  constructor(public value: unknown = null) {}
  async get(): Promise<unknown> { return this.value; }
  async set(_key: string, value: unknown): Promise<void> { this.value = value; }
}

describe('BudgetPolicyService', () => {
  it('reads the setting and treats expired priority as balanced without writing', async() => {
    // risk: stale human-first/sulla-first modes must not outlive their expiry
    const settings = new MemorySettings({ machine: { priority: 'sulla-first', priorityUntil: '2026-11-16T00:00:00Z' } });
    const service = new BudgetPolicyService(settings, 3000, () => Date.parse('2026-11-17T00:00:00Z'));
    expect((await service.read())?.machine?.priority).toBe('balanced');
    expect(settings.value).toEqual({ machine: { priority: 'sulla-first', priorityUntil: '2026-11-16T00:00:00Z' } });
  });

  it('keeps priority metadata unchanged when Budgeter updates worker and provider policy', async() => {
    // risk: policy writers must not override the human-owned priority control
    const settings = new MemorySettings({ machine: { priority: 'human-first', prioritySetBy: 'jonathon', priorityUntil: '2026-12-01T00:00:00Z' } });
    const service = new BudgetPolicyService(settings);
    const result = await service.setPolicy({ machine: { priority: 'sulla-first', max_concurrent_workers: 2 }, providers: { openai: { pace: 'steady' } } });
    expect(result.machine).toEqual({ priority: 'human-first', prioritySetBy: 'jonathon', priorityUntil: '2026-12-01T00:00:00Z', max_concurrent_workers: 2 });
    expect((settings.value as any).providers.openai.pace).toBe('steady');
  });

  it('fails open for malformed settings and rejects unsupported policy values', async() => {
    // risk: corrupted settings must not enforce malformed limits or persist bad policy
    const settings = new MemorySettings({ machine: { max_concurrent_workers: -1 } });
    const service = new BudgetPolicyService(settings);
    expect(await service.read()).toBeNull();
    await expect(service.setPolicy({ providers: { openai: { pace: 'unlimited' } } })).rejects.toThrow('Invalid budget policy');
  });

  it('defaults the container-agent cap to 24 and validates its stored override', async() => {
    // risk: machine safety — unset policy must never mean unlimited containers.
    const settings = new MemorySettings();
    const service = new BudgetPolicyService(settings);
    expect(await service.containerAgentCap()).toBe(24);
    await service.setPolicy({ machine: { max_concurrent_container_agents: 7 } });
    expect(await service.containerAgentCap()).toBe(7);
    await expect(service.setPolicy({ machine: { max_concurrent_container_agents: -1 } })).rejects.toThrow('Invalid budget policy');
  });

  it('drains the existing FIFO queue when the persisted container cap is raised', async() => {
    // risk: runtime policy update — queued agents must start without a restart or manual retry.
    const settings = new MemorySettings({ machine: { max_concurrent_container_agents: 1 } });
    const admission = new BudgetWorkerAdmission();
    const service = new BudgetPolicyService(settings, 3000, Date.now, () => admission.slotMayHaveFreed());
    const snapshot = async() => ({ allowance: null, running: 0, limits: [{ key: 'containers', allowance: await service.containerAgentCap(), running: 0 }] });
    const flush = () => new Promise(resolve => setTimeout(resolve, 0));
    let releaseFirst!: () => void;
    const first = admission.run(snapshot, () => new Promise<void>(resolve => { releaseFirst = resolve; }));
    await flush();
    let secondStarted = false;
    const second = admission.run(snapshot, async() => { secondStarted = true; });
    await flush();
    expect(secondStarted).toBe(false);
    await service.setPolicy({ machine: { max_concurrent_container_agents: 2 } });
    await second;
    expect(secondStarted).toBe(true);
    releaseFirst();
    await first;
  });
});
