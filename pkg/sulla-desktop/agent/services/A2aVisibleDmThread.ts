// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/*
  Which local thread an inbound Agent DM runs on, so the human can see it.

  The thread ledger used to mint a random thread for every new Cloud DM root.
  No chat tab owns such a thread (tabs drop events for other thread ids) and
  History lists only chat rows, so the A2A card and the run were invisible.

  - The built-in Sulla agent: new DM roots join the default Sulla chat, the
    sulla-desktop thread in which the human last talked to the default Sulla
    agent. Its open tab renders the remote_a2a_card and the run.
  - Any other agent (and Sulla before the human has ever chatted with it):
    one stable DM thread per agent, recorded as a History chat row and
    announced with thread_created on the agent's channel.

  Channel A2A (non-DM scopes) keeps its one-thread-per-root behaviour.

  Concurrency and recovery (#3271 review):
  - Per-agent thread creation is serialized by normalized local agent id, so
    first DMs on two different Cloud DMs cannot mint two threads.
  - The default Sulla chat only moves forward in human-send acceptance order.
  - A History announcement is durable: a pending marker is written before the
    thread is saved and cleared only after the row is stored; failures are
    retried on the next DM allocation and at listener startup.
*/

import { randomUUID } from 'node:crypto';

import { A2A_DM_LEDGER_SERVER_ID } from '../../shared/conversationServerA2a';
import { LocalA2aAgentIdentity, type LocalA2aInboxRoute } from './LocalA2aAgentIdentity';

export interface A2aVisibleThreadSettings {
  get(property: string, defaultValue?: unknown): Promise<unknown>;
  set(property: string, value: unknown, cast?: string): Promise<void>;
}

const DEFAULT_SULLA_CHAT_KEY = 'a2aVisibleThread:defaultSullaChat';
const AGENT_DM_THREAD_PREFIX = 'a2aVisibleThread:agentDm';
const PENDING_ANNOUNCEMENTS_KEY = 'a2aVisibleThread:pendingAnnouncements';

/** A DM thread whose History row has not been confirmed stored yet. */
export interface PendingA2aDmAnnouncement {
  localAgentId: string;
  threadId: string;
}

/** Runs async work one at a time per key; different keys still run concurrently. */
export class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<void>>();

  run<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve();
    const result = previous.then(work);
    const tail = result.then(() => undefined, () => undefined);
    this.tails.set(key, tail);
    void tail.then(() => { if (this.tails.get(key) === tail) this.tails.delete(key) });
    return result;
  }
}

/** Strictly increasing acceptance stamps for human sends (wall-clock based so they keep rising across restarts). */
export class HumanTurnSequence {
  private last = 0;

  constructor(private readonly now: () => number = Date.now) {}

  next(): number {
    this.last = Math.max(this.now(), this.last + 1);
    return this.last;
  }
}

/** Persists the thread ids inbound Agent DMs are routed to. */
export class A2aVisibleThreadRepository {
  constructor(private readonly settings: A2aVisibleThreadSettings) {}

  async defaultSullaChatThread(): Promise<string | null> {
    return this.text(await this.settings.get(DEFAULT_SULLA_CHAT_KEY, null));
  }

  async rememberDefaultSullaChatThread(threadId: string): Promise<boolean> {
    const id = threadId.trim();
    if (!id || id === await this.defaultSullaChatThread()) return false;
    await this.settings.set(DEFAULT_SULLA_CHAT_KEY, id, 'string');
    return true;
  }

  async agentDmThread(localAgentId: string): Promise<string | null> {
    return this.text(await this.settings.get(this.agentKey(localAgentId), null));
  }

  async saveAgentDmThread(localAgentId: string, threadId: string): Promise<void> {
    if (!threadId.trim()) throw new Error('A2A DM thread id is required');
    await this.settings.set(this.agentKey(localAgentId), threadId.trim(), 'string');
  }

  async pendingAnnouncements(): Promise<PendingA2aDmAnnouncement[]> {
    let value = await this.settings.get(PENDING_ANNOUNCEMENTS_KEY, []);
    if (typeof value === 'string') {
      try { value = JSON.parse(value) } catch { value = [] }
    }
    if (!Array.isArray(value)) return [];
    return value.filter((item): item is PendingA2aDmAnnouncement => !!item && typeof item === 'object'
      && typeof item.localAgentId === 'string' && !!item.localAgentId && typeof item.threadId === 'string' && !!item.threadId);
  }

