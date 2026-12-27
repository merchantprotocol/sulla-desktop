// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

import { AgentLifecycleLivenessVerifier } from '../../../services/AgentLifecycleLivenessVerifier';
import { LivenessProbeTimeout, type ProbeTimerScheduler } from '../../../services/LivenessProbeTimeout';

/** Manual timer: the probe deadline fires only when the test says so. */
function manualTimer() {
  const queue: (() => void)[] = [];
  const scheduler: ProbeTimerScheduler = {
    schedule(_delayMs, callback) {
      queue.push(callback);
      return { cancel: () => { const at = queue.indexOf(callback); if (at >= 0) queue.splice(at, 1) } };
    },
  };
  return { scheduler, expire: () => queue.splice(0).forEach(callback => callback()) };
}

const expectation = { containerName: 'sulla-agent-chat-1', capabilityJti: 'jti', capabilityRun: 'run' };

// Story: A stalled Docker inspect never freezes a chat turn, a launch, or the Redis rebuild that gives every chat its tools back
// Asked: 2026-12-26 · Source: PR #4670 review (LivenessProbeTimeout: stalled probe -> 'unknown', real 'no such container' still gone); ACCEPTANCE R5
// Catches: a hung `docker inspect` blocking the capability mirror chain forever, or a timeout being mistaken for a dead container (teardown of a healthy chat)
describe('liveness probe timeout', () => {
  it('returns the fallback when the probe never settles, and the probe value when it does', async() => {
    const timer = manualTimer();
    const timeout = new LivenessProbeTimeout(4_000, timer.scheduler);
    const stalled = timeout.run(() => new Promise<boolean>(() => {}), 'unknown' as const);
    timer.expire();
    await expect(stalled).resolves.toBe('unknown');
    await expect(timeout.run(async() => false, 'unknown' as const)).resolves.toBe(false);
  });

  it('treats a throwing or rejecting probe as the fallback', async() => {
    const timeout = new LivenessProbeTimeout(4_000, manualTimer().scheduler);
    await expect(timeout.run(() => { throw new Error('boom') }, 'unknown' as const)).resolves.toBe('unknown');
    await expect(timeout.run(() => Promise.reject(new Error('boom')), 'unknown' as const)).resolves.toBe('unknown');
  });

  it('a stalled container inspect reads as unknown (never gone), while a real "no such container" is still gone', async() => {
    const stalledTimer = manualTimer();
    const stalled = new AgentLifecycleLivenessVerifier(
      { verifyLiveInMirror: async() => ({ live: true }) },
      { inspect: () => new Promise(() => {}) },
      { warn: vi.fn() },
      new LivenessProbeTimeout(4_000, stalledTimer.scheduler),
    );
    const pending = stalled.verifyContainerState(expectation);
    await Promise.resolve();
    stalledTimer.expire();
    await expect(pending).resolves.toMatchObject({ reusable: 'unknown' });

    const missing = new AgentLifecycleLivenessVerifier(
      { verifyLiveInMirror: async() => ({ live: true }) },
      { inspect: async() => { throw new Error('Error: No such container: sulla-agent-chat-1') } },
      { warn: vi.fn() },
      new LivenessProbeTimeout(4_000, manualTimer().scheduler),
    );
    await expect(missing.verifyContainerState(expectation)).resolves.toMatchObject({ reusable: false, reason: 'container-gone' });
  });
});
