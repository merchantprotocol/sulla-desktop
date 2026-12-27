// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';

import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';

import type { AgentContainerLifecycle } from './AgentContainerLauncher';
import { CapabilityRevocationDetector } from './CapabilityRevocationDetector';

/** How long a chat keeps retrying a launch that failed because Sulla is still starting. */
const LAUNCH_RETRY_BUDGET_MS = 8 * 60_000;
const LAUNCH_RETRY_DELAY_MS = 10_000;

/**
 * Runs one turn inside an agent-container lifecycle and recovers in place at
 * most once if the container dies OR if a `sulla-tools` revoked/lifecycle-not-live
 * response is detected (either thrown or returned as plain tool output).
 */
export class ContainerLifecycleRecoveryRunner {
  constructor(private readonly revocationDetector = new CapabilityRevocationDetector()) {}

  async execute<T>(
    acquire: () => Promise<AgentContainerLifecycle>,
    recover: (lost: AgentContainerLifecycle, reason?: string) => Promise<AgentContainerLifecycle>,
    action: () => T,
  ): Promise<Awaited<T>> {
    let lifecycle = await acquire();
    lifecycle.resetCapabilityRevocation?.();
    let recoveryReason: string | undefined;

    try {
      const result = await lifecycle.execute(action);
      const revoked = Boolean(lifecycle.consumeCapabilityRevocation?.())
        || this.revocationDetector.isRevokedEnvelope(result);
      if (!revoked) return result;
      recoveryReason = 'capability-liveness-lost';
    } catch (error) {
      const revoked = Boolean(lifecycle.consumeCapabilityRevocation?.())
        || this.revocationDetector.isRevokedError(error);
      if (!revoked && !isContainerLifecycleLost(error)) throw error;
      recoveryReason = revoked ? 'capability-liveness-lost' : 'container-disappeared';
    }

    // Recover at most once per turn — never loop on repeated failures.
    lifecycle = await recover(lifecycle, recoveryReason);
    lifecycle.resetCapabilityRevocation?.();
    return await lifecycle.execute(action);
  }
}

/**
 * Acquire the conversation's container, retrying while the launch fails only
 * because part of Sulla is still starting (an AgentLaunchError marked
 * retryable). The user's message stays queued in this turn; `onWaiting` tells
 * them why it is taking a while, once per reason.
 */
export async function acquireWhenReady<T>(
  acquire: () => Promise<T>,
  onWaiting: (message: string) => void,
  signal?: AbortSignal,
): Promise<T> {
  const deadline = Date.now() + LAUNCH_RETRY_BUDGET_MS;
  let lastReason = '';

  for (;;) {
    try {
      return await acquire();
    } catch (error) {
      const launch = error as { name?: string; retryable?: boolean; message?: string; detail?: string };

      if (launch?.name !== 'AgentLaunchError' || !launch.retryable || signal?.aborted || Date.now() >= deadline) throw error;
      console.warn(`[AgentContainer] Launch not ready (${ launch.message }); retrying: ${ launch.detail ?? '' }`);
      firstRunTrace('chat', 'agent launch not ready; retrying', { shown: launch.message, detail: launch.detail });
      if (launch.message !== lastReason) {
        lastReason = launch.message ?? '';
        onWaiting(`${ lastReason } - retrying…`);
      }
      await new Promise<void>((resolve) => {
        const done = () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const timer = setTimeout(done, LAUNCH_RETRY_DELAY_MS);

        signal?.addEventListener('abort', done, { once: true });
      });
    }
  }
}

export async function executeWithContainerLifecycleRecovery<T>(
  acquire: () => Promise<AgentContainerLifecycle>,
  recover: (lost: AgentContainerLifecycle, reason?: string) => Promise<AgentContainerLifecycle>,
  action: () => T,
): Promise<Awaited<T>> {
  return new ContainerLifecycleRecoveryRunner().execute(acquire, recover, action);
}
