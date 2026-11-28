// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

import { Service } from '@sulla/foundation';

import type { ConversationHistoryRecord } from '../../database/models/ConversationHistoryModel';
import type { BaseThreadState } from '../../nodes/Graph';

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
export interface ThreadStateLogger {
  log(message: string): void;
  error(message: string, ...details: unknown[]): void;
}

export const THREAD_STATE_TTL_SECONDS = 3600;
const CHECKPOINT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const MAX_REDIS_CHECKPOINT_BYTES = 1024 * 1024;
const MAX_RUNTIME_CHECKPOINT_SWEEP_FILES = 64;
const MAX_RUNTIME_CHECKPOINT_SWEEP_FOLDERS = 8;
const RUNTIME_CHECKPOINT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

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
      return this.pointerKind(value) === 'file' ? value.id as string : undefined;
    } catch {
      // GC is best-effort; a failed read must never prevent the foreground SETEX/DEL.
      return;
    }
  }
}

/** Immutable payloads. A pathname is never evidence that a checkpoint is current. */
export class FileThreadCheckpointRepository {
  private lastRuntimeSweepAt = Number.NEGATIVE_INFINITY;
  private sweepTask?: Promise<void>;
  private startupSweepTask?: Promise<void>;
  private runtimeSweepFolder = '';
  private readonly runtimeSweepFiles = new Map<string, string>();

  constructor(
    private readonly directory: () => string,
    private readonly now: () => number = Date.now,
    private readonly logger: ThreadStateLogger = console,
    private readonly monotonicNow: () => number = () => performance.now(),
    private readonly scheduleRuntimeSweep: (sweep: () => Promise<void>) => Promise<void> =
      sweep => new Promise<void>(resolve => setImmediate(resolve)).then(sweep),
  ) {}

  private folder(thread: string): string {
    return path.join(this.directory(), createHash('sha256').update(thread).digest('hex'));
  }

  async write(thread: string, json: string): Promise<string> {
    const id = randomUUID();
    const folder = this.folder(thread);
    const file = path.join(folder, id + '.json');
    const tmp = file + '.tmp';
    await fs.promises.mkdir(folder, { recursive: true, mode: 0o700 });
    try {
      await fs.promises.writeFile(tmp, json, { flag: 'wx', mode: 0o600, flush: true });
      await fs.promises.rename(tmp, file);
      return id;
    } finally {
      await fs.promises.rm(tmp, { force: true });
    }
  }

  async read(thread: string, id: unknown): Promise<BaseThreadState> {
    if (typeof id !== 'string' || !CHECKPOINT_ID.test(id)) throw new Error('Invalid checkpoint pointer');
    const state = JSON.parse(await fs.promises.readFile(path.join(this.folder(thread), id + '.json'), 'utf8'));
    if (state?.metadata?.threadId !== thread || !Array.isArray(state.messages)) throw new Error('Invalid checkpoint payload');
    return state;
  }

  // Called only after SETEX succeeds, in the same per-thread queue as saves and loads.
  async published(thread: string, id?: string, replacedId?: string, ttlSeconds = THREAD_STATE_TTL_SECONDS): Promise<void> {
    const folder = this.folder(thread);
    try {
      if (id) {
        const time = new Date(this.now());
        await fs.promises.utimes(path.join(folder, id + '.json'), time, time);
      }
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        this.logger.error('[ThreadStateStore] Published checkpoint housekeeping failed');
      }
    }

