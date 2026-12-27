// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { ActiveContainerRecoveryRegistry } from '../../../app/Services/ActiveContainerRecoveryRegistry';
import { ContainerLifecycleLostError } from '../../../languagemodels/cliFaultRecovery';
import { DelegatedContainerLifecycleSession } from '../../../tools/agents/DelegatedContainerLifecycleSession';

function launcher(tracker: ActiveContainerRecoveryRegistry, threadId: string) {
  const launched: any[] = [];
  const factory = vi.fn(async() => {
    const seq = launched.length + 1;
    const lifecycle: any = {
      containerName:  `sulla-agent-job-${ seq }`,
      capabilityRun:  `fixture-run-${ seq }`,
      bootHeld:       tracker.isRecovering(threadId),
      closed:         false,
      revokedSignal:  false,
      reusable:       { reusable: true } as { reusable: boolean; reason?: string },
      verifyReusable: vi.fn(async() => lifecycle.reusable),
      close:          vi.fn(async() => { lifecycle.closed = true; return {} }),
      execute:        (action: () => unknown) => action(),
      consumeCapabilityRevocation: () => { const fired = lifecycle.revokedSignal; lifecycle.revokedSignal = false; return fired },
      resetCapabilityRevocation:   () => { lifecycle.revokedSignal = false },
    };
    launched.push(lifecycle);
    return lifecycle;
  });
  return { launched, factory };
}

const context = { jobId: 'job-1', taskIndex: 0, threadId: 'worker-thread' };
const deps = (tracker: ActiveContainerRecoveryRegistry) => ({
  recoveryTracker: tracker,
  holdCliSnapshot: async() => ({ release: () => {} }),
  logger:          { warn: vi.fn() },
});

// Story: A spawned worker whose container or pass is lost mid-turn rebuilds once on a fresh pass and keeps going
// Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", Fix plan B ("wrap delegated jobs in lifecycle recovery"), ACCEPTANCE R2/R3
// Catches: a delegated turn failing on "revoked"/container gone with no recovery, a recovery loop, or the stranded sweep firing during the rebuild
describe('spawned worker container recovery', () => {
  it('rebuilds once when the CLI reported a revoked pass mid-turn, holding the stranded sweep off during the rebuild', async() => {
    const tracker = new ActiveContainerRecoveryRegistry();
    const { launched, factory } = launcher(tracker, context.threadId);
    const session = await DelegatedContainerLifecycleSession.start(factory, context, deps(tracker));
    let attempts = 0;
    const result = await session.execute(() => {
      attempts++;
      if (attempts === 1) launched[0].revokedSignal = true; // the stream observer saw sulla-tools refuse the pass
      return `attempt ${ attempts }`;
    });

    expect(result).toBe('attempt 2');
    expect(launched).toHaveLength(2);
    expect(launched[0].closed).toBe(true);
    expect(launched[1].capabilityRun).not.toBe(launched[0].capabilityRun);
    expect(launched.map(lifecycle => lifecycle.bootHeld)).toEqual([true, true]);
    expect(tracker.isRecovering(context.threadId)).toBe(false);
  });

  it('retries at most once per turn when the rebuilt container is lost too', async() => {
    const tracker = new ActiveContainerRecoveryRegistry();
    const { launched, factory } = launcher(tracker, context.threadId);
    const session = await DelegatedContainerLifecycleSession.start(factory, context, deps(tracker));
    let attempts = 0;
    await expect(session.execute(() => {
      attempts++;
      throw new ContainerLifecycleLostError(new Error('persistent runtime disappeared'));
    })).rejects.toBeInstanceOf(ContainerLifecycleLostError);
    expect(attempts).toBe(2);
    expect(launched).toHaveLength(2);
  });

  it('starts a fresh container for the next turn when the old one closed while the worker was idle', async() => {
    const tracker = new ActiveContainerRecoveryRegistry();
    const { launched, factory } = launcher(tracker, context.threadId);
    const session = await DelegatedContainerLifecycleSession.start(factory, context, deps(tracker));
    launched[0].closed = true; // container-gone event closed the lifecycle (VM reboot)

    expect(await session.execute(() => 'next turn')).toBe('next turn');
    expect(launched).toHaveLength(2);
  });
});

// Story: A spawned worker whose container was replaced is closed release-only, and a worker replaying an old token keeps its healthy container
// Asked: 2026-12-26 · Source: PR #4670 (recovery reason passed to close(); revoked envelope is only a hint); ACCEPTANCE R0/R2/R4
// Catches: the lost lifecycle always closed as 'container-disappeared' (stopping the replacement), or a refused old token tearing down a live worker
describe('spawned worker recovery reasons', () => {
  const REVOKED_BODY = JSON.stringify({
    success: false,
    error:   { code: 'revoked', message: 'Capability token belongs to an agent container lifecycle that is no longer live' },
  });

  it('closes the lost lifecycle with the reason its own liveness check gave', async() => {
    const tracker = new ActiveContainerRecoveryRegistry();
    const { launched, factory } = launcher(tracker, context.threadId);
    const session = await DelegatedContainerLifecycleSession.start(factory, context, deps(tracker));
    let attempts = 0;
    await session.execute(() => {
      attempts++;
      if (attempts === 1) {
        launched[0].reusable = { reusable: false, reason: 'container-replaced' };
        return { stdout: REVOKED_BODY };
      }
      return 'done';
    });

    expect(launched).toHaveLength(2);
    expect(launched[0].close).toHaveBeenCalledWith('container-replaced', expect.any(String));
  });

  it('keeps a live worker container and returns the refusal as output when an old token is replayed', async() => {
    const tracker = new ActiveContainerRecoveryRegistry();
    const { launched, factory } = launcher(tracker, context.threadId);
    const session = await DelegatedContainerLifecycleSession.start(factory, context, deps(tracker));
    let attempts = 0;
    const result = await session.execute(() => { attempts++; return { stdout: REVOKED_BODY } });

    expect(result).toEqual({ stdout: REVOKED_BODY });
    expect(attempts).toBe(1);
    expect(launched).toHaveLength(1);
    expect(launched[0].closed).toBe(false);
  });
});
