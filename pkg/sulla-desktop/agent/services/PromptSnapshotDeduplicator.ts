// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PromptSnapshotHasher } from './PromptSnapshotHasher';

/** One conversation event, in the shape SullaLogger records (`ts`, `type`, then any fields). */
export interface PromptDedupEvent {
  ts:            string;
  type:          string;
  [key: string]: unknown;
}

/** How a request record's messages start: from its snapshot, or from the previous request. */
export type PromptBase = 'snapshot' | 'previous';

/** The full prompt, written once per distinct prompt content. */
export interface PromptSnapshotRecord extends PromptDedupEvent {
  type:       'prompt_snapshot';
  snapshotId: string;
  system?:    unknown;
  tools?:     unknown;
  messages:   unknown[];
}

/** An `llm_call` request with its prompt replaced by a reference plus the messages that are new. */
export interface PromptRequestRecord extends PromptDedupEvent {
  type:             'llm_call';
  direction:        'request';
  promptRef:        string;
  promptBase:       PromptBase;
  baseMessageCount: number;
  newMessages:      unknown[];
}

export interface PromptDedupResult {
  /** Records to store, in order. Non-request events come back unchanged as the only record. */
  records: PromptDedupEvent[];
}

/** What is remembered about the last request seen for one conversation. */
interface ConversationPromptState {
  snapshotId:       string;
  /** Hash of the system prompt and tools; any change forces a new snapshot. */
  frameKey:         string;
  /** JSON of every message in the previous request, in order. */
  messageJson:      string[];
  /** Snapshots already emitted for this conversation. */
  emittedSnapshots: Set<string>;
}

/**
 * Stores each prompt in full only once. Pure: no I/O, state lives in the
 * instance, one entry per conversation until forget() or a run-ending event.
 * Shared by the training-log export and the Postgres transcript writer.
 *
 * For an `llm_call` request (an event with direction "request" and a
 * messages array):
 * - The first request of a conversation, and any request whose system prompt
 *   or tools changed or whose earlier messages changed (context refresh,
 *   trim, compaction), emits a `prompt_snapshot` record holding the full
 *   prompt under a content-hash id, then the request record with
 *   `promptBase: "snapshot"`, `baseMessageCount` = all snapshot messages and
 *   no new messages. A snapshot already emitted for this conversation is
 *   referenced, not repeated.
 * - A request that only appends messages to the previous request emits just
 *   the request record: `promptRef`, `promptBase: "previous"`,
 *   `baseMessageCount` (messages reused from the previous request) and
 *   `newMessages`.
 * Request records keep every other field (model, provider, maxTokens,
 * temperature, metrics), so each call's own parameters stay exact.
 * Every other event is returned unchanged.
 *
 * Returned arrays are copies, but message objects are shared with the
 * caller; serialize the records before the caller can mutate them.
 * Format and rebuild rules: docs/training-log-format.md.
 */
export class PromptSnapshotDeduplicator {
  static readonly snapshotType = 'prompt_snapshot';
  /** Events that end a conversation run; its prompt state is dropped after them. */
  private static readonly endEventTypes = new Set(['graph_completed', 'graph_aborted', 'workflow_completed']);

  private readonly conversations = new Map<string, ConversationPromptState>();

  constructor(private readonly hasher: PromptSnapshotHasher = new PromptSnapshotHasher()) {}

  encode(conversationId: string, event: PromptDedupEvent): PromptDedupResult {
    const records = this.isPromptRequest(event) ? this.encodeRequest(conversationId, event) : [event];

    if (PromptSnapshotDeduplicator.endEventTypes.has(event.type)) this.forget(conversationId);
    return { records };
  }

  /** Drop what is remembered for a conversation; its next request emits a full snapshot. */
  forget(conversationId: string): void {
    this.conversations.delete(conversationId);
  }

  /** Drop every conversation, e.g. when records start going to a new, empty destination. */
  clear(): void {
    this.conversations.clear();
  }

  private isPromptRequest(event: PromptDedupEvent): event is PromptDedupEvent & { messages: unknown[] } {
    return event.type === 'llm_call' && event.direction === 'request' && Array.isArray(event.messages);
  }

  private encodeRequest(conversationId: string, event: PromptDedupEvent & { messages: unknown[] }): PromptDedupEvent[] {
    const { system, tools, messages, ...rest } = event;
    const systemJson = this.json(system);
    const toolsJson = this.json(tools);
    const messageJson = messages.map(message => this.json(message) ?? 'null');
    const frameKey = this.hasher.digest([systemJson ?? '~', toolsJson ?? '~']);
    const previous = this.conversations.get(conversationId);

    if (previous && this.extendsPrevious(previous, frameKey, messageJson)) {
      const baseMessageCount = previous.messageJson.length;

      previous.messageJson = messageJson;
      return [this.requestRecord(rest, previous.snapshotId, 'previous', baseMessageCount, messages.slice(baseMessageCount))];
    }

    const snapshotId = this.hasher.snapshotId(systemJson, toolsJson, messageJson);
    const emittedSnapshots = previous?.emittedSnapshots ?? new Set<string>();
    const records: PromptDedupEvent[] = [];

    if (!emittedSnapshots.has(snapshotId)) {
      records.push(this.snapshotRecord(event.ts, snapshotId, system, tools, messages));
      emittedSnapshots.add(snapshotId);
    }
    records.push(this.requestRecord(rest, snapshotId, 'snapshot', messages.length, []));
    this.conversations.set(conversationId, { snapshotId, frameKey, messageJson, emittedSnapshots });
    return records;
  }

  private extendsPrevious(previous: ConversationPromptState, frameKey: string, messageJson: readonly string[]): boolean {
    if (previous.frameKey !== frameKey || messageJson.length < previous.messageJson.length) return false;
    return previous.messageJson.every((message, index) => message === messageJson[index]);
  }

  private snapshotRecord(ts: string, snapshotId: string, system: unknown, tools: unknown, messages: unknown[]): PromptSnapshotRecord {
    return {
      ts,
      type: 'prompt_snapshot',
      snapshotId,
      ...(system === undefined ? {} : { system }),
      ...(tools === undefined ? {} : { tools }),
      messages: messages.slice(),
    };
  }

  private requestRecord(rest: Record<string, unknown>, promptRef: string, promptBase: PromptBase, baseMessageCount: number, newMessages: unknown[]): PromptRequestRecord {
    return {
      ...rest,
      ts:        String(rest.ts),
      type:      'llm_call',
      direction: 'request',
      promptRef,
      promptBase,
      baseMessageCount,
      newMessages,
    };
  }

  /** JSON text of a value, or undefined when JSON cannot represent it. */
  private json(value: unknown): string | undefined {
    if (value === undefined) return undefined;
    return JSON.stringify(value) ?? undefined;
  }
}
