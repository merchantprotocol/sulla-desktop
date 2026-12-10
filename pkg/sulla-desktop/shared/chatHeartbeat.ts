// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const DEFAULT_CHAT_HEARTBEAT_MESSAGE =
  'Heartbeat: give me a short update on what moved since your last update, then keep working on anything unfinished. If nothing is in flight, reply in one line.';

export type ChatHeartbeatSetBy = 'agent' | 'human' | 'manager';

export interface ChatHeartbeatConfig {
  intervalMinutes: number | null;
  message:         string;
  /** Original activation time; persisted in tab state and delegated-job records. */
  startedAt?:      number | null;
  /** Optional explicit expiry; omitted heartbeats remain enabled until switched off. */
  expiresAt?:      number | null;
  setBy?:          ChatHeartbeatSetBy;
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

  return { intervalMinutes, message, startedAt, expiresAt, setBy };
}
