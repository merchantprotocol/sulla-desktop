// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopRelayHistoryPorts, DesktopRelayLog, ScopedRelayBinding, ScopedRelayRunBinding } from './DesktopRelayPorts';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';

export type RelayTurnRole = 'user' | 'assistant' | 'tool';

/**
 * Writes committed relay turns to the sync log (local claude_messages +
 * sync_queue push). The desktop is the system of record for relay
 * conversations: turns are scribed independently of WebSocket delivery, so a
 * phone that was asleep recovers them from history. Propagate commit errors
 * so committed live frames never advertise unsaved data.
 */
export class DesktopRelayTurnScribe {
  constructor(
    private readonly history: DesktopRelayHistoryPorts,
    _log: DesktopRelayLog,
  ) {}

  async scribe(conversationId: string | undefined, role: RelayTurnRole, content: string, opts?: { id?: string, ts?: string, delivery?: ScopedRelayRunBinding & { run: string } }): Promise<void> {
    if (!conversationId || !content.trim()) return;
    await this.history.scribe({
      conversationId, role, content, ts: opts?.ts ?? new Date().toISOString(), id: opts?.id, ...(opts?.delivery ? { delivery: opts.delivery } : {}),
    });
  }

  /** The durable key carried by a mobile-originated graph input. */
  inputProducerId(conversationId: string, clientRunId: string): string {
    return `relay:${ conversationId }:${ clientRunId }`;
  }

  /** Read the producer envelope from a graph event without trusting untyped event data. */
  readProducerIdentity(value: unknown): ProducerIdentity | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const event = value as Record<string, unknown>;
    const candidate = event.producer && typeof event.producer === 'object'
      ? event.producer as Record<string, unknown>
      : event;
    if (candidate.producerKind !== 'assistant_reply'
      || typeof candidate.runId !== 'string' || !candidate.runId
      || typeof candidate.replyId !== 'string' || !candidate.replyId
      || !Number.isSafeInteger(candidate.attempt) || (candidate.attempt as number) < 0
      || typeof candidate.streamId !== 'string' || !candidate.streamId
      || !Number.isSafeInteger(candidate.segment) || (candidate.segment as number) < 0) return undefined;
    return candidate as unknown as ProducerIdentity;
  }

  /** Stable frame ID for a logical assistant segment, independent of attempt timestamps. */
  deriveProducerId(conversationId: string, clientRunId: string, identity: ProducerIdentity): string {
    return `relay-reply:${ encodeURIComponent(conversationId) }:${ encodeURIComponent(clientRunId) }:${ encodeURIComponent(identity.replyId) }:s${ identity.segment }`;
  }

  deriveId(conversationId: string, role: RelayTurnRole, content: string, ts: string): string {
    return this.history.deriveMessageId(conversationId, role, content, ts);
  }

  /** Scribe a turn under a freshly derived id and return that id, so mobile persists the same row. */
  async scribeDerived(conversationId: string, role: RelayTurnRole, content: string): Promise<string> {
    const ts = new Date().toISOString();
    const id = this.deriveId(conversationId, role, content, ts);
    await this.scribe(conversationId, role, content, { id, ts });
    return id;
  }

  acceptUserTurn(
    conversationId: string,
    id: string,
    content: string,
    scope?: ScopedRelayBinding,
    delivery?: ScopedRelayRunBinding & { run: string },
    pairedDispatch?: { hostDeviceId: string; peerDeviceId: string; providerId: string; modelId: string; agentId?: string },
  ): ReturnType<DesktopRelayHistoryPorts['acceptUserTurn']> {
    return this.history.acceptUserTurn({ conversationId, role: 'user', content, id, ts: new Date().toISOString(),
      ...(scope ? { scope } : {}), ...(delivery ? { delivery } : {}), ...(pairedDispatch ? { pairedDispatch } : {}) });
  }
}
