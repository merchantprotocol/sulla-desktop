// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ChannelAgent } from '@pkg/shared/conversationServerA2a';
import type {
  ConversationMemberRailDirectoryPerson,
  ConversationMemberRailGroup,
  ConversationMemberRailLayout,
  ConversationMemberRailServerMember,
  ConversationMemberRailView,
} from './ConversationMemberRail.types';

/** A real delivery summary for the channel today. No data source supplies this yet. */
export interface ConversationA2aDeliverySummary {
  delivered: number;
  failed: number;
  averageSeconds?: number;
  retention?: string;
}

export interface ConversationA2aDeliveryRow {
  label: string;
  value: string;
  bad: boolean;
}

export interface ConversationA2aInfoInput {
  layout: ConversationMemberRailLayout;
  serverName: string;
  members: readonly ConversationMemberRailServerMember[];
  people: readonly ConversationMemberRailDirectoryPerson[];
  /** Roster from conversation-servers:channel-agents. */
  agents: readonly ChannelAgent[];
  currentUserId?: string;
  /** Real channel policy text. No data source supplies this yet. */
  channelRules?: string;
  delivery?: ConversationA2aDeliverySummary;
}

/** Organization A2A channel: the full member rail with "Delivery today" and "Agents in this channel". */
export interface ConversationA2aOrganizationInfoView {
  layout: 'organization';
  rail: ConversationMemberRailView;
  deliveryRows: readonly ConversationA2aDeliveryRow[];
}

/** Public A2A channel: "Agents posting here" and "Channel rules". */
export interface ConversationA2aPublicInfoView {
  layout: 'public';
  agents: ConversationMemberRailGroup | null;
  channelRules: string | null;
}

export type ConversationA2aInfoView = ConversationA2aOrganizationInfoView | ConversationA2aPublicInfoView;

export interface ConversationA2aInfoPanelProps {
  view: ConversationA2aInfoView;
}
