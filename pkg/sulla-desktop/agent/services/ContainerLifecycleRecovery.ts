// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';

import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';

import type { AgentContainerLifecycle } from './AgentContainerLauncher';
import { AgentContainerAdmissionBackoff } from './AgentContainerLaunchAdmission';

/** How long a chat keeps retrying a launch that failed because Sulla is still starting. */
const LAUNCH_RETRY_BUDGET_MS = 8 * 60_000;
const LAUNCH_RETRY_DELAY_MS = 10_000;

/** Preserve the established chat-start retry cadence for ordinary startup errors. */
export class AgentLaunchRetryBackoff {
  constructor(private readonly delayMs = LAUNCH_RETRY_DELAY_MS) {}

  static throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw this.abortError();
  }

  wait(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(AgentLaunchRetryBackoff.abortError());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', abort);
        resolve();
      }, this.delayMs);
      const abort = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        reject(AgentLaunchRetryBackoff.abortError());
      };
      signal?.addEventListener('abort', abort, { once: true });
      if (signal?.aborted) abort();
    });
  }

  private static abortError(): Error {
    const error = new Error('Agent-container launch retry was aborted.');
    error.name = 'AbortError';
    return error;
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
  backoff: Pick<AgentContainerAdmissionBackoff, 'wait'> = new AgentContainerAdmissionBackoff(),
  launchBackoff: Pick<AgentLaunchRetryBackoff, 'wait'> = new AgentLaunchRetryBackoff(),
): Promise<T> {
  const deadline = Date.now() + LAUNCH_RETRY_BUDGET_MS;
  let lastReason = '';
  let attempt = 0;

  for (;;) {
    AgentLaunchRetryBackoff.throwIfAborted(signal);
    try {
      return await acquire();
    } catch (error) {
      const launch = error as { name?: string; retryable?: boolean; message?: string; detail?: string };

      const capacityDeferral = launch?.name === 'AgentContainerAdmissionDeferredError';
      if ((!capacityDeferral && launch?.name !== 'AgentLaunchError') || !launch.retryable || signal?.aborted || (!capacityDeferral && Date.now() >= deadline)) throw error;
      console.warn(`[AgentContainer] Launch not ready (${ launch.message }); retrying: ${ launch.detail ?? '' }`);
      firstRunTrace('chat', 'agent launch not ready; retrying', { shown: launch.message, detail: launch.detail });
      if (launch.message !== lastReason) {
        lastReason = launch.message ?? '';
        onWaiting(capacityDeferral ? lastReason : `${ lastReason } - retrying…`);
      }
      if (capacityDeferral) await backoff.wait(attempt++, signal);
      else await launchBackoff.wait(signal);
    }
  }
}

export async function executeWithContainerLifecycleRecovery<T>(
  acquire: () => Promise<AgentContainerLifecycle>,
  recover: (lost: AgentContainerLifecycle) => Promise<AgentContainerLifecycle>,
  action: () => T,
): Promise<Awaited<T>> {
  let lifecycle = await acquire();
  try {
    return await lifecycle.execute(action);
  } catch (error) {
    if (!isContainerLifecycleLost(error)) throw error;
    lifecycle = await recover(lifecycle);
    return await lifecycle.execute(action);
  }
}