    if (replacedId && replacedId !== id) await this.remove(thread, replacedId);
    this.opportunisticSweep(ttlSeconds);
  }

  async remove(thread: string, id?: string): Promise<void> {
    if (!id || !CHECKPOINT_ID.test(id)) return;
    try {
      await fs.promises.unlink(path.join(this.folder(thread), id + '.json'));
    } catch (err) {
      if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
        this.logger.error('[ThreadStateStore] Published checkpoint housekeeping failed');
      }
    }
  }

  async sweep(ttlSeconds: number): Promise<void> {
    if (this.startupSweepTask) return this.startupSweepTask;
    const pendingSweep = this.sweepTask;
    const task = (async() => {
      if (pendingSweep) await pendingSweep;
      await this.runStartupSweep(ttlSeconds);
    })();
    this.startupSweepTask = task;
    this.sweepTask = task;
    try { await task } finally {
      if (this.startupSweepTask === task) this.startupSweepTask = undefined;
      if (this.sweepTask === task) this.sweepTask = undefined;
    }
  }

  private async runStartupSweep(ttlSeconds: number): Promise<void> {
    const cutoff = this.now() - 2 * ttlSeconds * 1000;
    try {
      await this.sweepDirectory(this.directory(), cutoff, true);
    } catch (err) { this.logSweepFailure(err) }
  }

  private opportunisticSweep(ttlSeconds: number): void {
    const now = this.monotonicNow();
    if (this.sweepTask || now - this.lastRuntimeSweepAt < RUNTIME_CHECKPOINT_SWEEP_INTERVAL_MS) return;

    let task: Promise<void>;
    try {
      task = this.scheduleRuntimeSweep(() => this.runRuntimeSweep(ttlSeconds));
    } catch (err) {
      try { this.logSweepFailure(err) } catch { /* Housekeeping must not affect publication. */ }
      return;
    }
    this.lastRuntimeSweepAt = now;
    this.sweepTask = task;
    void task.then(
      () => this.finishRuntimeSweep(task),
      err => this.finishRuntimeSweep(task, err),
    ).catch(() => this.finishRuntimeSweep(task));
  }

  private finishRuntimeSweep(task: Promise<void>, err?: unknown): void {
    if (err !== undefined) {
      try { this.logSweepFailure(err) } catch { /* Housekeeping must not affect publication. */ }
    }
    if (this.sweepTask === task) this.sweepTask = undefined;
  }

  /**
   * A bounded, opportunistic pass revisits only a few thread folders/files per
   * published checkpoint. The 2x-TTL age gate keeps any Redis-live head (whose
   * mtime is refreshed after SETEX) out of the deletion window.
   */
  private async runRuntimeSweep(ttlSeconds: number): Promise<void> {
    const cutoff = this.now() - 2 * ttlSeconds * 1000;
    const root = this.directory();
    try {
      const folders = (await fs.promises.readdir(root, { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name))
        .map(entry => entry.name)
        .sort();
      if (folders.length === 0) {
        this.runtimeSweepFolder = '';
        this.runtimeSweepFiles.clear();
        return;
      }

      const currentFolders = new Set(folders);
      for (const folder of this.runtimeSweepFiles.keys()) {
        if (!currentFolders.has(folder)) this.runtimeSweepFiles.delete(folder);
      }

      const nextFolder = folders.findIndex(name => name > this.runtimeSweepFolder);
      let folderIndex = nextFolder < 0 ? 0 : nextFolder;
      let visitedFolders = 0;
      let visitedFiles = 0;

      while (visitedFolders < folders.length && visitedFolders < MAX_RUNTIME_CHECKPOINT_SWEEP_FOLDERS && visitedFiles < MAX_RUNTIME_CHECKPOINT_SWEEP_FILES) {
        const folderName = folders[folderIndex];
        const entries = (await fs.promises.readdir(path.join(root, folderName), { withFileTypes: true }))
          .filter(entry => entry.isFile() && this.isPayloadOrTemporaryFile(entry.name))
          .map(entry => entry.name)
          .sort();
        const lastFile = this.runtimeSweepFiles.get(folderName);
        const nextFile = lastFile ? entries.findIndex(name => name > lastFile) : 0;
        let fileIndex = nextFile < 0 ? entries.length : nextFile;

        for (; fileIndex < entries.length && visitedFiles < MAX_RUNTIME_CHECKPOINT_SWEEP_FILES; fileIndex++, visitedFiles++) {
          const name = entries[fileIndex];
          this.runtimeSweepFiles.set(folderName, name);
          const file = path.join(root, folderName, name);
          try {
            if ((await fs.promises.lstat(file)).mtimeMs < cutoff) await fs.promises.unlink(file);
          } catch (err) { this.logSweepFailure(err) }
        }

        if (fileIndex < entries.length) {
          this.runtimeSweepFolder = folderName;
          return;
        }
        this.runtimeSweepFiles.delete(folderName);
        folderIndex = (folderIndex + 1) % folders.length;
        visitedFolders++;
        this.runtimeSweepFolder = folderName;
      }

      if (visitedFolders >= folders.length) {
        this.runtimeSweepFolder = '';
        this.runtimeSweepFiles.clear();
      }
    } catch (err) { this.logSweepFailure(err) }
  }

  private isPayloadOrTemporaryFile(name: string): boolean {
    const id = name.endsWith('.json.tmp') ? name.slice(0, -9) : name.endsWith('.json') ? name.slice(0, -5) : '';
    return Boolean(id && CHECKPOINT_ID.test(id));
  }

  private async sweepDirectory(dir: string, cutoff: number, root: boolean): Promise<void> {
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      try {
        if (root && entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) {
          await this.sweepDirectory(file, cutoff, false);
        } else if (entry.isFile()) {
          const owned = root
            ? /^[a-f0-9]{64}\.json(?:\.[a-f0-9-]{36}\.tmp)?$/.test(entry.name)
            : this.isPayloadOrTemporaryFile(entry.name);
          if (owned && (await fs.promises.lstat(file)).mtimeMs < cutoff) await fs.promises.unlink(file);
        }
      } catch (err) { this.logSweepFailure(err) }
    }
  }

  private logSweepFailure(err: unknown): void {
    if (!['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '')) {
      this.logger.error('[ThreadStateStore] Could not sweep checkpoint storage');
    }
  }
}

export class LogRecoveryThreadStateRepository extends Service implements ThreadStateRepository {
  constructor(private readonly conversations: ConversationHistoryLookup, private readonly now: () => number = Date.now) { super(); }
  async save(_state: BaseThreadState): Promise<void> {}
  async delete(_threadId: string): Promise<void> {}
  async load(threadId: string): Promise<BaseThreadState | null> {
    const record = await this.conversations.getByThread(threadId);
    if (!record?.log_file || !fs.existsSync(record.log_file)) return null;
    const messages: BaseThreadState['messages'] = [];
    const lines = readline.createInterface({ input: fs.createReadStream(record.log_file, { encoding: 'utf-8' }), crlfDelay: Infinity });
    for await (const line of lines) {
      const event = this.parseEvent(line);
      if (event) messages.push({
        role: event.role, content: event.content,
        metadata: { timestamp: event.ts ? new Date(event.ts).getTime() : this.now() },
      });
    }
    if (messages.length === 0) return null;
    const summary = this.summaryMessage(record.last_summary ?? null);
    if (summary) messages.unshift(summary);
    return this.reconstructedState(threadId, record, messages);
  }
  private parseEvent(line: string): { role: BaseThreadState['messages'][number]['role']; content: string; ts?: string } | null {
    try {
      const event = JSON.parse(line.trim());
      return event.type === 'message' && event.role && event.content ? event : null;
    } catch { return null; }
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
      if (recovered) this.logger.log(`[ThreadStateStore] Restored thread ${ threadId } from disk JSONL, messages=${ recovered.messages.length }`);
      return recovered;
    } catch (error) {
      this.logger.error('[ThreadStateStore] Disk restoration failed for thread', threadId, error);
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
