// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import type { WakeAdmissionRequest } from '@pkg/main/power/WakeAdmissionTypes';
import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import type { BaseThreadState } from '../nodes/Graph';
import { MemoryAdmissionNoticePublisher } from './MemoryAdmissionNoticePublisher';

export type AgentContainerLaunchKind = 'chat' | 'delegated' | 'standalone';

/** Applies the shared admission policy to a single physical container start. */
export class AgentContainerStartAdmission {
  /** A physical `docker start` that hangs this long is aborted rather than held. */
  static readonly PHYSICAL_START_TIMEOUT_MS = 60_000;

  constructor(
    private readonly admission: ReturnType<typeof getWakeAdmission>,
    private readonly memoryWaitNotice: MemoryAdmissionNoticePublisher = new MemoryAdmissionNoticePublisher(),
  ) {}

  /**
   * Wait until the Mac is awake, without reserving a launch slot. A human launch
   * counts as proof of full wake, so a dark-wake hold never parks it.
   */
  async waitUntilAwake(signal: AbortSignal | undefined, launch: { kind: AgentContainerLaunchKind; state: BaseThreadState }): Promise<void> {
    const humanLaunch = this.priority(launch.kind, launch.state) === 'human';
    for (;;) {
      if (signal?.aborted) throw this.abortError();
      // Re-offered every check: the admission releases only a long-stuck dark-wake hold.
      if (humanLaunch) this.admission.onHumanWakeEvidence();
      if (this.admission.readiness().ready) return;
      await this.waitBeforeReadinessCheck(signal);
    }
  }

  admit<T>(
    kind: AgentContainerLaunchKind,
    state: BaseThreadState,
    signal: AbortSignal | undefined,
    start: (startSignal: AbortSignal) => T | Promise<T>,
  ): Promise<T> {
    const noticeToken = globalThis.crypto.randomUUID();
    let memoryWaitActive = false;
    let memoryWaitReason: MemoryWaitReason | undefined;
    const request: WakeAdmissionRequest = {
      kind: 'container',
      priority: this.priority(kind, state),
      ...(signal ? { signal } : {}),
      onMemoryWait: (waiting, reason?: MemoryWaitReason) => {
        if (waiting === memoryWaitActive && (!waiting || reason === memoryWaitReason)) return;
        memoryWaitActive = waiting;
        memoryWaitReason = waiting ? reason : undefined;
        this.memoryWaitNotice.update(state, waiting, noticeToken, reason);
      },
    };
    return this.admission.admitStart(request, admissionSignal => start(AbortSignal.any([
      admissionSignal,
      AbortSignal.timeout(AgentContainerStartAdmission.PHYSICAL_START_TIMEOUT_MS),
    ]))).finally(() => {
      if (!memoryWaitActive) return;
      memoryWaitActive = false;
      memoryWaitReason = undefined;
      this.memoryWaitNotice.update(state, false, noticeToken);
    });
  }

  private priority(kind: AgentContainerLaunchKind, state: BaseThreadState): 'automatic' | 'human' {
    if (kind !== 'chat') return 'automatic';

    const metadata = state.metadata as Record<string, unknown>;
    const inputMetadata = this.currentInputMetadata(state);
    // These are the only human signals produced by verified ingress paths:
    // the normalized receipt on this run's input, a durable inbox row whose
    // kind/producer identify a human sender, a remote-A2A row with validated
    // human authorKind, or the owner-checked decision reply marker. Channel
    // and input-source labels describe routing, not who authored it.
    const decisionFollowUp = metadata.reportingDecisionFollowUp as { id?: unknown; threadId?: unknown } | undefined;
    if (this.hasHumanSendReceipt(inputMetadata?.humanSend)
      || (inputMetadata && this.hasVerifiedHumanInbox(inputMetadata))
      || (inputMetadata && this.hasVerifiedRemoteHuman(inputMetadata))
      || (typeof decisionFollowUp?.id === 'string'
        && decisionFollowUp.id.length > 0
        && decisionFollowUp.threadId === state.metadata.threadId)) {
      return 'human';
    }

    return 'automatic';
  }

  private currentInputMetadata(state: BaseThreadState): Record<string, unknown> | undefined {
    const inputId = (state.metadata as Record<string, unknown>).clientRunId;
    if (typeof inputId !== 'string' || !inputId) return undefined;
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const message = state.messages[index];
      if (message?.id === inputId && message.role === 'user') return this.asRecord(message.metadata);
    }
    return undefined;
  }

  private hasHumanSendReceipt(value: unknown): boolean {
    const receipt = this.asRecord(value);
    return typeof receipt?.sendId === 'string'
      && /^[A-Za-z0-9_.:-]{1,128}$/.test(receipt.sendId)
      && (receipt.route === 'idle' || receipt.route === 'steer' || receipt.route === 'new_turn')
      && receipt.path === 'sent_fresh'
      && typeof receipt.enqueuedAtMs === 'number'
      && Number.isFinite(receipt.enqueuedAtMs);
  }

  private hasVerifiedRemoteHuman(metadata: Record<string, unknown>): boolean {
    const envelope = this.asRecord(metadata.remoteA2a);
    const cloudMessageId = envelope?.cloudMessageId;
    const messageIds = metadata.inboxMessageIds;
    const kinds = metadata.inboxMessageKinds;
    const producerId = metadata.inputProducerId;
    return metadata.source === 'agent_inbox'
      && Array.isArray(kinds) && kinds.includes('peer')
      && envelope?.authorKind === 'human'
      && typeof cloudMessageId === 'string' && cloudMessageId.length > 0
      && Array.isArray(messageIds)
      && messageIds.some(id => typeof id === 'string'
        && id.startsWith(`cloud-human:${ cloudMessageId }:`)
        && producerId === `agent-inbox:${ id }`);
  }

  private hasVerifiedHumanInbox(metadata: Record<string, unknown>): boolean {
    const messageIds = metadata.inboxMessageIds;
    const kinds = metadata.inboxMessageKinds;
    const producerId = metadata.inputProducerId;
    return metadata.source === 'agent_inbox'
      && Array.isArray(kinds) && kinds.includes('human')
      && Array.isArray(messageIds)
      && messageIds.some(id => typeof id === 'string' && id.length > 0 && producerId === `agent-inbox:${ id }`);
  }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : undefined;
  }

  private waitBeforeReadinessCheck(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(this.abortError());
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(this.abortError());
      const timer = setTimeout(() => finish(), 1_000);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private abortError(): Error {
    const error = new Error('Agent container startup was aborted while waiting for the Mac to wake.');
    error.name = 'AbortError';
    return error;
  }
}
