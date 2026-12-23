// SPDX-License-Identifier: GPL-2.0-or-later

export interface ReadinessStatus {
  readinessWaitId: string;
  readinessState:  'waiting' | 'resumed' | 'cancelled';
}

export type MemoryWaitReason = 'memory_low' | 'memory_unreadable';

/** A transient check is updated in place, then removed on recovery or cancellation. */
interface ReadinessMessage { id: string; channelId: string; threadId?: string; role: string; kind?: string; content: string; createdAt?: number; readinessCleared?: boolean; memoryWaitNoticeId?: string }
const LEGACY_WAIT = /^Waiting for (?:required services|database|recovery storage|model configuration|Password Vault|vault unlock|paused agents)\. (?:Work|Sulla) will continue when it is ready\.$/;

/** Keyed, transient status used while a physical agent start waits for VM memory. */
export class MemoryWaitNoticeStatus {
  static readonly WAITING_TEXT = 'Waiting for memory';

  static key(channelId: string, threadId: string, noticeToken: string): string {
    return `memory-wait:${ channelId }:${ threadId }:${ noticeToken }`;
  }

  static waitingText(reason?: MemoryWaitReason): string {
    if (reason === 'memory_low') return `${ this.WAITING_TEXT }: memory low`;
    if (reason === 'memory_unreadable') return `${ this.WAITING_TEXT }: can't read free memory`;
    return this.WAITING_TEXT;
  }

  /** Memory-admission notices are live status only, never durable transcript content. */
  static isTransientMessage(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const message = value as { id?: unknown; kind?: unknown; memoryWait?: unknown; memoryWaitNoticeId?: unknown };
    return message.memoryWait === true ||
      (typeof message.memoryWaitNoticeId === 'string' && message.memoryWaitNoticeId.length > 0) ||
      (typeof message.id === 'string' && message.id.startsWith('memory-wait:'));
  }

  static filterTransient<T>(messages: readonly T[]): T[] {
    return messages.filter(message => !this.isTransientMessage(message));
  }

  /**
   * Consumes only this scoped, replaceable status. A clear is an explicit state
   * transition: it never depends on sending empty assistant text through chat.
   */
  static apply(messages: ReadinessMessage[], channelId: string, threadId: string, data: Record<string, unknown>, timestamp?: number): boolean {
    const id = data.memoryWaitNoticeId;
    const state = data.memoryWaitNoticeState;
    const prefix = `memory-wait:${ channelId }:${ threadId }:`;
    if (typeof id !== 'string' || !id.startsWith(prefix) || !/^[a-f0-9-]{36}$/.test(id.slice(prefix.length)) ||
      !['waiting', 'cleared'].includes(String(state))) return false;

    const scoped = (message: ReadinessMessage) => message.channelId === channelId && message.threadId === threadId && message.role === 'assistant';
    if (state === 'cleared') {
      let found = false;
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (message.id === id && scoped(message)) {
          message.content = '';
          message.readinessCleared = true;
          message.kind = 'notice';
          message.memoryWaitNoticeId = id;
          found = true;
        }
      }
      if (!found) messages.push({
        id, channelId, threadId, role: 'assistant', kind: 'notice', content: '', readinessCleared: true, memoryWaitNoticeId: id,
      });
      return true;
    }

    const reason = data.memoryWaitNoticeReason;
    if (reason !== undefined && reason !== 'memory_low' && reason !== 'memory_unreadable') return true;
    const waitingText = this.waitingText(reason as MemoryWaitReason | undefined);
    if (data.content !== waitingText) return true;
    const resolvedAt = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
      ? timestamp
      : typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) && data.createdAt > 0
        ? data.createdAt
        : typeof data.timestamp === 'number' && Number.isFinite(data.timestamp) && data.timestamp > 0
          ? data.timestamp
          : undefined;
    const existing = messages.find(message => message.id === id && scoped(message));
    if (existing) {
      existing.content = waitingText;
      existing.kind = 'notice';
      existing.memoryWaitNoticeId = id;
      delete existing.readinessCleared;
    } else {
      messages.push({
        id, channelId, threadId, role: 'assistant', kind: 'notice', content: waitingText, memoryWaitNoticeId: id,
        ...(resolvedAt !== undefined ? { createdAt: resolvedAt } : {}),
      });
    }
    return true;
  }
}

export class AgentReadinessStatus {
  static async wait(
    wait: (signal: AbortSignal | undefined, waiting: (reason: string) => void) => Promise<void>,
    signal: AbortSignal | undefined,
    publish: (content: string, status: ReadinessStatus) => Promise<unknown>,
  ): Promise<void> {
    const readinessWaitId = `readiness-${ globalThis.crypto.randomUUID() }`;
    let updates = Promise.resolve();
    let resumed = false;
    const send = (content: string, readinessState: ReadinessStatus['readinessState']) => {
      updates = updates.then(async() => { await publish(content, { readinessWaitId, readinessState }) })
        .catch(() => { console.warn('[AgentReadiness] Could not publish transient status') });
    };
    try {
      await wait(signal, reason => send(reason === 'Password Vault'
        ? 'Connecting to Password Vault. Sulla is retrying; this does not mean the vault is locked.'
        : reason === 'vault unlock'
          ? 'Password Vault is locked. Work will continue after it unlocks.'
          : `Waiting for ${ reason }. Sulla will retry automatically.`, 'waiting'));
      resumed = true;
    } finally {
      // Even an immediately successful check can clear a legacy waiting bubble.
      send('', resumed ? 'resumed' : 'cancelled');
      await updates;
    }
  }

  /** Consumes only our scoped status events, without changing chat run state. */
  static apply(messages: ReadinessMessage[], channelId: string, threadId: string, data: Record<string, unknown>, timestamp?: number): boolean {
    const id = data.readinessWaitId;
    const state = data.readinessState;
    if (typeof id !== 'string' || !/^readiness-[a-f0-9-]{36}$/.test(id) || !['waiting', 'resumed', 'cancelled'].includes(String(state))) return false;
    const scoped = (message: ReadinessMessage) => message.channelId === channelId && message.threadId === threadId && message.role === 'assistant';
    if (state !== 'waiting') {
      for (let index = messages.length - 1; index >= 0; index--) {
        const message = messages[index];
        if (scoped(message) && (message.id === id || (state === 'resumed' && message.kind === 'progress' && LEGACY_WAIT.test(message.content)))) { message.content = ''; message.readinessCleared = true }
      }
      return true;
    }
    if (typeof data.content !== 'string' || !data.content.trim()) return true;
    const resolvedAt = typeof timestamp === 'number' && Number.isFinite(timestamp) && timestamp > 0
      ? timestamp
      : typeof data.createdAt === 'number' && Number.isFinite(data.createdAt) && data.createdAt > 0
        ? data.createdAt
        : typeof data.timestamp === 'number' && Number.isFinite(data.timestamp) && data.timestamp > 0
          ? data.timestamp
          : undefined;
    const existing = messages.find(message => message.id === id && scoped(message));
    if (existing) existing.content = data.content;
    else messages.push({
      id, channelId, threadId, role: 'assistant', kind: 'progress', content: data.content,
      ...(resolvedAt !== undefined ? { createdAt: resolvedAt } : {}),
    });
    return true;
  }
}
