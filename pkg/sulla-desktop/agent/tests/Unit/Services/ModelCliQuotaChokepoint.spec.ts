// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it } from 'vitest';

import { ModelCliErrorDiagnostics } from '../../../languagemodels/ModelCliErrorDiagnostics';
import {
  InMemoryQuotaGateStore,
  ProviderQuotaGateHolder,
  ProviderQuotaWaitActive,
} from '../../../languagemodels/quota';

import type { Clock, QuotaGateTimer } from '../../../languagemodels/quota';

class FixedTime implements Clock, QuotaGateTimer {
  constructor(public time: number) {}
  now(): number { return this.time; }
  advance(ms: number): void { this.time += ms; }
  set(callback: () => void, delayMs: number): object { return { callback, delayMs }; }
  clear(): void {}
}

const observedCodexQuotaFailure = {
  cli: 'codex',
  phase: 'provider',
  outcome: 'failed',
  reason: 'quota_usage',
  status: 429,
  code: 'usage_limit_reached',
  resetAfterSeconds: 364_001,
};

function diagnostics(): ModelCliErrorDiagnostics {
  let sequence = 0;
  return new ModelCliErrorDiagnostics(() => {}, () => 1_765_754_260_000, () => `quota-replay-${ ++sequence }`);
}

afterEach(() => ProviderQuotaGateHolder.reset());

describe('model CLI quota chokepoint', () => {
  // Story: Jonathon's automatic agents stop launching Codex after its quota is exhausted so a multi-day reset cannot crash his Mac
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q3 and Q8 (hardware-watchdog incident replay)
  // Catches: every agent continuing to start the model operation after the first observed usage_limit_reached response
  it('turns fifteen agents repeatedly hitting the observed Codex 429 into one operation start', async() => {
    const clock = new FixedTime(1_765_754_260_000);
    ProviderQuotaGateHolder.configure({
      clock,
      timer: clock,
      store: new InMemoryQuotaGateStore(),
      logger: { warn() {} },
    });
    const recorder = diagnostics();
    let operationStarts = 0;

    for (let retry = 0; retry < 3; retry += 1) {
      for (let agent = 0; agent < 15; agent += 1) {
        const run = recorder.start('codex');
        try {
          await run.execute(async() => {
            operationStarts += 1;
            throw observedCodexQuotaFailure;
          });
        } catch (error) {
          expect(error === observedCodexQuotaFailure || error instanceof ProviderQuotaWaitActive).toBe(true);
        }
      }
    }

    expect(operationStarts).toBeLessThan(10);
    expect(operationStarts).toBe(1);
  });

  // Story: Jonathon can fall back to a healthy provider while Codex is parked for quota
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q7
  // Catches: a Codex quota episode globally suppressing unrelated Claude Code work
  it('still starts a Claude Code operation while Codex is blocked', async() => {
    const clock = new FixedTime(1_765_754_260_000);
    ProviderQuotaGateHolder.configure({
      clock,
      timer: clock,
      store: new InMemoryQuotaGateStore(),
      logger: { warn() {} },
    });
    const recorder = diagnostics();

    await expect(recorder.start('codex').execute(async() => {
      throw observedCodexQuotaFailure;
    })).rejects.toBe(observedCodexQuotaFailure);

    let claudeStarts = 0;
    await expect(recorder.start('claude-code').execute(async() => {
      claudeStarts += 1;
      return 'healthy';
    })).resolves.toBe('healthy');
    expect(claudeStarts).toBe(1);
  });

  // Story: Jonathon's quota wait survives a process restart so automatic agents do not resume a multi-day retry storm
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q6
  // Catches: a new process-wide holder forgetting the persisted wait and starting Codex again
  it('keeps the operation blocked after the holder is rebuilt over the same store', async() => {
    const clock = new FixedTime(1_765_754_260_000);
    const store = new InMemoryQuotaGateStore();
    const firstGate = ProviderQuotaGateHolder.configure({ clock, timer: clock, store, logger: { warn() {} } });
    const firstRecorder = diagnostics();
    await expect(firstRecorder.start('codex').execute(async() => {
      throw observedCodexQuotaFailure;
    })).rejects.toBe(observedCodexQuotaFailure);
    await firstGate.flush();

    ProviderQuotaGateHolder.reset();
    ProviderQuotaGateHolder.configure({ clock, timer: clock, store, logger: { warn() {} } });
    const restartedRecorder = diagnostics();
    let operationStarts = 0;

    await expect(restartedRecorder.start('codex').execute(async() => {
      operationStarts += 1;
      return 'should-not-run';
    })).rejects.toBeInstanceOf(ProviderQuotaWaitActive);
    expect(operationStarts).toBe(0);
  });

  // Story: Jonathon's no-reset quota episodes admit only one half-open probe while fifteen parked agents wait
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q3 and break-it acceptance
  // Catches: a no-reset backoff expiry releasing every parked agent into another model-process burst
  it('keeps fifteen no-reset callers to single-digit starts over five simulated minutes and grants one half-open probe', async() => {
    const clock = new FixedTime(1_765_754_260_000);
    const gate = ProviderQuotaGateHolder.configure({
      clock,
      timer: clock,
      store: new InMemoryQuotaGateStore(),
      logger: { warn() {} },
    });
    const recorder = diagnostics();
    const noResetQuota = { ...observedCodexQuotaFailure, resetAfterSeconds: undefined };
    let operationStarts = 0;

    await expect(recorder.start('codex').execute(async() => {
      operationStarts += 1;
      throw noResetQuota;
    })).rejects.toBe(noResetQuota);

    for (let minute = 1; minute <= 5; minute += 1) {
      clock.advance(60_000);
      gate.sweep();
      const firstAdmission = gate.acquireProbe('codex');
      if (firstAdmission.probeLease) {
        operationStarts += 1;
        for (let agent = 1; agent < 15; agent += 1) {
          const refusal = gate.acquireProbe('codex').decision;
          expect(refusal).toMatchObject({ blocked: true, probeInProgress: true });
        }
        gate.recordFailure('codex', undefined, noResetQuota);
        gate.releaseProbe(firstAdmission.probeLease);
      } else {
        for (let agent = 0; agent < 15; agent += 1) {
          expect(gate.acquireProbe('codex').decision).toMatchObject({ blocked: true });
        }
      }
    }

    expect(operationStarts).toBeLessThan(10);
    expect(operationStarts).toBe(3);
  });

});
