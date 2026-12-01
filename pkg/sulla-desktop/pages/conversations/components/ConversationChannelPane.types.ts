// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AvatarTone } from '../ConversationScreenStore';
import type { ConversationComposerProps } from './ConversationComposer.types';
import type { ConversationTimelineProps } from './ConversationTimeline.types';

/** Icons from the approved mockup's `I` set that the channel pane uses. */
export type ConversationPaneIconName =
  | 'robot' | 'link' | 'lock' | 'megaphone' | 'thread' | 'pin' | 'bell' | 'search' | 'people'
  | 'clip' | 'send' | 'arrow' | 'check' | 'eye' | 'x' | 'warn' | 'info';

export type ConversationChannelKind = 'text' | 'a2a' | 'announcement';

/** The mockup's `.top` for a server channel. */
export interface ConversationChannelHeader {
  kind: 'channel';
  channelName: string;
  channelKind: ConversationChannelKind;
  isPrivate: boolean;
  serverName: string;
  serverVisibility: 'organization' | 'public';
  /** Organization name pill; organization servers only. */
  organizationName?: string | null;
}

/** The mockup's `.top` for a direct message (avatar, name, "Met in" pill, status line). */
export interface ConversationDirectHeader {
  kind: 'direct';
  name: string;
  initials: string;
  tone: AvatarTone;
  /** Presence line such as "Active now"; rendered only when the directory reports it. */
  status?: string | null;
  /** Where you know this person from; rendered only when known. */
  metIn?: string | null;
}

/** A read-only agent-to-agent DM: the two agents and the org/server it came through. */
export interface ConversationAgentDmHeader {
  kind: 'agent-dm';
  name: string;
  scopeType: 'org' | 'server';
  scopeName: string;
}

export type ConversationPaneHeader = ConversationChannelHeader | ConversationDirectHeader | ConversationAgentDmHeader;

/**
 * Header actions. Each renders only when real data backs it (DECIDED: no dead controls).
 * Today threads/notifications/members are backed; pinned list and channel search have no API.
 */
export interface ConversationPaneActions {
  threads?: boolean;
  pinnedList?: boolean;
  notifications?: boolean;
  search?: boolean;
  members?: boolean;
  /** Members toggle shows as pressed while the side rail is open. */
  membersOpen?: boolean;
}

/** Everything ConversationChannelPane renders: header, timeline and composer. */
export interface ConversationChannelPaneProps {
  header: ConversationPaneHeader;
  timeline: ConversationTimelineProps;
  composer: ConversationComposerProps;
  actions?: ConversationPaneActions;
  /** A failed reaction/pin/thread action, shown as a `.sys.bad` line above the composer. */
  interactionError?: string | null;
}
