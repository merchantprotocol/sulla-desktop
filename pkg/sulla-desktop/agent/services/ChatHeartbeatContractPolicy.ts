// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES, CHAT_HEARTBEAT_MAX_MINUTES_CEILING,
  type ChatHeartbeatContract, type ChatHeartbeatSetBy,
} from '@pkg/shared/chatHeartbeat';

/** A contract as an agent or caller wrote it, before defaults are applied. */
export interface ChatHeartbeatContractDraft {
  done?:       unknown;
  maxMinutes?: unknown;
  watchJobId?: unknown;
  legacy?:     unknown;
}

export interface ChatHeartbeatContractWindow {
  contract:  ChatHeartbeatContract;
  startedAt: number;
  expiresAt: number;
}

/** What the policy needs to know about the heartbeat already on this thread. */
export interface ChatHeartbeatPreviousWindow {
  enabled:   boolean;
  startedAt: number | null;
  contract?: ChatHeartbeatContract | null;
}

/** Restorable state a legacy migration may rewrite. */
export interface ChatHeartbeatMigratable {
  enabled:   boolean;
  setBy?:    ChatHeartbeatSetBy;
  startedAt: number | null;
  expiresAt: number | null;
  contract?: ChatHeartbeatContract | null;
}

/** A rejected enable; the message is shown to the caller verbatim. */
export class ChatHeartbeatContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ChatHeartbeatContractError';
  }
}

/**
 * The single place that decides a heartbeat's contract and lifetime window. Every enable path
 * (agent tool, composer IPC, remote web, mobile) goes through ChatHeartbeatAuthority.configure,
 * which calls this policy, so no caller can create a heartbeat that never ends.
 */
export class ChatHeartbeatContractPolicy {
  static readonly HUMAN_DONE = 'Set by you in this chat';
  static readonly LEGACY_DONE = 'No contract was set (heartbeat from before contracts). Turn this off or set a contract.';
  static readonly ENABLE_EXAMPLE = '{"intervalMinutes":5,"message":"...","contract":{"done":"<what must be true for this heartbeat\'s job to be done>","maxMinutes":120,"watchJobId":"<optional job id>"}}';
  private static readonly MINUTE_MS = 60_000;

  readonly defaultMaxMinutes = CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES;
  readonly ceilingMinutes = CHAT_HEARTBEAT_MAX_MINUTES_CEILING;

  /** Validates an agent-supplied draft and fills its defaults. Throws ChatHeartbeatContractError. */
  contractFrom(draft: ChatHeartbeatContractDraft | null | undefined): ChatHeartbeatContract {
    if (!draft || typeof draft !== 'object' || Array.isArray(draft)) {
      throw new ChatHeartbeatContractError(`A heartbeat needs a contract: say what must be true for its job to be done. Use exactly: sulla chat/set_heartbeat '${ ChatHeartbeatContractPolicy.ENABLE_EXAMPLE }' (maxMinutes is optional, default ${ this.defaultMaxMinutes }; watchJobId is optional).`);
    }
    const done = typeof draft.done === 'string' ? draft.done.trim() : '';
    if (!done) {
      throw new ChatHeartbeatContractError(`contract.done must be a non-empty string saying what must be true for this heartbeat's job to be done. Use exactly: sulla chat/set_heartbeat '${ ChatHeartbeatContractPolicy.ENABLE_EXAMPLE }'`);
    }
    const maxMinutes = draft.maxMinutes === undefined || draft.maxMinutes === null ? this.defaultMaxMinutes : draft.maxMinutes;
    if (typeof maxMinutes !== 'number' || !Number.isFinite(maxMinutes) || maxMinutes <= 0) {
      throw new ChatHeartbeatContractError(`contract.maxMinutes must be a positive number of minutes (default ${ this.defaultMaxMinutes }, at most ${ this.ceilingMinutes } = 24 h).`);
    }
    if (maxMinutes > this.ceilingMinutes) {
      throw new ChatHeartbeatContractError(`contract.maxMinutes ${ maxMinutes } is over the 24 h ceiling (${ this.ceilingMinutes } minutes). Pick ${ this.ceilingMinutes } or less; a heartbeat may never run longer than 24 h.`);
    }
    let watchJobId: string | null = null;
    if (draft.watchJobId !== undefined && draft.watchJobId !== null) {
      if (typeof draft.watchJobId !== 'string' || !draft.watchJobId.trim()) {
        throw new ChatHeartbeatContractError('contract.watchJobId must be a job id string such as "agent-job-…", or left out.');
      }
      watchJobId = draft.watchJobId.trim();
    }
    return { done, maxMinutes, ...(watchJobId ? { watchJobId } : {}) };
  }

