// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aInboundEnvelope, ChannelName as SharedChannelName } from '../../shared/conversationServerA2a';
export type ChannelName = SharedChannelName;
export interface InboundMessage {
  channel: ChannelName;
  workspaceId: string;
  conversationId: string;
  threadKey: string;
  messageTs: string;
  senderId: string;
  text: string;
  displayName?: string;
  receivedAt?: string;
  isDirectMessage: boolean;
  isAppMention?: boolean;
  eventId: string;
  deduplicationKey?: string;
  context?: string[];
}
export interface ChannelAdapter<TEvent = unknown> { normalize(event: TEvent, frame: Record<string, unknown>): InboundMessage | null }
export type BindingKind = 'thread_reply' | 'dm_person' | 'inbox';
export type BindingTarget = { kind: 'chat'; threadId: string } | { kind: 'job'; jobId: string; taskIndex?: number };
export interface ConversationBinding {
  kind: BindingKind;
  channel: ChannelName;
  workspaceId: string;
  conversationId: string;
  threadKey?: string;
  senderId?: string;
  target: BindingTarget;
  agentId?: string;
}
export interface ConversationBindingRepository {
  findThread(channel: ChannelName, workspaceId: string, conversationId: string, threadKey: string): Promise<ConversationBinding | null>;
  findFallback(kind: 'dm_person' | 'inbox' | 'channel', channel: ChannelName, workspaceId: string, senderId?: string, conversationId?: string): Promise<ConversationBinding | null>;
  save(binding: ConversationBinding): Promise<ConversationBinding>;
  claimReceipt(channel: ChannelName, eventId: string): Promise<boolean>;
  completeReceipt(channel: ChannelName, eventId: string): Promise<void>;
  isReceiptComplete(channel: ChannelName, eventId: string): Promise<boolean>;
  releaseReceipt(channel: ChannelName, eventId: string): Promise<void>;
}
export interface InboundRouter {
  route(message: InboundMessage): Promise<{ binding?: ConversationBinding; a2aEnvelope?: A2aInboundEnvelope; trustLevel: 'directive' | 'information_only'; content: string; status?: 'routed' | 'inbox' | 'untrusted'; channelName?: string } | null>;
}
export interface InboundMessageDelivery { deliver(binding: ConversationBinding, message: InboundMessage, content: string, trustLevel: 'directive' | 'information_only'): Promise<void> }
export interface RemoteA2aInboundSink { receiveRemoteA2a(envelope: A2aInboundEnvelope): Promise<'duplicate' | 'queued' | 'delivered'> }
export interface SenderAllowlist { allows(message: InboundMessage): Promise<boolean> }
export interface ThreadContextSource { fetchRecent(workspaceId: string, conversationId: string, threadKey: string, limit: number): Promise<string[]> }
export interface PersistentThreadFactory {
  create(title: string, metadata: { channel: ChannelName; workspaceId: string; conversationId: string; senderId?: string; kind: BindingKind; agentId?: string }): Promise<string>;
}
export interface ChannelEventHandler { handle(frame: Record<string, unknown>): Promise<void> }

export type SlackReplyWhen = 'every_message' | 'mentions_only';
export type SlackNotifyPolicy = 'always' | 'when_needed' | 'never';
export interface SlackChannelRoutingRule {
  channelId: string;
  channelName?: string;
  agentId: string;
  replyWhen: SlackReplyWhen;
  repo?: string;
  stagingUrl?: string;
}
export interface SlackDmRouting { agentId: string; notify: SlackNotifyPolicy }
export interface SlackRoutingSettings {
  channels: SlackChannelRoutingRule[];
  teammateDms?: SlackDmRouting;
  ownerDms?: { agentId: string };
  askWhenRepoUnclear: boolean;
}
export type SlackTrustMode = 'workspace_members' | 'anyone' | 'picked_users';
export interface SlackRoutingSettingsProvider {
  getSettings(): Promise<SlackRoutingSettings>;
  getOwnerUserId(): Promise<string | undefined>;
  getTrustMode(): Promise<SlackTrustMode>;
}

export type SlackRoutingEventStatus = 'routed' | 'inbox' | 'untrusted' | 'ignored';
export interface SlackRoutingEvent {
  at: string;
  channelName: string;
  summary: string;
  status: SlackRoutingEventStatus;
}
