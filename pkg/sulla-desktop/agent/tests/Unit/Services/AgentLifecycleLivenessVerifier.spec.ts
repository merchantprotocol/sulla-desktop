// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story: A chat whose capability key went missing while another owner took over its container name never stops that live container
// Asked: 2026-12-27 · Source: Epic B acceptance gap (PROGRESS.md, job -52): "the #4675 verifyReusable branch (mirror key missing +
// container replaced -> container-replaced) has no test"; Feature Brief ACCEPTANCE R0; PR #4513 hold
// Catches: verifyReusable reporting `capability-liveness-lost` for a replaced container. The launcher then closes with a
// reason that is NOT release-only and runs docker stop/rm on the new owner's live chat or job container.

import { describe, expect, it, vi } from 'vitest';

import {
  AgentLifecycleLivenessVerifier,
  ContainerOwnershipReleasePolicy,
  type LifecycleContainerExpectation,
} from '@pkg/agent/services/AgentLifecycleLivenessVerifier';
import type { MirrorLivenessCheck } from '@pkg/agent/services/LauncherCapabilityLiveSet';

const EXPECTED: LifecycleContainerExpectation = {
  containerName: 'sulla-agent-chat-thread_1-0',
  containerId:   'container-old',
  startedAt:     '2026-12-27T10:00:00.000Z',
  capabilityJti: 'jti-old',
  capabilityRun: 'run-old',
};

/** What Docker reports for the name now: by default the original container, still running. */
function inspected(overrides: { Id?: string; StartedAt?: string; Running?: boolean; jti?: string } = {}) {
  return {
    Id:     overrides.Id ?? 'container-old',
    State:  { Running: overrides.Running ?? true, Status: overrides.Running === false ? 'exited' : 'running', StartedAt: overrides.StartedAt ?? EXPECTED.startedAt },
    Config: { Labels: { 'com.sulla.capability-jti': overrides.jti ?? 'jti-old' } },
  };
}

function verifier(mirror: MirrorLivenessCheck, inspect: () => Promise<any>) {
  const runtime = { inspect: vi.fn(inspect) };
  const liveSet = { verifyLiveInMirror: vi.fn(async() => mirror) };
  return { verifier: new AgentLifecycleLivenessVerifier(liveSet, runtime, { warn: () => {} }), runtime };
}

const releasePolicy = new ContainerOwnershipReleasePolicy();

describe('verifyReusable when the capability mirror says the lifecycle is no longer live', () => {
  // risk: irreversible side effect — a new owner's live container stopped because the old lifecycle lost its key
  it('reports container-replaced when the name now resolves to a different container, so close only releases', async() => {
    const { verifier: subject, runtime } = verifier({ live: false, reason: 'missing-in-redis' }, async() => inspected({ Id: 'container-new' }));

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result).toEqual({ reusable: false, reason: 'container-replaced', detail: 'container-id-changed' });
    expect(releasePolicy.releasesOwnershipOnly(result.reason)).toBe(true);
    expect(runtime.inspect).toHaveBeenCalledWith(EXPECTED.containerName);
  });

  // risk: irreversible side effect — the same container restarted by another owner (new StartedAt) is not ours to stop
  it('reports container-replaced when the same container was restarted by someone else', async() => {
    const { verifier: subject } = verifier({ live: false, reason: 'run-mismatch' }, async() => inspected({ StartedAt: '2026-12-27T11:00:00.000Z' }));

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result.reason).toBe('container-replaced');
    expect(releasePolicy.releasesOwnershipOnly(result.reason)).toBe(true);
  });

  // risk: irreversible side effect — a container now carrying another lifecycle's jti belongs to that live lifecycle
  it('reports container-replaced when the container now carries a different capability jti', async() => {
    const { verifier: subject } = verifier({ live: false, reason: 'not-in-memory' }, async() => inspected({ jti: 'jti-new' }));

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result).toEqual({ reusable: false, reason: 'container-replaced', detail: 'capability-jti-mismatch' });
    expect(releasePolicy.releasesOwnershipOnly(result.reason)).toBe(true);
  });

  // risk: stale lifecycle kept forever — our own container with a lost key is still torn down and rebuilt (control)
  it('reports capability-liveness-lost for our own unreplaced container, which close may stop', async() => {
    const { verifier: subject } = verifier({ live: false, reason: 'missing-in-redis' }, async() => inspected());

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result).toEqual({ reusable: false, reason: 'capability-liveness-lost', detail: 'missing-in-redis' });
    expect(releasePolicy.releasesOwnershipOnly(result.reason)).toBe(false);
  });

  // risk: data accuracy — an exited or vanished container of our own is lost liveness, not someone else's container
  it.each([
    ['exited', async() => inspected({ Running: false })],
    ['gone', async() => { throw new Error('No such container: sulla-agent-chat-thread_1-0') }],
    ['inspect unreadable', async() => { throw new Error('docker daemon unreachable') }],
  ])('reports capability-liveness-lost when the container is %s', async(_label, inspect) => {
    const { verifier: subject } = verifier({ live: false, reason: 'missing-in-redis' }, inspect);

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result.reason).toBe('capability-liveness-lost');
  });

  // risk: reconnect storm — a live mirror never takes the replaced branch, and a replaced container is still reported
  it('still reports container-replaced from the regular check when the mirror is live', async() => {
    const { verifier: subject, runtime } = verifier({ live: true }, async() => inspected({ Id: 'container-new' }));

    const result = await subject.verifyReusable(EXPECTED, false);

    expect(result.reason).toBe('container-replaced');
    expect(runtime.inspect).toHaveBeenCalledTimes(1);
  });

  // risk: irreversible side effect — a closed lifecycle never inspects or reports on a container
  it('reports lifecycle-closed without touching Docker when the lifecycle is already closed', async() => {
    const { verifier: subject, runtime } = verifier({ live: false, reason: 'missing-in-redis' }, async() => inspected({ Id: 'container-new' }));

    expect(await subject.verifyReusable(EXPECTED, true)).toEqual({ reusable: false, reason: 'lifecycle-closed' });
    expect(runtime.inspect).not.toHaveBeenCalled();
  });
});
