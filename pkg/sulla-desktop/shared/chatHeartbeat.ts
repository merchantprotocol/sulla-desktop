// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const DEFAULT_CHAT_HEARTBEAT_MESSAGE =
  'Heartbeat: give me a short update on what moved since your last update, then keep working on anything unfinished. If nothing is in flight, reply in one line.';

export type ChatHeartbeatSetBy = 'agent' | 'human' | 'manager';

/** Default and ceiling for a heartbeat contract's lifetime. */
export const CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES = 360;
export const CHAT_HEARTBEAT_MAX_MINUTES_CEILING = 1440;

/**
 * A heartbeat's self-given contract: what must be true for its job to be done, and how
 * long it may run at most. The heartbeat turns off when the contract is reported met,
 * the watched job resolves, the owner job ends or chat closes, or maxMinutes elapses.
 */
export interface ChatHeartbeatContract {
  /** Stop condition in plain words ("all 3 sub-PRs merged into the epic"). */
  done:        string;
  /** Agent-chosen lifetime; default CHAT_HEARTBEAT_DEFAULT_MAX_MINUTES, never above the ceiling. */
  maxMinutes:  number;
  /** Optional delegated job whose terminal state also ends the heartbeat. */
  watchJobId?: string | null;
  /** True for heartbeats restored from before contracts existed. */
  legacy?:     boolean;
}

export type ChatHeartbeatStopReason =
  | 'contract_met' | 'watched_job_resolved' | 'owner_job_ended' | 'chat_closed'
  | 'expired' | 'turned_off' | 'turned_off_live_agents';

/** One running heartbeat as listed in Live Agents. */
export interface ActiveChatHeartbeatView {
  threadId:        string;
  /** Display label of the agent or chat that owns it. */
  label:           string;
  agentId?:        string | null;
  ownerJobId?:     string | null;
  ownerTaskIndex?: number | null;
  setBy:           ChatHeartbeatSetBy;
  contract:        ChatHeartbeatContract;
  intervalMinutes: number;
  startedAt:       number;
  expiresAt:       number;
  nextAt:          number | null;
}

export interface ChatHeartbeatConfig {
  intervalMinutes: number | null;
  message:         string;
  /** Original activation time; persisted in tab state and delegated-job records. */
  startedAt?:      number | null;
  /** When it turns off on its own. Set by the contract window (6 h default, 24 h ceiling), never by a caller. */
  expiresAt?:      number | null;
  setBy?:          ChatHeartbeatSetBy;
  /** Required for every enabled heartbeat set from now on; legacy rows are migrated on restore. */
  contract?:       ChatHeartbeatContract | null;
  /** Why it last turned off, when it did. */
  stopReason?:     ChatHeartbeatStopReason | null;
  /** One-line evidence or reason given when it was turned off. */
  stopNote?:       string | null;
  /** When it last turned off. */
  stoppedAt?:      number | null;
}

export interface ChatHeartbeatStatus extends ChatHeartbeatConfig {
  threadId: string;
  enabled:  boolean;
  nextAt:   number | null;
  pending:  boolean;
  startedAt: number | null;
  expiresAt: number | null;
  // Reserved for a user-controlled pause; active execution does not pause the clock.
  paused?:  boolean;
  revision?: number;
  actor?: ChatHeartbeatSetBy | 'system' | null;
  changedAt?: number | null;
}

export interface ChatHeartbeatBeat {
  /** Set by ChatHeartbeatAuthority once at beat production; optional for legacy IPC payloads. */
  id?:             string;
  threadId:        string;
  createdAt:       number;
  intervalMinutes: number;
  message:         string;
  autoOff?:        boolean;
}

export function defaultChatHeartbeatConfig(): ChatHeartbeatConfig {
  return {
    intervalMinutes: null,
    message:          DEFAULT_CHAT_HEARTBEAT_MESSAGE,
    startedAt:        null,
    expiresAt:        null,
    setBy:             'human',
  };
}

export function normalizeChatHeartbeatConfig(input?: Partial<ChatHeartbeatConfig> | null): ChatHeartbeatConfig {
  const rawInterval = Number(input?.intervalMinutes);
  const intervalMinutes = Number.isFinite(rawInterval) && rawInterval > 0
    ? rawInterval
    : null;
  const message = typeof input?.message === 'string' && input.message.trim()
    ? input.message.trim()
    : DEFAULT_CHAT_HEARTBEAT_MESSAGE;

  const setBy = input?.setBy === 'agent' || input?.setBy === 'manager' ? input.setBy : 'human';
  const startedAt = typeof input?.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : null;
  const expiresAt = typeof input?.expiresAt === 'number' && Number.isFinite(input.expiresAt) ? input.expiresAt : null;
  const contract = normalizeChatHeartbeatContract(input?.contract);
  const stopReason = typeof input?.stopReason === 'string' && CHAT_HEARTBEAT_STOP_REASONS.includes(input.stopReason)
    ? input.stopReason : null;
  const stopNote = typeof input?.stopNote === 'string' && input.stopNote.trim() ? input.stopNote.trim() : null;
  const stoppedAt = typeof input?.stoppedAt === 'number' && Number.isFinite(input.stoppedAt) ? input.stoppedAt : null;

  return { intervalMinutes, message, startedAt, expiresAt, setBy, contract, stopReason, stopNote, stoppedAt };
}

export const CHAT_HEARTBEAT_STOP_REASONS: readonly ChatHeartbeatStopReason[] = [
  'contract_met', 'watched_job_resolved', 'owner_job_ended', 'chat_closed',
  'expired', 'turned_off', 'turned_off_live_agents',
];

/** Keeps a well-formed contract; anything else is dropped (null), never guessed. */
export function normalizeChatHeartbeatContract(input: unknown): ChatHeartbeatContract | null {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const raw = input as Partial<ChatHeartbeatContract>;
  const done = typeof raw.done === 'string' ? raw.done.trim() : '';
  const maxMinutes = Number(raw.maxMinutes);
  if (!done || !Number.isFinite(maxMinutes) || maxMinutes <= 0) return null;
  const watchJobId = typeof raw.watchJobId === 'string' && raw.watchJobId.trim() ? raw.watchJobId.trim() : null;
  return {
    done, maxMinutes,
    ...(watchJobId ? { watchJobId } : {}),
    ...(raw.legacy === true ? { legacy: true } : {}),
  };
}
