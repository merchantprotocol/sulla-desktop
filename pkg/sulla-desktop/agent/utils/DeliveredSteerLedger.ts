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

  /**
   * True when this input (or a copy of it) was already delivered to the model.
   * A steer is a replay only when its own message id is known, or when ALL of
   * its input ids are known: one delivered id riding with a new one must not
   * hide the new one. Input that carries no ids is never a replay.
   */
  wasDelivered(message: ChatMessage): boolean {
    if (DeliveredSteerLedger.wasPromptIncluded(message)) return true;
    const ownId = DeliveredSteerLedger.identitiesOfMetadata(undefined, (message as any)?.id);
    if (this.knowsAny(ownId)) return true;
    return this.knowsAll(DeliveredSteerLedger.identitiesOfMetadata((message as any)?.metadata));
  }

  /** True when there is at least one identity and every one was already delivered. */
  knowsAll(identities: readonly string[]): boolean {
    if (!identities.length) return false;
    const known = new Set(this.ids());
    return identities.every(id => known.has(id));
  }

  /** True when any of these identities was already delivered. */
  knowsAny(identities: readonly string[]): boolean {
    if (!identities.length) return false;
    const known = new Set(this.ids());
    return identities.some(id => known.has(id));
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
   * Injection dedupe, per input id: splits parent-input ids (job/inbox message
   * ids) into those already delivered by an earlier prompt, those already
   * queued as a pending steer, and the fresh ones still to inject. `replay` is
   * true only when nothing fresh remains. Input without ids falls back to its
   * metadata identities (a wait wake's `agent-wait:<waitId>`, a human send id)
   * and is a replay only when all of them are known; input with no identity
   * at all is never a replay. Completion inputs are never matched here (their
   * keys repeat across resumed tasks).
   */
  static splitParentInput(state: { messages?: ChatMessage[]; metadata?: Record<string, any> }, kind: string,
    metadata: Record<string, any>, inputIds: readonly string[]): ParentInputReplaySplit {
    const ids = [...new Set(inputIds.filter(id => typeof id === 'string' && id.length > 0))];
    if (kind === 'completion') return new ParentInputReplaySplit(ids, [], [], false);
    const ledger = DeliveredSteerLedger.of(state);
    ledger.recordDelivered(state.messages);
    const pending = DeliveredSteerLedger.pendingIdentities(state.messages);
    if (!ids.length) {
      const identities = DeliveredSteerLedger.identitiesOfMetadata(metadata);
      const replay = identities.length > 0 && identities.every(id => ledger.knowsAny([id]) || pending.has(id));
      return new ParentInputReplaySplit([], [], [], replay);
    }
    const fresh: string[] = [];
    const delivered: string[] = [];
    const queued: string[] = [];
    for (const id of ids) {
      const identities = DeliveredSteerLedger.identitiesOfInputIds([id]);
      if (ledger.knowsAny(identities)) delivered.push(id);
      else if (identities.some(identity => pending.has(identity))) queued.push(id);
      else fresh.push(id);
    }
    return new ParentInputReplaySplit(fresh, delivered, queued, fresh.length === 0);
  }

  /** True when this whole parent input is a replay (see splitParentInput). */
  static alreadyDeliveredOrQueued(state: { messages?: ChatMessage[]; metadata?: Record<string, any> }, kind: string,
    metadata: Record<string, any>, inputIds: readonly string[]): boolean {
    return DeliveredSteerLedger.splitParentInput(state, kind, metadata, inputIds).replay;
  }

  /** Every identity carried by a still-pending user steer in the transcript. */
  private static pendingIdentities(messages: readonly ChatMessage[] | undefined): Set<string> {
    const identities = new Set<string>();
    if (!Array.isArray(messages)) return identities;
    for (const message of messages) {
      if ((message as any)?.role !== 'user' || (message as any)?.metadata?.steerPending !== true) continue;
      for (const id of DeliveredSteerLedger.identitiesOf(message)) identities.add(id);
    }
    return identities;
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

/**
 * Result of DeliveredSteerLedger.splitParentInput: which parent-input ids are
 * still fresh, which were already delivered (their durable source should be
 * acknowledged so it stops being re-sent) and which are already queued.
 */
export class ParentInputReplaySplit {
  constructor(
    readonly fresh: readonly string[],
    readonly delivered: readonly string[],
    readonly queued: readonly string[],
    readonly replay: boolean,
  ) {}

  /** Ids that must not be injected again (delivered or already queued). */
  get dropped(): readonly string[] {
    return [...this.delivered, ...this.queued];
  }

  /** The metadata with dropped ids removed from its job/inbox message id fields. */
  metadataWithoutDropped(metadata: Record<string, any>): Record<string, any> {
    const dropped = new Set(this.dropped);
    if (!dropped.size) return metadata;
    const next: Record<string, any> = { ...metadata };
    for (const key of ['jobMessageId', 'inboxMessageId']) {
      if (typeof next[key] === 'string' && dropped.has(next[key])) delete next[key];
    }
    for (const key of ['jobMessageIds', 'inboxMessageIds']) {
      if (Array.isArray(next[key])) next[key] = next[key].filter((id: unknown) => !(typeof id === 'string' && dropped.has(id)));
    }
    return next;
  }
}