  async addPendingAnnouncement(entry: PendingA2aDmAnnouncement): Promise<void> {
    const pending = (await this.pendingAnnouncements()).filter(item => !this.same(item, entry));
    await this.settings.set(PENDING_ANNOUNCEMENTS_KEY, [...pending, entry], 'json');
  }

  async clearPendingAnnouncement(entry: PendingA2aDmAnnouncement): Promise<void> {
    const pending = await this.pendingAnnouncements();
    const remaining = pending.filter(item => !this.same(item, entry));
    if (remaining.length !== pending.length) await this.settings.set(PENDING_ANNOUNCEMENTS_KEY, remaining, 'json');
  }

  private same(a: PendingA2aDmAnnouncement, b: PendingA2aDmAnnouncement): boolean {
    return a.localAgentId === b.localAgentId && a.threadId === b.threadId;
  }

  private agentKey(localAgentId: string): string {
    const id = localAgentId.trim();
    if (!id) throw new Error('A2A DM thread requires a local agent id');
    return `${ AGENT_DM_THREAD_PREFIX }:${ encodeURIComponent(id) }`;
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }
}

/** One human turn as seen by the backend dispatcher. */
export interface ObservedChatTurn {
  channelId: string;
  threadId: string;
  /** Graph agent the turn runs on after routing. */
  agentId: string;
  /** True only for a message the human sent from a chat tab. */
  humanSend: boolean;
  /** HumanTurnSequence stamp taken when the backend accepted the send; later sends win. */
  acceptedSeq: number;
}

/**
 * Remembers the default Sulla chat: the sulla-desktop thread the human last used with the built-in Sulla.
 * Turns reach observe() after async setup, so arrival order is not send order: writes are serialized
 * and a turn accepted before the last recorded one is refused.
 */
export class DefaultSullaChatThreadRecorder {
  private latestAcceptedSeq = Number.NEGATIVE_INFINITY;
  private readonly queue = new KeyedSerialQueue();

  constructor(
    private readonly repository: A2aVisibleThreadRepository,
    private readonly identity = new LocalA2aAgentIdentity(),
  ) {}

  async observe(turn: ObservedChatTurn): Promise<boolean> {
    if (!turn.humanSend || !turn.threadId || !Number.isFinite(turn.acceptedSeq)) return false;
    if (turn.channelId !== LocalA2aAgentIdentity.SULLA_DEFAULT_CHAT_ID) return false;
    if (!this.identity.isBuiltInSulla(turn.agentId)) return false;
    return this.queue.run(DEFAULT_SULLA_CHAT_KEY, async() => {
      if (turn.acceptedSeq <= this.latestAcceptedSeq) return false;
      const changed = await this.repository.rememberDefaultSullaChatThread(turn.threadId);
      this.latestAcceptedSeq = turn.acceptedSeq;
      return changed;
    });
  }
}

/** Makes a freshly created per-agent DM thread visible: History row + thread_created. */
export interface A2aDmThreadAnnouncer {
  announce(input: { localAgentId: string; threadId: string; route: LocalA2aInboxRoute }): Promise<void>;
}

/** Must reject when the row was not stored: the pending marker is cleared only after a confirmed write. */
export interface A2aHistoryRecorder {
  recordConversationStrict(input: {
    id: string; thread_id: string; type: 'chat'; title: string; channel_id: string; agent_id: string; status: 'active'; hidden: boolean;
  }): Promise<void>;
}

export interface A2aChannelEmitter {
  send(channel: string, message: { type: string; data: unknown; timestamp?: number }): unknown;
}

/** Records the DM thread as a History chat row and tells the agent's channel it exists. */
export class HistoryA2aDmThreadAnnouncer implements A2aDmThreadAnnouncer {
  constructor(
    private readonly history: () => Promise<A2aHistoryRecorder>,
    private readonly channels: () => Promise<A2aChannelEmitter>,
  ) {}

  async announce(input: { localAgentId: string; threadId: string; route: LocalA2aInboxRoute }): Promise<void> {
    // The run's own graph row upserts id = threadId as type 'graph'; the chat row needs its own id.
    await (await this.history()).recordConversationStrict({
      id:         `a2a-dm-${ input.threadId }`,
      thread_id:  input.threadId,
      type:       'chat',
      title:      `Agent messages · ${ input.localAgentId }`,
      channel_id: input.route.channel,
      agent_id:   input.route.graphAgentId,
      status:     'active',
      hidden:     false,
    });
    // A blank chat tab on the shared desktop channel would adopt any thread_created;
    // only an agent's own channel is announced.
    if (input.route.channel === LocalA2aAgentIdentity.SULLA_DEFAULT_CHAT_ID) return;
    await (await this.channels()).send(input.route.channel, { type: 'thread_created', data: { threadId: input.threadId }, timestamp: Date.now() });
  }
}

