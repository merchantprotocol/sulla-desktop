// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { ChannelAdapter, InboundMessage } from './types';
import type { SlackWorkspaceAccountRegistry } from './SlackWorkspaceAccountRegistry';

interface SlackEvent { type?: string; user?: string; text?: string; channel?: string; channel_type?: string; ts?: string; thread_ts?: string; bot_id?: string; subtype?: string }
export class SlackChannelAdapter implements ChannelAdapter<SlackEvent> {
  constructor(private readonly accounts?: Pick<SlackWorkspaceAccountRegistry, 'mentionUserId'>) {}

  normalize(event: SlackEvent, frame: Record<string, unknown>): InboundMessage | null {
    if (!event || !['message', 'app_mention'].includes(event.type ?? '') || !event.user || !event.channel || !event.ts || typeof event.text !== 'string') return null;
    if (event.bot_id || (event.subtype && !['thread_broadcast', 'file_share'].includes(event.subtype))) return null;
    const workspaceId = typeof frame.teamId === 'string' ? frame.teamId : '';
    const eventId = typeof frame.eventId === 'string' ? frame.eventId : '';
    if (!workspaceId || !eventId) return null;
    const botUserId = this.accounts?.mentionUserId(workspaceId);
    if (event.user === 'USLACKBOT' || (botUserId && event.user === botUserId)) return null;
    // Slack emits a parallel app_mention event for channel messages that mention this bot.
    // Prefer app_mention so the routed A2A inbox id remains a single Slack event id.
    if (event.type === 'message' && event.channel_type !== 'im' && botUserId && event.text.includes(`<@${botUserId}>`)) return null;
    return { channel: 'slack', workspaceId, conversationId: event.channel, threadKey: event.thread_ts || event.ts,
      messageTs: event.ts, senderId: event.user, text: event.text,
      isDirectMessage: event.channel_type === 'im' || event.channel.startsWith('D'), eventId,
      isAppMention: event.type === 'app_mention',
      ...(typeof frame.receivedAt === 'string' ? { receivedAt: frame.receivedAt } : {}),
      deduplicationKey: `slack:${workspaceId}:${event.channel}:${event.ts}` };
  }
}
