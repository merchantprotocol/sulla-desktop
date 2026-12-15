// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import type { BaseThreadState } from '../nodes/Graph';

export type AgentContainerLaunchKind = 'chat' | 'delegated' | 'standalone';

/** Applies the shared admission policy to a single physical container start. */
export class AgentContainerStartAdmission {
  constructor(private readonly admission: ReturnType<typeof getWakeAdmission>) {}

  admit<T>(
    kind: AgentContainerLaunchKind,
    state: BaseThreadState,
    signal: AbortSignal | undefined,
    start: () => T | Promise<T>,
  ): Promise<T> {
    return this.admission.admitStart({
      kind: 'container',
      priority: this.priority(kind, state),
      ...(signal ? { signal } : {}),
    }, start);
  }

  private priority(kind: AgentContainerLaunchKind, state: BaseThreadState): 'automatic' | 'human' {
    if (kind !== 'chat') return 'automatic';

    const metadata = state.metadata as Record<string, unknown>;
    const remoteA2a = metadata.remoteA2a as { authorKind?: unknown } | undefined;
    const decisionFollowUp = metadata.reportingDecisionFollowUp as { id?: unknown; threadId?: unknown } | undefined;
    if (metadata.humanSend === true
      || metadata.source === 'slack'
      || remoteA2a?.authorKind === 'human'
      || (typeof decisionFollowUp?.id === 'string'
        && decisionFollowUp.id.length > 0
        && decisionFollowUp.threadId === state.metadata.threadId)) {
      return 'human';
    }

    const inputSource = typeof metadata.inputSource === 'string'
      ? metadata.inputSource.trim().toLowerCase()
      : '';
    return ['keyboard', 'voice', 'microphone', 'secretary-chat', 'secretary-wake'].includes(inputSource)
      ? 'human'
      : 'automatic';
  }
}