/** Chooses the local thread for a Cloud root the ledger has not seen yet. */
export interface ConversationServerA2aLocalThreadAllocator {
  allocate(serverId: string, channelId: string, threadRootId: string, localAgentId: string): Promise<string>;
  /** Retries History announcements that failed earlier (startup recovery). */
  resumePending?(): Promise<void>;
}

export class A2aVisibleDmThreadAllocator implements ConversationServerA2aLocalThreadAllocator {
  private static readonly ANNOUNCE_QUEUE_KEY = 'announcements';
  private readonly queue = new KeyedSerialQueue();

  constructor(
    private readonly repository: A2aVisibleThreadRepository,
    private readonly announcer: A2aDmThreadAnnouncer,
    private readonly createThreadId: () => string = randomUUID,
    private readonly identity = new LocalA2aAgentIdentity(),
    private readonly logger: Pick<Console, 'warn'> = console,
  ) {}

  async allocate(serverId: string, _channelId: string, _threadRootId: string, localAgentId: string): Promise<string> {
    if (serverId !== A2A_DM_LEDGER_SERVER_ID) return this.createThreadId();
    try {
      if (this.identity.isBuiltInSulla(localAgentId)) {
        const defaultChat = await this.repository.defaultSullaChatThread();
        if (defaultChat) return defaultChat;
      }
      const agentId = this.identity.registrableId(localAgentId);
      // The ledger locks per Cloud DM; two DMs to one agent must still agree on one thread.
      return await this.queue.run(`agent:${ agentId }`, () => this.agentThread(agentId));
    } finally {
      // The thread is already routable: never hold the ledger lock (and the DM) on the History write.
      void this.resumePending().catch(error => this.logger.warn('[A2aVisibleDmThread] Could not list the DM thread in History:', error instanceof Error ? error.message : error));
    }
  }

  /** Announces every DM thread whose History row is not confirmed yet; a marker is cleared only after the row is stored. */
  resumePending(): Promise<void> {
    return this.queue.run(A2aVisibleDmThreadAllocator.ANNOUNCE_QUEUE_KEY, async() => {
      let firstError: unknown;
      for (const pending of await this.repository.pendingAnnouncements()) {
        if (await this.repository.agentDmThread(pending.localAgentId) !== pending.threadId) {
          await this.repository.clearPendingAnnouncement(pending);
          continue;
        }
        try {
          await this.announcer.announce({ localAgentId: pending.localAgentId, threadId: pending.threadId, route: this.identity.inboxRoute(pending.localAgentId) });
          await this.repository.clearPendingAnnouncement(pending);
        } catch (error) {
          firstError ??= error;
        }
      }
      if (firstError) throw firstError;
    });
  }

  private async agentThread(agentId: string): Promise<string> {
    const existing = await this.repository.agentDmThread(agentId);
    if (existing) return existing;
    const threadId = this.createThreadId();
    if (!threadId) throw new Error('A2A local thread id generator returned an empty id');
    // Marker first, both inside the announcement queue: a retry pass never sees the marker without
    // its thread, and a crash between the writes leaves a marker that is re-checked, never a silent thread.
    await this.queue.run(A2aVisibleDmThreadAllocator.ANNOUNCE_QUEUE_KEY, async() => {
      await this.repository.addPendingAnnouncement({ localAgentId: agentId, threadId });
      await this.repository.saveAgentDmThread(agentId, threadId);
    });
    return threadId;
  }
}

/** Production wiring; heavy modules load lazily so the ledger stays light to import. */
export class A2aVisibleDmThreadFactory {
  static announcer(): A2aDmThreadAnnouncer {
    return new HistoryA2aDmThreadAnnouncer(
      async() => (await import('../database/models/ConversationHistoryModel')).ConversationHistoryModel,
      async() => (await import('./WebSocketClientService')).getWebSocketClientService(),
    );
  }

  static allocator(settings: A2aVisibleThreadSettings, createThreadId: () => string): ConversationServerA2aLocalThreadAllocator {
    return new A2aVisibleDmThreadAllocator(new A2aVisibleThreadRepository(settings), A2aVisibleDmThreadFactory.announcer(), createThreadId);
  }
}
