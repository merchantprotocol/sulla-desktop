// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelMessage } from '../../shared/conversationChannelContract';

export type ConversationChannelMessageSegment =
  | { kind: 'text'; text: string }
  | { kind: 'emoji'; text: string }
  | { kind: 'mention'; userId: string; label: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'inline-code' | 'code-block'; text: string };

export type ConversationChannelMessageGroupPosition = 'single' | 'first' | 'middle' | 'last';

export interface ConversationChannelDayDivider {
  kind: 'day';
  key: string;
  dateKey: string;
  label: string;
}

export interface ConversationChannelMessageEntry {
  kind: 'message';
  key: string;
  message: ConversationChannelMessage;
  authorId: string;
  authorName: string;
  avatarInitials: string;
  timeLabel: string;
  dateKey: string;
  groupPosition: ConversationChannelMessageGroupPosition;
  segments: ConversationChannelMessageSegment[];
}

export type ConversationChannelTimelineEntry =
  | ConversationChannelDayDivider
  | ConversationChannelMessageEntry;

interface OrderedMessage {
  message: ConversationChannelMessage;
  originalIndex: number;
  timestamp: number | undefined;
  sequence: number | undefined;
}

/** Projects API messages into safe, ordered timeline entries for the Vue message list. */
export class ConversationChannelMessagePresentation {
  private readonly groupWindowMs: number;
  private readonly locale?: string;

  constructor(options: { locale?: string; groupWindowMs?: number } = {}) {
    this.locale = options.locale;
    this.groupWindowMs = Math.max(0, options.groupWindowMs ?? 5 * 60 * 1000);
  }

  timeline(
    messages: readonly ConversationChannelMessage[],
    names: ReadonlyMap<string, string> = new Map(),
    viewerUserId?: string,
  ): ConversationChannelTimelineEntry[] {
    const ordered = messages
      .map((message, originalIndex) => ({
        message,
        originalIndex,
        timestamp: this.timestamp(message),
        sequence: this.sequence(message),
      }))
      .sort((left, right) => this.compare(left, right));

    const entries: ConversationChannelTimelineEntry[] = [];
    let previousDateKey = '';
    for (let index = 0; index < ordered.length; index += 1) {
      const current = ordered[index];
      const date = current.timestamp === undefined ? undefined : new Date(current.timestamp);
      const dateKey = date ? this.dateKey(date) : '';
      if (date && dateKey && dateKey !== previousDateKey) {
        entries.push({
          kind: 'day',
          key: 'day:' + dateKey,
          dateKey,
          label: date.toLocaleDateString(this.locale, { month: 'short', day: 'numeric', year: 'numeric' }),
        });
      }
      if (dateKey) previousDateKey = dateKey;
      entries.push(this.messageEntry(
        current,
        ordered[index - 1]?.message,
        ordered[index + 1]?.message,
        dateKey,
        names,
        viewerUserId,
      ));
    }
    return entries;
  }

  messageBody(body: string, names: ReadonlyMap<string, string> = new Map()): ConversationChannelMessageSegment[] {
    const fence = String.fromCharCode(96).repeat(3);
    const tick = String.fromCharCode(96);
    const token = new RegExp(
      fence + '([A-Za-z0-9_-]*)\\r?\\n([\\s\\S]*?)' + fence
        + '|' + tick + '([^' + tick + '\\n]+)' + tick
        + '|<@([A-Za-z0-9._:-]+)>|https?:\\/\\/[^\\s<]+',
      'g',
    );
    const segments: ConversationChannelMessageSegment[] = [];
    let offset = 0;
    for (const match of body.matchAll(token)) {
      const index = match.index ?? offset;
      if (index > offset) this.pushText(segments, body.slice(offset, index));
      const whole = match[0];
      if (whole.startsWith(fence)) {
        segments.push({ kind: 'code-block', text: match[2] ?? '' });
      } else if (whole.startsWith(tick)) {
        segments.push({ kind: 'inline-code', text: match[3] ?? '' });
      } else if (whole.startsWith('<@')) {
        const userId = match[4] ?? '';
        segments.push({ kind: 'mention', userId, label: '@' + (names.get(userId) || 'Member') });
      } else {
        const trimmed = whole.replace(/[.,!?;:]+$/u, '');
        const href = this.safeHttpUrl(trimmed);
        if (href) segments.push({ kind: 'link', text: trimmed, href });
        else this.pushText(segments, trimmed);
        if (trimmed.length < whole.length) this.pushText(segments, whole.slice(trimmed.length));
      }
      offset = index + whole.length;
    }
    if (offset < body.length) this.pushText(segments, body.slice(offset));
    return segments;
  }

