// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { type ChatHeartbeatContract, type ChatHeartbeatSetBy } from '@pkg/shared/chatHeartbeat';

import { ChatHeartbeatContractPolicy } from './ChatHeartbeatContractPolicy';

export interface HeartbeatNoticeInput {
  intervalMinutes: number;
  startedAt: number;
  expiresAt: number | null;
  setBy?: ChatHeartbeatSetBy;
  pendingWait?: boolean;
  autoOff?: boolean;
  contract?: ChatHeartbeatContract | null;
  /** Clock used for "time left"; defaults to Date.now(). */
  now?: number;
}

export interface HeartbeatMessageInput extends HeartbeatNoticeInput {
  message: string;
}

/** Builds the agent-facing heartbeat explanation in the user's local timezone. */
export class HeartbeatNoticeBuilder {
  static readonly CONTRACT_MET_COMMAND = `sulla chat/set_heartbeat '{"contractMet":"<evidence>"}'`;
  static readonly TURN_OFF_COMMAND = `sulla chat/set_heartbeat '{"intervalMinutes":0,"reason":"<why>"}'`;
  private readonly dateTime: Intl.DateTimeFormat;
  private readonly clockTime: Intl.DateTimeFormat;

  constructor(timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
    this.dateTime = new Intl.DateTimeFormat('en-US', {
      year: 'numeric', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
      timeZone, timeZoneName: 'short',
    });
    this.clockTime = new Intl.DateTimeFormat('en-US', {
      month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZone, timeZoneName: 'short',
    });
  }

  buildMessage(input: HeartbeatMessageInput): string {
    return `${ input.message }\n\n${ this.buildNotice(input) }`;
  }

  /** At most four lines: who/when, contract + time left, what to do, how to end it. */
  buildNotice(input: HeartbeatNoticeInput): string {
    if (input.autoOff) return this.buildExpiredNotice(input);
    const interval = `${ input.intervalMinutes } ${ input.intervalMinutes === 1 ? 'minute' : 'minutes' }`;
    const setBy = input.setBy ?? 'human';
    const lines = [
      `--- HEARTBEAT NOTICE --- Sent automatically every ${ interval } (set ${ this.formatLocalTime(input.startedAt) } by ${ this.setterLabel(setBy) }), not typed by your manager.`,
      `Contract: ${ this.contractText(input.contract, setBy) } · ${ this.timeLeft(input) }.`,
      `Post a short visible check-in, then move the work forward. Never use <overheard> or a silent turn on a heartbeat wake.${ input.pendingWait ? ' Your agents/wait timer is still pending and will still wake you.' : '' }`,
      setBy === 'human'
        ? `The human set this; leave it on unless they ask. Off: ${ HeartbeatNoticeBuilder.TURN_OFF_COMMAND }`
        : `Met? ${ HeartbeatNoticeBuilder.CONTRACT_MET_COMMAND } · Off: ${ HeartbeatNoticeBuilder.TURN_OFF_COMMAND }`,
    ];
    return lines.join('\n');
  }

  /** The single final notice delivered when a heartbeat reaches its expiry. */
  buildExpiredNotice(input: HeartbeatNoticeInput): string {
    const setBy = input.setBy ?? 'human';
    const at = input.expiresAt === null ? '' : ` at ${ this.formatLocalTime(input.expiresAt) }`;
    const lines = [
      `--- HEARTBEAT EXPIRED --- System: your heartbeat reached its time limit${ at } and is now off.`,
      `Its contract was not confirmed met: ${ this.contractText(input.contract, setBy) }`,
      'Post a short visible check-in saying where the work stands. Never use <overheard> or a silent turn on this notice.',
    ];
    if (setBy === 'human') lines.push('The human set this heartbeat. Leave it off unless they ask you to turn it back on.');
    else lines.push(`If the work is still open, set a new one with a contract: sulla chat/set_heartbeat '{"intervalMinutes":${ input.intervalMinutes },"message":"...","contract":{"done":"..."}}'.`);
    return lines.join('\n');
  }

  private contractText(contract: ChatHeartbeatContract | null | undefined, setBy: ChatHeartbeatSetBy): string {
    if (contract?.done === ChatHeartbeatContractPolicy.HUMAN_DONE && setBy === 'human') return '"Set by the human in this chat"';
    if (contract?.done) {
      const watch = contract.watchJobId ? ` (also ends when job ${ contract.watchJobId } finishes)` : '';
      return `"${ contract.done }"${ watch }`;
    }
    return setBy === 'human' ? '"Set by the human in this chat"' : '"No contract was set"';
  }

  private timeLeft(input: HeartbeatNoticeInput): string {
    if (input.expiresAt === null) return 'no auto-off time';
    const minutes = Math.max(0, Math.round((input.expiresAt - (input.now ?? Date.now())) / 60_000));
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    const left = hours ? (rest ? `${ hours }h ${ rest }m` : `${ hours }h`) : `${ rest }m`;
    return `${ left } left, auto-off at ${ this.clockTime.format(new Date(input.expiresAt)) }`;
  }

  private formatLocalTime(timestamp: number): string {
    return this.dateTime.format(new Date(timestamp));
  }

  private setterLabel(setBy: ChatHeartbeatSetBy): string {
    if (setBy === 'agent') return 'you';
    if (setBy === 'manager') return 'your manager';
    return 'the human';
  }
}
