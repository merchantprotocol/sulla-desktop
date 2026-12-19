// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import { Service } from '@sulla/foundation';

import { CHECKPOINT_ID, FileThreadCheckpointRepository, THREAD_STATE_TTL_SECONDS } from './FileThreadCheckpointRepository';

import type { ConversationHistoryRecord } from '../../database/models/ConversationHistoryModel';
import type { BaseThreadState } from '../../nodes/Graph';

export { FileThreadCheckpointRepository, THREAD_STATE_TTL_SECONDS };

export interface ThreadStateRepository {
  save(state: BaseThreadState): Promise<void>;
  load(threadId: string): Promise<BaseThreadState | null>;
  delete(threadId: string): Promise<void>;
}
export interface RedisThreadStateClient {
  status: string;
  ping(): Promise<unknown>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  get(key: string): Promise<string | null>;
  del(key: string): Promise<unknown>;
}
export interface RedisThreadStateClientSource {
  getClient(): RedisThreadStateClient;
}
export interface ConversationHistoryLookup {
  getByThread(threadId: string): Promise<ConversationHistoryRecord | null>;
}
/** Stored conversation events (Postgres transcript + chat store), oldest first. */
export interface StoredConversationEvents {
  readConversation(id: string, options: { eventTypes?: readonly string[]; limit?: number; fromEnd?: boolean }): Promise<Array<{ type: string; event: Record<string, unknown> }>>;
}
export interface ThreadStateLogger {
  log(message: string): void;
  error(message: string, ...details: unknown[]): void;
}

const MAX_REDIS_CHECKPOINT_BYTES = 1024 * 1024;
export class MemoryThreadStateRepository extends Service implements ThreadStateRepository {
  private readonly states = new Map<string, BaseThreadState>();
  async save(state: BaseThreadState): Promise<void> { this.states.set(state.metadata.threadId, structuredClone(state)); }
  async load(threadId: string): Promise<BaseThreadState | null> {
    const state = this.states.get(threadId);
    return state ? structuredClone(state) : null;
  }
  async delete(threadId: string): Promise<void> { this.states.delete(threadId); }
}

export class RedisThreadStateRepository extends Service implements ThreadStateRepository {
  private static readonly KEY_PREFIX = 'sulla:threadstate:';
  private readonly memoryHeads = new Map<string, { id: string; state: BaseThreadState; expiresAt: number }>();
  private probeFailureLogged = false;
  constructor(
    private readonly clientSource: RedisThreadStateClientSource,
    private readonly ttlSeconds = THREAD_STATE_TTL_SECONDS,
    private readonly files?: FileThreadCheckpointRepository,
    private readonly logger: ThreadStateLogger = console,
    // Monotonic: a wall-clock jump must never evict a head whose Redis pointer is still live.
    private readonly now: () => number = () => performance.now(),
  ) { super() }

  async available(): Promise<boolean> {
    const client = this.clientSource.getClient();
    if (client.status !== 'ready') return false;
    try {
      await client.ping();
      return true;
    } catch {
      return false;
    }
  }

  async save(state: BaseThreadState): Promise<void> {
    const thread = state.metadata.threadId;
    const json = JSON.stringify(state);
    const client = this.clientSource.getClient();
    // Only remove the exact head observed before this publication. A concurrent
    // process may win SETEX after this read; sweeping the whole folder could
    // then unlink that process's live payload.
    const replacedId = await this.currentFileId(thread, client);
    let id: string | undefined;
    if (Buffer.byteLength(json) > MAX_REDIS_CHECKPOINT_BYTES) {
      try {
        if (!this.files) throw new Error('No checkpoint storage configured');
        id = await this.files.write(thread, json);
      } catch {
        this.logger.error('[ThreadStateStore] Payload write failed; using an expiring memory checkpoint');
        const memoryId = randomUUID();

        const publication = client.setex(this.key(thread), this.ttlSeconds, JSON.stringify({ sullaCheckpointMemory: 1, id: memoryId }));
        this.evictExpiredMemoryHeads();
        await publication;
        // Measured after SETEX returns, so the Redis pointer always expires first.
        this.memoryHeads.set(thread, { id: memoryId, state: JSON.parse(json), expiresAt: this.now() + this.ttlSeconds * 1000 });
        await this.files?.published(thread, undefined, replacedId, this.ttlSeconds);
        return;
      }
    }
    // SETEX is the only publication point. Never discover a head from disk.
    const publication = client.setex(this.key(thread), this.ttlSeconds,
      id ? JSON.stringify({ sullaCheckpointFile: 1, id }) : json);
    this.evictExpiredMemoryHeads();
    await publication;
    this.memoryHeads.delete(thread);
    await this.files?.published(thread, id, replacedId, this.ttlSeconds);
  }

