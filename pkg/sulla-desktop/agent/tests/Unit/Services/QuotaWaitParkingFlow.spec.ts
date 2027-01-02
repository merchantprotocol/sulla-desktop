// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { InMemoryQuotaGateStore, ProviderQuotaGate, QuotaGateKey } from '../../../languagemodels/quota';
import { QuotaWaitChatQueue } from '../../../services/QuotaWaitChatQueue';
import { QuotaWaitNotifier } from '../../../services/QuotaWaitNotifier';
import { QuotaWaitParkingPolicy } from '../../../services/QuotaWaitParkingPolicy';
import { QuotaWaitResumeCoordinator } from '../../../services/QuotaWaitResumeCoordinator';

import type { Clock, QuotaGateTimer } from '../../../languagemodels/quota';

class FakeTime implements Clock, QuotaGateTimer {
  constructor(public time: number) {}
  now(): number { return this.time }
  set(callback: () => void, delayMs: number): object { return { callback, delayMs } }
  clear(): void {}
  advance(ms: number): void { this.time += ms }
}

class MemorySettings {
  private readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue?: unknown): Promise<unknown> { return this.values.get(property) ?? defaultValue }
  async set(property: string, value: unknown): Promise<void> { this.values.set(property, value) }
}

const quota429 = (resetAfterSeconds: number) => ({
  cli: 'codex', phase: 'provider', outcome: 'failed', reason: 'quota_usage', status: 429,
  code: 'usage_limit_reached', resetAfterSeconds,
});
const rate429 = (retryAfterSeconds: number) => ({
  reason: 'request_rate', status: 429, code: 'rate_limit_exceeded', retryAfterSeconds,
});
const settle = async () => { await new Promise<void>(resolve => setTimeout(resolve, 0)) };

function gateAt(clock: FakeTime): ProviderQuotaGate {
  return new ProviderQuotaGate({ clock, timer: clock, store: new InMemoryQuotaGateStore(), logger: { warn() {} } });
}

