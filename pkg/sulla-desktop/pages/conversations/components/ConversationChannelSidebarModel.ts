// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelSidebarChannelViewModel } from './ConversationChannelSidebar.types';

export interface ConversationChannelSidebarGroup {
  kind: ConversationChannelSidebarChannelViewModel['kind'];
  label: string;
  channels: ConversationChannelSidebarChannelViewModel[];
}

/** Groups real channel records by the only category signal currently supplied by the API: kind.
 * These are best-effort mockup labels, not recovered server-specific categories. In particular,
 * the mockup can split text channels into custom groups/order that the current API cannot supply.
 */
export class ConversationChannelSidebarModel {
  constructor(private readonly channels: readonly ConversationChannelSidebarChannelViewModel[]) {}

  groups(): ConversationChannelSidebarGroup[] {
    const labels: Record<ConversationChannelSidebarChannelViewModel['kind'], string> = {
      announcement: 'Start here',
      text: 'Channels',
      a2a: 'Agents',
    };
    const orderedKinds: ConversationChannelSidebarChannelViewModel['kind'][] = ['announcement', 'text', 'a2a'];
    return orderedKinds.flatMap(kind => {
      const channels = this.channels.filter(channel => channel.kind === kind);
      return channels.length ? [{ kind, label: labels[kind], channels: [...channels] }] : [];
    });
  }
}
