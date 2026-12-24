// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import { WakeAdmissionCancelledError, type WakeAdmissionRequest } from '@pkg/main/power/WakeAdmissionTypes';
import type { MemoryWaitReason } from '@pkg/shared/agentReadinessStatus';
import type { BaseThreadState } from '../nodes/Graph';
import { MemoryAdmissionNoticePublisher } from './MemoryAdmissionNoticePublisher';
import { MemoryWaitNoticeSession } from './MemoryWaitNoticeSession';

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
   * never waits: a person sending a chat is proof the Mac is awake, so it offers
   * that evidence (releasing a long-stuck dark-wake hold for background work) and
   * returns at once.
   */
  async waitUntilAwake(signal: AbortSignal | undefined, launch: { kind: AgentContainerLaunchKind; state: BaseThreadState }): Promise<void> {
    if (signal?.aborted) throw this.abortError(launch.kind, 'aborted-before-wake-check', signal.reason);
    if (this.priority(launch.kind, launch.state) === 'human') {
      this.admission.onHumanWakeEvidence();
      return;
    }
    for (;;) {
      if (signal?.aborted) throw this.abortError(launch.kind, 'aborted-while-waiting-for-wake', signal.reason);
      if (this.admission.readiness().ready) return;
      await this.waitBeforeReadinessCheck(launch.kind, signal);
    }
  }

  admit<T>(
    kind: AgentContainerLaunchKind,
    state: BaseThreadState,
    signal: AbortSignal | undefined,
    start: (startSignal: AbortSignal) => T | Promise<T>,
  ): Promise<T> {
    const memoryWaitSession = new MemoryWaitNoticeSession(this.memoryWaitNotice, state);
    const request: WakeAdmissionRequest = {
      kind: 'container',
      priority: this.priority(kind, state),
      ...(signal ? { signal } : {}),
      onMemoryWait: (waiting, reason?: MemoryWaitReason) => {
        memoryWaitSession.setWaiting(waiting, reason);
      },
    };
    return this.admission.admitStart(request, admissionSignal => this.startWithTimeout(admissionSignal, start))
      .finally(() => memoryWaitSession.clear());
  }

  /**
   * A hung `docker start` is a retryable failure, not a cancellation: its timeout
   * abort is rethrown as a plain error (no AbortError cause) so the caller retries it
   * instead of quietly ending the run as cancelled.
   */
  private async startWithTimeout<T>(admissionSignal: AbortSignal, start: (startSignal: AbortSignal) => T | Promise<T>): Promise<T> {
    const timeout = AbortSignal.timeout(AgentContainerStartAdmission.PHYSICAL_START_TIMEOUT_MS);
    try {
      return await start(AbortSignal.any([admissionSignal, timeout]));
    } catch (error) {
      if (timeout.aborted && !admissionSignal.aborted) {
        throw new Error(`Agent container start timed out after ${ AgentContainerStartAdmission.PHYSICAL_START_TIMEOUT_MS / 1_000 }s.`);
      }
      throw error;
    }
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

  private waitBeforeReadinessCheck(kind: AgentContainerLaunchKind, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.reject(this.abortError(kind, 'aborted-while-waiting-for-wake', signal.reason));
    return new Promise((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(this.abortError(kind, 'aborted-while-waiting-for-wake', signal?.reason));
      const timer = setTimeout(() => finish(), 1_000);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) onAbort();
    });
  }

  private abortError(kind: AgentContainerLaunchKind, where: string, signalReason?: unknown): WakeAdmissionCancelledError {
    console.warn('[AgentContainerStartAdmission] Container start cancelled.', {
      kind,
      where,
      signalReason: signalReason instanceof Error ? `${ signalReason.name }: ${ signalReason.message }` : signalReason === undefined ? undefined : String(signalReason),
    });
    return new WakeAdmissionCancelledError('aborted', signalReason);
  }
}
