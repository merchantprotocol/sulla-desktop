// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { ContainerLifecycleLostError } from '../../../languagemodels/cliFaultRecovery';
import { CapabilityRevocationDetector } from '../../../services/CapabilityRevocationDetector';
import { ContainerLifecycleRecoveryRunner } from '../../../services/ContainerLifecycleRecovery';

const REVOKED_BODY = JSON.stringify({
  success: false,
  error:   { code: 'revoked', message: 'Capability token belongs to an agent container lifecycle that is no longer live' },
  request_id: 'fixture-request',
});

type Verdict = { reusable: boolean; reason?: string } | 'throws';

/** A fake lifecycle at the launcher edge: only its own liveness verdict and revocation signal are scripted. */
function fakeLifecycle(name: string, verdict: Verdict) {
  const lifecycle: any = {
    containerName: name,
    signal: false,
    execute: (action: () => unknown) => action(),
    verifyReusable: vi.fn(async() => { if (verdict === 'throws') throw new Error('redis unreachable'); return verdict }),
    consumeCapabilityRevocation: () => { const fired = lifecycle.signal; lifecycle.signal = false; return fired },
    resetCapabilityRevocation: () => { lifecycle.signal = false },
  };
  return lifecycle;
}

function harness(first: Verdict) {
  const lifecycles = [fakeLifecycle('old', first), fakeLifecycle('new', { reusable: true })];
  const recovered: { lost: string; reason?: string }[] = [];
  let current = 0;
  const run = <T>(action: (lifecycle: any) => T) => new ContainerLifecycleRecoveryRunner().execute(
    async() => lifecycles[current],
    async(lost, reason) => { recovered.push({ lost: lost.containerName, reason }); return lifecycles[++current] },
    () => action(lifecycles[current]),
  );
  return { run, recovered, lifecycles };
}

// Story: A chat or worker that only sees a revoked-looking tool result (an old token replayed, a quoted log) keeps its healthy container and its turn is not replayed
// Asked: 2026-12-26 · Source: PR #4670 review (a revoked envelope is only a hint: recover only if verifyReusable() says reusable:false; live/unknown passes through) + ACCEPTANCE R4
// Catches: an agent replaying an old token killing its own container and re-running the turn's side effects
describe('a revoked envelope is only a hint', () => {
  it.each([
    ['live lifecycle', { reusable: true } as Verdict],
    ['liveness check that fails (Redis blip)', 'throws' as Verdict],
  ])('returns the envelope as output and does not recover on a %s', async(_name, verdict) => {
    const t = harness(verdict);
    let attempts = 0;
    const result = await t.run(() => { attempts++; return { stdout: REVOKED_BODY } });

    expect(result).toEqual({ stdout: REVOKED_BODY });
    expect(attempts).toBe(1);
    expect(t.recovered).toEqual([]);
  });

  it('rethrows a revoked error unchanged when the lifecycle is still live', async() => {
    const t = harness({ reusable: true });
    const error = Object.assign(new Error(CapabilityRevocationDetector.LIFECYCLE_NOT_LIVE_MESSAGE), { code: 'revoked' });
    let attempts = 0;
    await expect(t.run(() => { attempts++; throw error })).rejects.toBe(error);
    expect(attempts).toBe(1);
    expect(t.recovered).toEqual([]);
  });

  // Story: A chat whose own pass was lost recovers in the same turn on a fresh pass, exactly once, with the real reason handed to close
  // Asked: 2026-12-26 · Source: ACCEPTANCE R2; PR #4670 (recovery reason reaches close(); 'container-replaced' must close release-only)
  // Catches: a confirmed own loss left unrecovered, a recovery loop, or a replaced container being closed as if it were ours to stop
  it('recovers once when the lifecycle confirms its own loss (returned envelope), passing the reason through', async() => {
    const t = harness({ reusable: false, reason: 'container-replaced' });
    let attempts = 0;
    const result = await t.run(lifecycle => { attempts++; return lifecycle.containerName === 'old' ? { stdout: REVOKED_BODY } : 'fresh pass' });

    expect(result).toBe('fresh pass');
    expect(attempts).toBe(2);
    expect(t.recovered).toEqual([{ lost: 'old', reason: 'container-replaced' }]);
  });

  it('recovers when a revoked error is thrown and the lifecycle confirms its own loss', async() => {
    const t = harness({ reusable: false, reason: 'capability-liveness-lost' });
    const result = await t.run(lifecycle => {
      if (lifecycle.containerName === 'old') throw Object.assign(new Error(CapabilityRevocationDetector.LIFECYCLE_NOT_LIVE_MESSAGE), { code: 'revoked' });
      return 'fresh pass';
    });
    expect(result).toBe('fresh pass');
    expect(t.recovered).toEqual([{ lost: 'old', reason: 'capability-liveness-lost' }]);
  });

  it('recovers when the stream observer already confirmed the loss, even if the re-check now looks live', async() => {
    const t = harness({ reusable: true });
    const result = await t.run(lifecycle => {
      if (lifecycle.containerName === 'old') { lifecycle.signal = true; return 'interrupted' }
      return 'fresh pass';
    });
    expect(result).toBe('fresh pass');
    expect(t.recovered).toEqual([{ lost: 'old', reason: 'capability-liveness-lost' }]);
  });

  it('still recovers a vanished container (thrown lifecycle-lost) and never more than once per turn', async() => {
    const t = harness({ reusable: true });
    let attempts = 0;
    await expect(t.run(() => { attempts++; throw new ContainerLifecycleLostError(new Error('container-gone')) }))
      .rejects.toBeInstanceOf(ContainerLifecycleLostError);
    expect(attempts).toBe(2);
    expect(t.recovered).toEqual([{ lost: 'old', reason: 'container-disappeared' }]);
  });
});