  async load(threadId: string): Promise<BaseThreadState | null> {
    // Captured before the GET: another thread's save may evict the copy while the reply is in flight.
    const head = this.memoryHeads.get(threadId);
    const reply = this.clientSource.getClient().get(this.key(threadId));
    this.evictExpiredMemoryHeads();
    const json = await reply;
    const value = json ? JSON.parse(json) : null;
    const kind = this.pointerKind(value);
    if (kind === 'memory' && head && head.id === value.id) return structuredClone(head.state);
    this.memoryHeads.delete(threadId);
    if (kind === 'memory') return null;
    if (kind !== 'file') return value;
    if (!this.files) throw new Error('No checkpoint storage configured');
    return this.files.read(threadId, value.id);
  }

  async delete(threadId: string): Promise<void> {
    const client = this.clientSource.getClient();
    const replacedId = await this.currentFileId(threadId, client);
    const removed = await client.del(this.key(threadId));
    this.memoryHeads.delete(threadId);
    // DEL's integer reply is the confirmation boundary. Remove only the UUID
    // read before DEL; if another process publishes concurrently its fresh UUID
    // is never part of this cleanup set.
    if (Number(removed) > 0) await this.files?.remove(threadId, replacedId);
  }

  // Idle threads are never loaded again, so any thread's save or load checks expired copies. Redis expiry is
  // wall-clock, so the local deadline only says when to ask: a copy goes only once its pointer is gone or replaced.
  private evictExpiredMemoryHeads(): void {
    const now = this.now();

    this.memoryHeads.forEach(async(head, thread) => {
      if (head.expiresAt > now) return;
      head.expiresAt = Infinity; // A pending probe owns this head's next deadline.
      let json: string | null | undefined;

      try {
        json = await this.clientSource.getClient().get(this.key(thread));
      } catch {
        if (!this.probeFailureLogged) {
          this.probeFailureLogged = true;
          try {
            this.logger.error('[ThreadStateStore] Could not check memory checkpoint expiry');
          } catch { /* A logging failure must not strand the probe deadline. */ }
        }
      }
      if (this.memoryHeads.get(thread) !== head) return;
      if (json === undefined || this.isMemoryPointer(json, head.id)) head.expiresAt = this.now() + Math.min(this.ttlSeconds, 60) * 1000;
      else this.memoryHeads.delete(thread);
    });
  }

  private isMemoryPointer(json: string | null, id: string): boolean {
    try {
      const value = json ? JSON.parse(json) : null;
      return this.pointerKind(value) === 'memory' && value.id === id;
    } catch {
      return false;
    }
  }

  private pointerKind(value: Record<string, unknown> | null): 'file' | 'memory' | undefined {
    if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'id') ||
        typeof value.id !== 'string' || !CHECKPOINT_ID.test(value.id)) return;
    const keys = Object.keys(value);

    if (keys.length !== 2) return;
    if (keys.includes('sullaCheckpointFile') && value.sullaCheckpointFile === 1) return 'file';
    if (keys.includes('sullaCheckpointMemory') && value.sullaCheckpointMemory === 1) return 'memory';
  }

  private key(threadId: string): string { return RedisThreadStateRepository.KEY_PREFIX + threadId }

  private async currentFileId(thread: string, client: RedisThreadStateClient): Promise<string | undefined> {
    if (!this.files) return;
    try {
      const json = await client.get(this.key(thread));
      const value = json ? JSON.parse(json) as Record<string, unknown> : null;
      return value !== null && this.pointerKind(value) === 'file' ? value.id as string : undefined;
    } catch {
      // GC is best-effort; a failed read must never prevent the foreground SETEX/DEL.
      return;
    }
  }
}