describe('quota wait parking, notice, and resume business rules', () => {
  const noticeGuidance = async(providerId: string, alternativeProvider?: (providerId: string) => Promise<string | undefined>) => {
    const gate = gateAt(new FakeTime(Date.now()));
    const notices: unknown[] = [];
    const notifier = new QuotaWaitNotifier(
      gate,
      { async requestQuestion(input) { notices.push(input) } },
      async () => ({ conversationId: 'main-thread', channel: 'sulla-desktop' }),
      async () => 1,
      undefined,
      alternativeProvider ? { alternativeProvider } : {},
    );
    await notifier.start();
    gate.recordFailure(providerId, 'shared-account', quota429(300));
    await settle();
    notifier.dispose();
    const questions = (notices[0] as { questions: Array<{ question: string; options: Array<{ label: string; description: string }> }> }).questions;
    const notice = questions[0];
    return {
      question: notice.question,
      switchDescription: notice.options.find(option => option.label === 'switch')?.description ?? '',
    };
  };

  // Story: Jonathon sees one Decide notice when many agents share a quota wait, and no notice for a short rate limit
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q3 and Stage 2b manager brief
  // Catches: a notice storm from many agents, or routine rate limiting interrupting Jonathon
  it('notifies once for many quota-blocked agents and never for rate limits', async () => {
    const clock = new FakeTime(1_000_000);
    const gate = gateAt(clock);
    const notices: unknown[] = [];
    const notifier = new QuotaWaitNotifier(
      gate,
      { async requestQuestion(input) { notices.push(input) } },
      async () => ({ conversationId: 'main-thread', channel: 'sulla-desktop' }),
      async () => 15,
    );
    await notifier.start();

    for (let agent = 0; agent < 15; agent += 1) gate.recordFailure('codex', 'shared-account', quota429(300));
    await settle();
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ payload: { quotaWait: { providerId: 'codex', kind: 'quota' } } });

    gate.recordFailure('claude-code', 'other-account', rate429(30));
    await settle();
    expect(notices).toHaveLength(1);
    notifier.dispose();
  });

  // Story: Jonathon gets an actionable switch suggestion that names a provider other than the exhausted one.
  // Catches: guidance directing a Claude-quota user back to Claude, or inventing an alternate when none is connected.
  it('suggests a non-matching alternative for the exhausted provider', async() => {
    // risk: user guidance — the switch action must never name the provider whose quota is exhausted.
    const claudeDefault = await noticeGuidance('claude-code');
    expect(claudeDefault.question).toContain('(e.g. Codex)');
    expect(claudeDefault.question).not.toContain('(e.g. Claude)');
    expect(claudeDefault.switchDescription).toContain('such as Codex');
    expect(claudeDefault.switchDescription).not.toContain('such as Claude');

    const codexDefault = await noticeGuidance('codex');
    expect(codexDefault.question).toContain('(e.g. Claude)');
    expect(codexDefault.switchDescription).toContain('such as Claude');
  });

  it('uses the resolved connected alternative and omits examples when it is unavailable or matches', async() => {
    // risk: user guidance — only a real, distinct alternate can appear in the switch example.
    const resolved = await noticeGuidance('claude-code', async() => 'openai');
    expect(resolved.question).toContain('(e.g. OpenAI)');
    expect(resolved.switchDescription).toContain('such as OpenAI');

    for (const lookup of [
      async() => undefined,
      async() => 'anthropic',
      async() => { throw new Error('provider directory unavailable') },
    ]) {
      const unavailable = await noticeGuidance('claude-code', lookup);
      expect(unavailable.question).toContain('switch those agents to another provider / try now.');
      expect(unavailable.question).not.toContain('(e.g.');
      expect(unavailable.switchDescription).toBe('Move affected agents to another connected provider.');
    }
  });

  // Story: Jonathon's parked agents resume after the quota clears naturally or he chooses try now
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q4 and Stage 2b manager brief
  // Catches: expired or human-cleared waits leaving tasks parked, or resuming before the gate clears
  it('resumes parked tasks after expiry and after a human clear', async () => {
    const clock = new FakeTime(2_000_000);
    const gate = gateAt(clock);
    const settings = new MemorySettings();
    const queue = new QuotaWaitChatQueue(settings);
    const policy = new QuotaWaitParkingPolicy(gate, () => clock.time);
    const resumed: string[] = [];
    const pauses: number[] = [];
    let jobs: Array<{ jobId: string; parentChannel: string; tasks: Array<{ status: string; threadId: string; waitReason: string }> }> = [];
    const coordinator = new QuotaWaitResumeCoordinator(gate, queue, {
      async liveJobs() { return jobs },
      async cancelWait() {},
      async wakeTask(target) { resumed.push(target.jobId); return true },
      async wakeChat() { return true },
      async ready() {},
      async pause(ms) { pauses.push(ms) },
    });
    await coordinator.start();

    gate.recordFailure('codex', 'account-a', quota429(60));
    const first = await policy.check({ metadata: { modelOverride: { provider: 'codex', model: 'gpt', connections: { codex: 'account-a' } } } });
    jobs = [
      { jobId: 'expired-job-a', parentChannel: 'sulla-desktop', tasks: [{ status: 'parked', threadId: 'expired-thread-a', waitReason: policy.waitReason(first!) }] },
      { jobId: 'expired-job-b', parentChannel: 'sulla-desktop', tasks: [{ status: 'parked', threadId: 'expired-thread-b', waitReason: policy.waitReason(first!) }] },
    ];
    clock.advance(60_000);
    gate.sweep();
    await settle();
    expect(resumed).toEqual(['expired-job-a', 'expired-job-b']);
    expect(pauses).toEqual([2_000]);

    gate.recordFailure('codex', 'account-b', quota429(300));
    const second = await policy.check({ metadata: { modelOverride: { provider: 'codex', model: 'gpt', connections: { codex: 'account-b' } } } });
    jobs = [{ jobId: 'try-now-job', parentChannel: 'sulla-desktop', tasks: [{ status: 'parked', threadId: 'try-now-thread', waitReason: policy.waitReason(second!) }] }];
    gate.clear('codex', 'account-b');
    await settle();
    expect(resumed).toEqual(['expired-job-a', 'expired-job-b', 'try-now-job']);
    expect(pauses).toEqual([2_000]);
    coordinator.dispose();
  });

  // Story: A message sent to a quota-parked agent is queued with an explanation and starts no model run while the gate is blocked
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q5 and Stage 2b manager brief
  // Catches: a human message bypassing the recorded wait and launching another refused model process
  it('keeps a messaged parked task blocked with a note and no model run', async () => {
    const clock = new FakeTime(3_000_000);
    const gate = gateAt(clock);
    const policy = new QuotaWaitParkingPolicy(gate, () => clock.time);
    const accountKey = 'connected-account';
    const accountRef = new QuotaGateKey().accountRef(accountKey)!;
    gate.recordFailure('codex', accountKey, quota429(300));
    const state = { metadata: {
      modelOverride: { provider: 'codex', model: 'gpt-6', connections: { codex: accountKey } },
      agent: { provider: 'codex', model: 'gpt-6', status: 'blocked' },
      quotaWait: {
        providerId: 'codex', accountRef, untilMs: clock.time + 300_000, reason: 'quota',
        modelOverride: { provider: 'codex', model: 'gpt-6' }, agentModel: { provider: 'codex', model: 'gpt-6' },
      },
    } };
    let modelRuns = 0;

    const wait = await policy.checkRecordedWait(state);
    const response = wait ? policy.statusText(wait, true) : (++modelRuns, 'ran');

    expect(modelRuns).toBe(0);
    expect(response).toContain('Your input is queued; no model run was started.');
    expect(state.metadata.agent).toMatchObject({ status: 'blocked' });
  });

  // Story: A recorded account-scoped refusal remains blocked when the live gate is provider-wide
  // Asked: 2026-12-14 · Source: quota-wait Stage 2b manager brief
  // Catches: checkRecordedWait clearing an account marker and starting another refused run under a provider-wide wait
  it('keeps a specific account blocked by a provider-wide recorded wait', async () => {
    const clock = new FakeTime(4_000_000);
    const gate = gateAt(clock);
    const policy = new QuotaWaitParkingPolicy(gate, () => clock.time);
    const accountKey = 'specific-account';
    const accountRef = new QuotaGateKey().accountRef(accountKey)!;
    gate.recordFailure('codex', undefined, quota429(600));
    const state = { metadata: {
      modelOverride: { provider: 'codex', model: 'gpt-6', connections: { codex: accountKey } },
      agent: { provider: 'codex', model: 'gpt-6', status: 'blocked' },
      quotaWait: {
        providerId: 'codex', accountRef, untilMs: clock.time + 600_000, reason: 'quota',
        modelOverride: { provider: 'codex', model: 'gpt-6' }, agentModel: { provider: 'codex', model: 'gpt-6' },
      },
    } };

    expect(await policy.checkRecordedWait(state)).toMatchObject({ providerId: 'codex', accountRef, decision: { blocked: true } });
    expect(state.metadata.quotaWait).toBeDefined();
  });

  // Story: Changing a parked agent's model override releases its recorded wait so the alternate route can run
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q5 and Stage 2b manager brief
  // Catches: a stale quota marker keeping an agent blocked after Jonathon switches its provider or model
  it('clears a recorded wait when the model override changes', async () => {
    const clock = new FakeTime(5_000_000);
    const gate = gateAt(clock);
    const policy = new QuotaWaitParkingPolicy(gate, () => clock.time);
    const accountKey = 'connected-account';
    const accountRef = new QuotaGateKey().accountRef(accountKey)!;
    gate.recordFailure('codex', accountKey, quota429(300));
    const state = { metadata: {
      modelOverride: { provider: 'claude-code', model: 'claude-opus', connections: { codex: accountKey } },
      agent: { provider: 'claude-code', model: 'claude-opus', status: 'blocked', blocker_reason: 'old wait' },
      quotaWait: {
        providerId: 'codex', accountRef, untilMs: clock.time + 300_000, reason: 'quota',
        modelOverride: { provider: 'codex', model: 'gpt-6' }, agentModel: { provider: 'codex', model: 'gpt-6' },
      },
    } };

    expect(await policy.checkRecordedWait(state)).toBeUndefined();
    expect(state.metadata.quotaWait).toBeUndefined();
    expect(state.metadata.agent).toMatchObject({ provider: 'claude-code', model: 'claude-opus', status: 'in_progress' });
    expect(state.metadata.agent).not.toHaveProperty('blocker_reason');
  });


  // Story: Jonathon's parked work recognizes a quota refusal by durable fields, even after bundling renames the error class
  // Asked: 2026-12-14 · Source: quota-wait epic brief break-it acceptance
  // Catches: minified or wrapped quota errors bypassing parking and starting another refused model run
  it('parks a wrapped refusal without depending on error.name or the error class', async () => {
    const clock = new FakeTime(6_000_000);
    const gate = gateAt(clock);
    const policy = new QuotaWaitParkingPolicy(gate, () => clock.time);
    gate.recordFailure('codex', 'connected-account', quota429(300));
    const decision = gate.check('codex', 'connected-account');
    expect(decision).toMatchObject({ blocked: true });
    if (!decision.blocked) throw new Error('expected active quota wait');

    const renamedAndWrapped = {
      name: 'a',
      cause: {
        name: undefined,
        providerQuotaWaitActive: true,
        waitKind: decision.kind,
        providerId: decision.providerId,
        untilMs: decision.untilMs,
        reason: decision.reason,
        accountRef: decision.accountRef,
      },
    };
    const state = { metadata: { modelOverride: {
      provider: 'codex', model: 'gpt-6', connections: { codex: 'connected-account' },
    } } };

    expect(await policy.recordRefusal(state, renamedAndWrapped)).toMatchObject({
      providerId: 'codex', decision: { blocked: true },
    });
  });

  // Story: Jonathon sees one notice throughout a no-reset quota episode even when it re-blocks, and none for rate limits
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q6 and break-it acceptance
  // Catches: every no-reset backoff step opening another Decide card or routine rate limits interrupting Jonathon
  it('keeps re-blocked no-reset waits in one notice episode and suppresses rate-limit notices', async () => {
    const clock = new FakeTime(Date.now());
    const gate = gateAt(clock);
    const notices: unknown[] = [];
    const notifier = new QuotaWaitNotifier(
      gate,
      { async requestQuestion(input) { notices.push(input) } },
      async () => ({ conversationId: 'main-thread', channel: 'sulla-desktop' }),
      async () => 15,
    );
    await notifier.start();

    for (let block = 0; block < 3; block += 1) {
      const decision = gate.recordFailure('codex', 'shared-account', {
        cli: 'codex', phase: 'provider', outcome: 'failed', reason: 'quota_usage', status: 429,
        code: 'usage_limit_reached',
      });
      await settle();
      expect(decision).toMatchObject({ blocked: true, kind: 'quota' });
      if (!decision.blocked) throw new Error('expected quota wait');
      clock.advance(decision.untilMs - clock.time);
      gate.sweep();
    }

    gate.recordFailure('claude-code', 'other-account', rate429(30));
    await settle();
    expect(notices).toHaveLength(1);
    notifier.dispose();
  });

});
