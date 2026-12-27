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
 * most once if the container dies, or if THIS lifecycle's own capability is
 * confirmed no longer live.
 *
 * A `sulla-tools` revoked envelope (thrown, or returned as plain tool output)
 * is only a hint: the same message is returned for every not-live token, so an
 * agent replaying an old/foreign token, or printing a log that quotes the
 * envelope, would otherwise kill its own healthy container and re-run the
 * turn's side effects. The hint triggers recovery only when the lifecycle's
 * own `verifyReusable()` reports `reusable: false`; a live or unknown verdict
 * lets the result (or error) pass through unchanged.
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
      const confirmedBySignal = Boolean(lifecycle.consumeCapabilityRevocation?.());
      if (!confirmedBySignal && !this.revocationDetector.isRevokedEnvelope(result)) return result;
      const loss = await this.confirmOwnLoss(lifecycle, confirmedBySignal);
      if (!loss) return result;
      recoveryReason = loss;
    } catch (error) {
      const confirmedBySignal = Boolean(lifecycle.consumeCapabilityRevocation?.());
      if (confirmedBySignal || this.revocationDetector.isRevokedError(error)) {
        const loss = await this.confirmOwnLoss(lifecycle, confirmedBySignal);
        if (loss) {
          recoveryReason = loss;
        } else if (!isContainerLifecycleLost(error)) {
          throw error;
        } else {
          recoveryReason = 'container-disappeared';
        }
      } else if (isContainerLifecycleLost(error)) {
        recoveryReason = 'container-disappeared';
      } else {
        throw error;
      }
    }

    // Recover at most once per turn — never loop on repeated failures.
    lifecycle = await recover(lifecycle, recoveryReason);
    lifecycle.resetCapabilityRevocation?.();
    return await lifecycle.execute(action);
  }

  /**
   * The close reason when this lifecycle's own liveness is confirmed lost, else
   * `undefined`. `alreadyConfirmed` means the stream observer verified the loss
   * before interrupting the provider; the re-check then only refines the reason
   * (for example `container-replaced`, which must close without stopping it).
   */
  private async confirmOwnLoss(lifecycle: AgentContainerLifecycle, alreadyConfirmed: boolean): Promise<string | undefined> {
    if (!lifecycle.verifyReusable) return alreadyConfirmed ? 'capability-liveness-lost' : undefined;
    const check = await lifecycle.verifyReusable().catch(() => undefined);
    if (check && !check.reusable) return check.reason ?? 'capability-liveness-lost';
    return alreadyConfirmed ? 'capability-liveness-lost' : undefined;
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