/**
 * Last-resort thread restore: rebuilds a thread's messages from the stored
 * conversation in Postgres (agent transcript + chat store), never from the
 * ~/sulla/logs files, so it works with training logs off or the files gone.
 */
export class TranscriptRecoveryThreadStateRepository extends Service implements ThreadStateRepository {
  /** Newest stored messages restored; older turns are carried by the conversation summary. */
  static readonly MAX_RECOVERED_MESSAGES = 5_000;

  constructor(
    private readonly conversations: ConversationHistoryLookup,
    private readonly history: StoredConversationEvents,
    private readonly now: () => number = Date.now,
  ) { super(); }
  async save(_state: BaseThreadState): Promise<void> {}
  async delete(_threadId: string): Promise<void> {}
  async load(threadId: string): Promise<BaseThreadState | null> {
    const record = await this.conversations.getByThread(threadId);
    if (!record) return null;
    const stored = await this.history.readConversation(threadId, {
      eventTypes: ['message'],
      limit:      TranscriptRecoveryThreadStateRepository.MAX_RECOVERED_MESSAGES,
      fromEnd:    true,
    });
    const messages: BaseThreadState['messages'] = [];
    for (const entry of stored) {
      const event = this.messageEvent(entry.event);
      if (event) messages.push(this.recoveredMessage(event));
    }
    if (messages.length === 0) return null;
    const summary = this.summaryMessage(record.last_summary ?? null);
    if (summary) messages.unshift(summary);
    return this.reconstructedState(threadId, record, messages);
  }
  private messageEvent(event: Record<string, unknown>): Record<string, unknown> | null {
    return event.type === 'message' && event.role && event.content ? event : null;
  }
  private recoveredMessage(event: Record<string, unknown>): BaseThreadState['messages'][number] {
    const eventMetadata = this.asRecord(event.metadata) ?? {};
    const inputProducerId = typeof event.inputProducerId === 'string'
      ? event.inputProducerId
      : typeof eventMetadata.inputProducerId === 'string' ? eventMetadata.inputProducerId : undefined;
    const producer = this.producer(event, eventMetadata);
    const disposition = typeof event.disposition === 'string'
      ? event.disposition
      : typeof eventMetadata.disposition === 'string' ? eventMetadata.disposition : undefined;
    const metadata = {
      ...eventMetadata,
      timestamp: event.ts ? new Date(event.ts as string | number).getTime() : this.now(),
      ...(inputProducerId !== undefined ? { inputProducerId } : {}),
    };
    return {
      ...(typeof event.id === 'string' ? { id: event.id } : {}),
      role: event.role as BaseThreadState['messages'][number]['role'],
      content: event.content as BaseThreadState['messages'][number]['content'],
      ...(producer ? { producer } : {}),
      ...(disposition !== undefined ? { disposition } : {}),
      ...(typeof event.replyDisposition === 'string' ? { replyDisposition: event.replyDisposition } : {}),
      metadata,
    } as BaseThreadState['messages'][number];
  }
  private producer(event: Record<string, unknown>, metadata: Record<string, unknown>): Record<string, unknown> | undefined {
    const explicit = this.asRecord(event.producer) ?? this.asRecord(metadata.producer);
    if (explicit) return explicit;

    const source = event.producerKind === 'assistant_reply' ? event
      : metadata.producerKind === 'assistant_reply' ? metadata : undefined;
    if (!source) return;
    const identity: Record<string, unknown> = { producerKind: 'assistant_reply' };
    for (const field of ['runId', 'replyId', 'attempt', 'streamId', 'segment']) {
      if (source[field] !== undefined) identity[field] = source[field];
    }
    return identity;
  }
  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
  private summaryMessage(lastSummary: string | null): BaseThreadState['messages'][number] | null {
    if (!lastSummary) return null;
    try {
      const observations = JSON.parse(lastSummary);
      if (!Array.isArray(observations)) return null;
      const groups = [['🔴', '**Critical Context:**'], ['🟡', '**Key Context:**'], ['⚪', '**Background:**']]
        .map(([priority, heading]) => {
          const matches = observations.filter(observation => observation.priority === priority);
          return matches.length ? `${ heading }\n${ matches.map(observation => `• ${ observation.content }`).join('\n') }` : null;
        }).filter((section): section is string => Boolean(section));
      return groups.length ? {
        role: 'assistant', content: `## Conversation Summary\n\n${ groups.join('\n\n') }`,
        metadata: { _conversationSummary: true, timestamp: this.now() },
      } : null;
    } catch { return null; }
  }
  private reconstructedState(
    threadId: string, record: ConversationHistoryRecord, messages: BaseThreadState['messages'],
  ): BaseThreadState {
    return { messages, metadata: {
      action: 'direct_answer', threadId, wsChannel: record.channel_id ?? '', conversationId: record.id,
      cycleComplete: false, waitingForUser: true, isSubAgent: false, subAgentDepth: 0, llmModel: '', llmLocal: false,
      options: {}, currentNodeId: 'input_handler', consecutiveSameNode: 0, iterations: 0, revisionCount: 0,
      maxIterationsReached: false, memory: { knowledgeBaseContext: '', chatSummariesContext: record.summary ?? '' },
      subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
      finalSummary: '', finalState: 'running', returnTo: null,
    } };
  }
}