  private messageEntry(
    current: OrderedMessage,
    previous: ConversationChannelMessage | undefined,
    next: ConversationChannelMessage | undefined,
    dateKey: string,
    names: ReadonlyMap<string, string>,
    viewerUserId?: string,
  ): ConversationChannelMessageEntry {
    const message = current.message;
    const authorId = this.authorId(message);
    const authorName = names.get(authorId) || (authorId && authorId === viewerUserId ? 'You' : 'Member');
    const previousJoins = previous !== undefined && this.isSameGroup(previous, message, dateKey);
    const nextJoins = next !== undefined && this.isSameGroup(message, next, dateKey);
    const groupPosition = previousJoins ? (nextJoins ? 'middle' : 'last') : (nextJoins ? 'first' : 'single');
    const date = current.timestamp === undefined ? undefined : new Date(current.timestamp);
    const body = typeof message.body === 'string' ? message.body : '';
    return {
      kind: 'message',
      key: 'message:' + String(message.id ?? current.sequence ?? current.originalIndex),
      message,
      authorId,
      authorName,
      avatarInitials: this.initials(authorName),
      timeLabel: date ? date.toLocaleTimeString(this.locale, { hour: 'numeric', minute: '2-digit' }) : '',
      dateKey,
      groupPosition,
      segments: this.messageBody(body, names),
    };
  }

  private compare(left: OrderedMessage, right: OrderedMessage): number {
    if (left.sequence !== undefined && right.sequence !== undefined && left.sequence !== right.sequence) {
      return left.sequence - right.sequence;
    }
    if (left.timestamp !== undefined && right.timestamp !== undefined && left.timestamp !== right.timestamp) {
      return left.timestamp - right.timestamp;
    }
    return left.originalIndex - right.originalIndex;
  }

  private timestamp(message: ConversationChannelMessage): number | undefined {
    const row = this.record(message);
    const candidate = row.createdAt ?? row.sentAt;
    if (typeof candidate !== 'string' && typeof candidate !== 'number') return undefined;
    const value = new Date(candidate).getTime();
    return Number.isFinite(value) ? value : undefined;
  }

  private sequence(message: ConversationChannelMessage): number | undefined {
    const value = Number(this.record(message).seq);
    return Number.isSafeInteger(value) ? value : undefined;
  }

  private authorId(message: ConversationChannelMessage): string {
    const row = this.record(message);
    const value = row.authorUserId ?? row.authorId ?? row.userId ?? row.senderId;
    return typeof value === 'string' ? value : '';
  }

  private dateKey(date: Date): string {
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }

  private isSameGroup(left: ConversationChannelMessage, right: ConversationChannelMessage, dateKey: string): boolean {
    const authorId = this.authorId(left);
    if (!dateKey || !authorId || authorId !== this.authorId(right)) return false;
    const leftTime = this.timestamp(left);
    const rightTime = this.timestamp(right);
    if (leftTime === undefined || rightTime === undefined || rightTime < leftTime || rightTime - leftTime > this.groupWindowMs) return false;
    return this.dateKey(new Date(leftTime)) === dateKey && this.dateKey(new Date(rightTime)) === dateKey;
  }

  private initials(name: string): string {
    return name.trim().split(/\s+/u).filter(Boolean).slice(0, 2).map((part) => Array.from(part)[0] ?? '').join('').toLocaleUpperCase(this.locale);
  }

  private safeHttpUrl(value: string): string | undefined {
    try {
      const url = new URL(value);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
      return url.href;
    } catch {
      return undefined;
    }
  }

  private pushText(segments: ConversationChannelMessageSegment[], text: string): void {
    if (!text) return;
    const emoji = /(?:[#*0-9]\uFE0F?\u20E3|\p{Regional_Indicator}{2}|\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?(?:\u200D\p{Extended_Pictographic}(?:\uFE0F|\p{Emoji_Modifier})?)*)/gu;
    let offset = 0;
    for (const match of text.matchAll(emoji)) {
      const index = match.index ?? offset;
      this.pushPlainText(segments, text.slice(offset, index));
      segments.push({ kind: 'emoji', text: match[0] });
      offset = index + match[0].length;
    }
    this.pushPlainText(segments, text.slice(offset));
  }

  private pushPlainText(segments: ConversationChannelMessageSegment[], text: string): void {
    if (!text) return;
    const last = segments.at(-1);
    if (last?.kind === 'text') last.text += text;
    else segments.push({ kind: 'text', text });
  }

  private record(message: ConversationChannelMessage): Record<string, unknown> {
    return message as unknown as Record<string, unknown>;
  }
}