  /**
   * Opens or renews an agent/manager window. A renewal keeps the original startedAt, resets the
   * window to now + maxMinutes, and is refused if that would carry the heartbeat past 24 h total.
   */
  agentWindow(contract: ChatHeartbeatContract, previous: ChatHeartbeatPreviousWindow | undefined, now: number): ChatHeartbeatContractWindow {
    const startedAt = previous?.enabled && previous.startedAt !== null ? previous.startedAt : now;
    const lifetimeEnd = startedAt + this.ceilingMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    const expiresAt = now + contract.maxMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    if (expiresAt > lifetimeEnd) {
      const leftMinutes = Math.max(0, Math.floor((lifetimeEnd - now) / ChatHeartbeatContractPolicy.MINUTE_MS));
      throw new ChatHeartbeatContractError(`This heartbeat has been on since ${ new Date(startedAt).toISOString() } and may run 24 h in total; ${ this.formatDuration(leftMinutes) } (${ leftMinutes } minutes) is left. Use "maxMinutes": ${ Math.max(1, leftMinutes) } or less, or report the contract met / turn it off.`);
    }
    return { contract, startedAt, expiresAt };
  }

  /**
   * Human-set heartbeats never ask the human for a contract. A renewal of a running heartbeat
   * keeps its start and is clamped to the 24 h lifetime; only a heartbeat that was off starts fresh.
   */
  humanWindow(previous: ChatHeartbeatPreviousWindow | undefined, now: number): ChatHeartbeatContractWindow {
    const chosen = (previous?.enabled && previous.contract ? previous.contract : null)
      ?? { done: ChatHeartbeatContractPolicy.HUMAN_DONE, maxMinutes: this.defaultMaxMinutes };
    const maxMinutes = Math.min(Math.max(chosen.maxMinutes, 1), this.ceilingMinutes);
    const wanted = now + maxMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    const kept = previous?.enabled && previous.startedAt !== null ? previous.startedAt : null;
    const lifetimeEnd = kept === null ? null : kept + this.ceilingMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    // A renewal of a running heartbeat keeps its start and never runs past 24 h in total.
    if (kept !== null && lifetimeEnd !== null && lifetimeEnd > now) {
      return { contract: { ...chosen, maxMinutes }, startedAt: kept, expiresAt: Math.min(wanted, lifetimeEnd) };
    }
    return { contract: { ...chosen, maxMinutes }, startedAt: now, expiresAt: wanted };
  }

  /**
   * Gives an enabled pre-contract heartbeat a legacy contract and a bounded expiry. Returns null
   * when nothing needs to change, so re-restoring never pushes an expiry out.
   */
  migrate(record: ChatHeartbeatMigratable, now: number): Pick<ChatHeartbeatContractWindow, 'contract' | 'expiresAt'> | null {
    if (!record.enabled) return null;
    const sixHours = now + this.defaultMaxMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    const dayCap = now + this.ceilingMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
    if (record.contract) {
      // Contracted rows only need repair if their expiry is missing or impossible.
      if (record.expiresAt !== null && record.expiresAt <= dayCap) return null;
      const fromContract = (record.startedAt ?? now) + record.contract.maxMinutes * ChatHeartbeatContractPolicy.MINUTE_MS;
      return { contract: record.contract, expiresAt: Math.min(Math.max(fromContract, now), sixHours) };
    }
    const done = record.setBy === 'human' ? ChatHeartbeatContractPolicy.HUMAN_DONE : ChatHeartbeatContractPolicy.LEGACY_DONE;
    const expiresAt = record.expiresAt !== null && record.expiresAt < sixHours ? record.expiresAt : sixHours;
    return { contract: { done, maxMinutes: this.defaultMaxMinutes, legacy: true }, expiresAt };
  }

  formatDuration(totalMinutes: number): string {
    const minutes = Math.max(0, Math.floor(totalMinutes));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (!hours) return `${ rest }m`;
    return rest ? `${ hours }h ${ rest }m` : `${ hours }h`;
  }
}