export class FallbackThreadStateRepository extends Service implements ThreadStateRepository {
  private readonly operations = new Map<string, Promise<unknown>>();

  constructor(
    private readonly redis: RedisThreadStateRepository,
    private readonly memory: ThreadStateRepository,
    private readonly recovery: ThreadStateRepository,
    private readonly logger: ThreadStateLogger,
  ) { super() }

  async save(state: BaseThreadState): Promise<void> {
    const snapshot = structuredClone(state);
    await this.sequence(snapshot.metadata.threadId, async() => {
      if (await this.redis.available()) {
        try {
          await this.redis.save(snapshot);
          await this.memory.delete(snapshot.metadata.threadId);
          return;
        } catch {
          // Redis errors and JSON parse errors can embed private checkpoint contents.
          this.logger.error('[ThreadStateStore] Checkpoint save failed; using memory fallback');
        }
      }
      await this.memory.save(snapshot);
    });
  }

  async load(threadId: string): Promise<BaseThreadState | null> {
    return this.sequence(threadId, () => this.loadSnapshot(threadId));
  }

  private async loadSnapshot(threadId: string): Promise<BaseThreadState | null> {
    if (await this.redis.available()) {
      try {
        const state = await this.redis.load(threadId);
        if (state) return state;
      } catch { this.logger.error('[ThreadStateStore] Checkpoint read failed; trying fallback') }
    }
    const fallback = await this.memory.load(threadId);
    if (fallback) return fallback;
    try {
      const recovered = await this.recovery.load(threadId);
      if (recovered) this.logger.log(`[ThreadStateStore] Restored thread ${ threadId } from the stored transcript, messages=${ recovered.messages.length }`);
      return recovered;
    } catch (error) {
      this.logger.error('[ThreadStateStore] Transcript restoration failed for thread', threadId, error);
      return null;
    }
  }

  async delete(threadId: string): Promise<void> {
    return await this.sequence(threadId, async() => {
      await this.deleteCachedState(threadId);
      await this.memory.delete(threadId);
    });
  }

  private async deleteCachedState(threadId: string): Promise<void> {
    if (await this.redis.available()) {
      try {
        await this.redis.delete(threadId);
        this.logger.log(`[ThreadStateStore] Deleted thread ${ threadId } from Redis`);
      } catch (error) { this.logger.error('[ThreadStateStore] Redis delete failed:', error) }
    }
  }

  private async sequence<T>(threadId: string, operation: () => Promise<T>): Promise<T> {
    const pending = this.operations.get(threadId);
    const current = pending ? pending.then(operation, operation) : operation();
    this.operations.set(threadId, current);
    try {
      return await current;
    } finally {
      if (this.operations.get(threadId) === current) this.operations.delete(threadId);
    }
  }
}
