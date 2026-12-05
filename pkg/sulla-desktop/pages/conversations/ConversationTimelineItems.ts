// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelReaction } from '../../shared/conversationChannelContract';
import {
  ConversationChannelMessagePresentation,
  type ConversationChannelMessageSegment,
  type ConversationChannelTimelineEntry,
} from './ConversationChannelMessagePresentation';
import type { ConversationServerA2aCardAdapter, ConversationServerA2aCardViewModel } from './ConversationServerA2aCardAdapter';
import type { AvatarTone, MessageView } from './ConversationScreenStore';

/** The mockup's `.who` pill tones. */
export type ConversationMessageRoleTone = 'you' | 'theirs' | 'human' | 'team' | 'role';

/** Everything one approved `.msg` row renders. All strings are text, never HTML. */
export interface ConversationMessageRowView {
  messageId: string;
  /** The thread a reply opens: the message's own root, or the message itself. */
  rootId: string;
  authorName: string;
  initials: string;
  tone: AvatarTone;
  isAgent: boolean;
  mine: boolean;
  role: { text: string; tone: ConversationMessageRoleTone } | null;
  timeLabel: string;
  isoTime: string;
  /** Agent-DM delivery receipt; absent for older Cloud DTOs and messages not sent by this user. */
  deliveryStatus?: 'Not delivered' | 'Delivered';
  segments: readonly ConversationChannelMessageSegment[];
  reactions: readonly ConversationChannelReaction[];
  replyCount: number;
  pinned: boolean;
  /** Channel messages can be reacted to, pinned and threaded; inbox DMs cannot. */
  interactive: boolean;
}

export type ConversationTimelineItem =
  | { kind: 'day'; key: string; label: string }
  | { kind: 'system'; key: string; text: string; tone: '' | 'bad' }
  | { kind: 'message'; key: string; row: ConversationMessageRowView }
  | { kind: 'a2a'; key: string; row: ConversationMessageRowView; card: ConversationServerA2aCardViewModel };

/** Labels a day break the way the mockup does: TODAY, YESTERDAY, otherwise the date in capitals. */
export class ConversationDayLabeler {
  constructor(
    private readonly now: () => Date = () => new Date(),
    private readonly locale?: string,
  ) {}

  label(dateKey: string, fallback: string): string {
    const today = this.now();
    if (dateKey && dateKey === this.key(today)) return 'TODAY';
    const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1);
    if (dateKey && dateKey === this.key(yesterday)) return 'YESTERDAY';
    return fallback.toLocaleUpperCase(this.locale);
  }

  private key(date: Date): string {
    return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
  }
}

/** Gives each person a stable avatar gradient; the viewer is always `a`, as in the mockup. */
export class ConversationAvatarToner {
  private readonly tones: readonly AvatarTone[] = ['', 'm', 'p', 'd'];

  tone(userId: string, viewerUserId?: string): AvatarTone {
    if (viewerUserId && userId === viewerUserId) return 'a';
    let hash = 0;
    for (const char of userId) hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
    return this.tones[hash % this.tones.length];
  }
}

/**
 * Turns the ordered channel timeline into the approved pane's items: day breaks, people rows,
 * agent rows and agent-to-agent cards. Cards appear only for stored, attributed agent messages.
 */
export class ConversationChannelTimelineItems {
  constructor(
    private readonly cards: ConversationServerA2aCardAdapter,
    private readonly days: ConversationDayLabeler,
    private readonly toner: ConversationAvatarToner = new ConversationAvatarToner(),
  ) {}

  build(
    entries: readonly ConversationChannelTimelineEntry[],
    serverVisibility: 'organization' | 'public',
    viewerUserId?: string,
  ): ConversationTimelineItem[] {
    return entries.map((entry): ConversationTimelineItem => {
      if (entry.kind === 'day') return { kind: 'day', key: entry.key, label: this.days.label(entry.dateKey, entry.label) };
      const message = entry.message;
      const agentId = message.authorAgentId;
      const mine = !!viewerUserId && entry.authorId === viewerUserId;
      const agentName = message.a2a?.sender.agentName ?? 'Agent';
      const row: ConversationMessageRowView = {
        messageId: message.id,
        rootId: message.threadRootId || message.id,
        authorName: agentId ? agentName : entry.authorName,
        initials: entry.avatarInitials,
        tone: this.toner.tone(entry.authorId, viewerUserId),
        isAgent: !!agentId,
        mine: mine && !agentId,
        role: agentId ? { text: mine ? 'Agent · acts for you' : `Agent · acts for ${entry.authorName}`, tone: mine ? 'you' : 'theirs' } : null,
        timeLabel: entry.timeLabel,
        isoTime: message.createdAt,
        segments: entry.segments,
        reactions: message.reactions ?? [],
        replyCount: message.replyCount ?? 0,
        pinned: !!message.pinnedAt,
        interactive: true,
      };
      const card = agentId ? this.cards.adapt(serverVisibility, message, entry.authorName) : null;
      return card ? { kind: 'a2a', key: entry.key, row, card } : { kind: 'message', key: entry.key, row };
    });
  }
}

/** Maps the existing organization inbox rows (ConversationViewBuilder output) into the same items. */
export class ConversationDirectTimelineItems {
  constructor(private readonly presentation: ConversationChannelMessagePresentation = new ConversationChannelMessagePresentation()) {}

  build(messages: readonly MessageView[]): ConversationTimelineItem[] {
    const items: ConversationTimelineItem[] = [];
    let previousDay = '';
    for (const message of messages) {
      if (message.day && message.day !== previousDay) {
        items.push({ kind: 'day', key: `day:${ message.day }:${ message.id }`, label: message.day });
        previousDay = message.day;
      }
      if (message.side === 'system') {
        items.push({ kind: 'system', key: `system:${ message.id }`, text: message.text, tone: message.sysTone });
        continue;
      }
      items.push({
        kind: 'message',
        key: `message:${ message.id }`,
        row: {
          messageId: message.id,
          rootId: message.id,
          authorName: message.side === 'me' ? 'You' : message.name,
          initials: message.initials,
          tone: message.tone,
          isAgent: message.side === 'agent',
          mine: message.side === 'me',
          role: message.side === 'agent' && message.actsFor ? { text: message.actsFor, tone: message.theirs ? 'theirs' : 'you' } : null,
          timeLabel: message.time,
          isoTime: '',
          segments: this.presentation.messageBody(message.text),
          reactions: [],
          replyCount: 0,
          pinned: false,
          interactive: false,
        },
      });
    }
    return items;
  }
}
