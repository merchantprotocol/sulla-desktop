// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';

/**
 * Remembers which steered inputs (orchestrator messages, inbox messages,
 * completions, wait wakes, human sends) were already put in front of the
 * model, so a later copy of the same input is never fed into a new prompt.
 *
 * The ids live in the thread's own metadata (`deliveredSteerIds`), so they
 * persist with the thread and survive an app restart. The list is bounded:
 * the oldest ids drop off first.
 *
 * A steer counts as delivered once its metadata carries `steerPromptIncludedAt`
 * (set by steerChannel.markSteerDelivered at a real prompt boundary) or once
 * any of its ids was recorded here.
 */
export class DeliveredSteerLedger {
  static readonly MAX_IDS = 500;
  static readonly METADATA_KEY = 'deliveredSteerIds';
  /** Producer ids that name exactly one delivery (other producer ids can repeat for the same task). */
  static readonly UNIQUE_PRODUCER_PREFIXES: readonly string[] = ['agent-wait:', 'agent-inbox:'];

  constructor(private readonly metadata: Record<string, any>) {}

  /** The ledger for one thread state; creates its metadata bag when missing. */
  static of(state: { metadata?: Record<string, any> }): DeliveredSteerLedger {
    if (!state.metadata || typeof state.metadata !== 'object') state.metadata = {};
    return new DeliveredSteerLedger(state.metadata);
  }

  /** True when the input was already part of a model prompt. */
  static wasPromptIncluded(message: ChatMessage | undefined | null): boolean {
    const at = (message as any)?.metadata?.steerPromptIncludedAt;
    return typeof at === 'number' && Number.isFinite(at);
  }

  /** Durable identities of one input: the ids that survive the message object being copied or re-dispatched. */
  static identitiesOf(message: ChatMessage | undefined | null): string[] {
    return DeliveredSteerLedger.identitiesOfMetadata((message as any)?.metadata, (message as any)?.id);
  }

  static identitiesOfMetadata(metadata: Record<string, any> | undefined | null, messageId?: unknown): string[] {
    const ids = new Set<string>();
    const add = (prefix: string, value: unknown) => {
      if (typeof value !== 'string') return;
      const id = value.trim();
      if (id) ids.add(`${ prefix }:${ id.slice(0, 300) }`);
    };
    const addMany = (prefix: string, values: unknown) => {
      if (Array.isArray(values)) for (const value of values) add(prefix, value);
    };
    add('message', messageId);
    if (!metadata || typeof metadata !== 'object') return [...ids];
    add('input', metadata.jobMessageId);
    addMany('input', metadata.jobMessageIds);
    add('input', metadata.inboxMessageId);
    addMany('input', metadata.inboxMessageIds);
    // Completion keys (`completion:<job>:<task>`) repeat when a resumed task
    // completes again, so they are not delivery identities.
    if (Array.isArray(metadata.parentInputWait)) {
      for (const wait of metadata.parentInputWait) if (wait?.kind !== 'completion') add('input', wait?.inputId);
    }
    const producerId = typeof metadata.inputProducerId === 'string' ? metadata.inputProducerId : '';
    if (DeliveredSteerLedger.UNIQUE_PRODUCER_PREFIXES.some(prefix => producerId.startsWith(prefix))) add('producer', producerId);
    if (typeof metadata.waitId === 'string' && metadata.waitId.trim()) add('producer', `agent-wait:${ metadata.waitId.trim() }`);
    add('send', metadata.humanSendId);
    addMany('send', metadata.humanSendIds);
    return [...ids];
  }

  /** Identities for a raw list of parent-input ids (job message / inbox / completion ids). */
  static identitiesOfInputIds(inputIds: readonly string[]): string[] {
    return DeliveredSteerLedger.identitiesOfMetadata({ jobMessageIds: [...inputIds] });
  }

  /** Record every message in the transcript that a prompt boundary already delivered. */
  recordDelivered(messages: readonly ChatMessage[] | undefined): void {
    if (!Array.isArray(messages)) return;
    const ids: string[] = [];
    for (const message of messages) {
      if (DeliveredSteerLedger.wasPromptIncluded(message)) ids.push(...DeliveredSteerLedger.identitiesOf(message));
    }
    this.add(ids);
  }

  /** True when this input (or a copy of it) was already delivered to the model. */
  wasDelivered(message: ChatMessage): boolean {
    if (DeliveredSteerLedger.wasPromptIncluded(message)) return true;
    return this.knowsAny(DeliveredSteerLedger.identitiesOf(message));
  }

  /** True when any of these identities was already delivered. */
  knowsAny(identities: readonly string[]): boolean {
    if (!identities.length) return false;
    const known = new Set(this.ids());
    return identities.some(id => known.has(id));
  }

  /** True when a still-pending steer in the transcript already carries one of these identities. */
  static hasPendingCopy(messages: readonly ChatMessage[] | undefined, identities: readonly string[]): boolean {
    if (!Array.isArray(messages) || !identities.length) return false;
    const wanted = new Set(identities);
    return messages.some(message => (message as any)?.role === 'user' && (message as any)?.metadata?.steerPending === true
      && DeliveredSteerLedger.identitiesOf(message).some(id => wanted.has(id)));
  }

  /**
   * Run-end filter: the leftover steers that were never delivered. Leftovers
   * that are copies of delivered input are dropped (returned in `replayed`).
   */
  static freshLeftovers<T extends ChatMessage>(state: { messages?: ChatMessage[]; metadata?: Record<string, any> }, leftovers: T[]): { fresh: T[]; replayed: T[] } {
    if (!leftovers.length) return { fresh: leftovers, replayed: [] };
    const ledger = DeliveredSteerLedger.of(state);
    ledger.recordDelivered(state.messages);
    return ledger.partition(leftovers);
  }

  /**
   * Injection dedupe: true when this parent input (job/inbox message ids, a
   * wait wake's `agent-wait:<waitId>`) was already delivered by an earlier
   * prompt or is already queued as a pending steer. Completion inputs are
   * never matched here (their keys repeat across resumed tasks).
   */
  static alreadyDeliveredOrQueued(state: { messages?: ChatMessage[]; metadata?: Record<string, any> }, kind: string,
    metadata: Record<string, any>, inputIds: readonly string[]): boolean {
    if (kind === 'completion') return false;
    const ledger = DeliveredSteerLedger.of(state);
    ledger.recordDelivered(state.messages);
    const identities = [
      ...DeliveredSteerLedger.identitiesOfInputIds(inputIds.filter(Boolean)),
      ...DeliveredSteerLedger.identitiesOfMetadata(metadata),
    ];
    return ledger.knowsAny(identities) || DeliveredSteerLedger.hasPendingCopy(state.messages, identities);
  }

  /** Split inputs into those never delivered and those that are replays of delivered input. */
  partition<T extends ChatMessage>(messages: readonly T[]): { fresh: T[]; replayed: T[] } {
    const fresh: T[] = [];
    const replayed: T[] = [];
    for (const message of messages) (this.wasDelivered(message) ? replayed : fresh).push(message);
    return { fresh, replayed };
  }

  private ids(): string[] {
    const stored = this.metadata[DeliveredSteerLedger.METADATA_KEY];
    return Array.isArray(stored) ? stored.filter((id: unknown): id is string => typeof id === 'string') : [];
  }

  private add(ids: readonly string[]): void {
    if (!ids.length) return;
    const current = this.ids();
    const known = new Set(current);
    const fresh: string[] = [];
    for (const id of ids) {
      if (known.has(id)) continue;
      known.add(id);
      fresh.push(id);
    }
    if (!fresh.length) return;
    this.metadata[DeliveredSteerLedger.METADATA_KEY] = [...current, ...fresh].slice(-DeliveredSteerLedger.MAX_IDS);
  }
}
