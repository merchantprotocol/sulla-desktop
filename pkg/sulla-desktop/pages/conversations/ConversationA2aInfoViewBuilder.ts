// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  ConversationA2aDeliveryRow,
  ConversationA2aDeliverySummary,
  ConversationA2aInfoInput,
  ConversationA2aInfoView,
} from './components/ConversationA2aInfoPanel.types';
import { MemberRailGrouper } from './MemberRailGrouper';

/**
 * Builds the A2A channel info panel. Organization channels show the member rail with "Delivery today"
 * and "Agents in this channel"; public channels show "Agents posting here" and "Channel rules".
 * Rules and delivery render only from real data; malformed delivery numbers render nothing.
 */
export class ConversationA2aInfoViewBuilder {
  private readonly decimals: Intl.NumberFormat;
  private readonly integers: Intl.NumberFormat;

  constructor(private readonly grouper: MemberRailGrouper = new MemberRailGrouper(), locale = 'en-US') {
    this.decimals = new Intl.NumberFormat(locale, { maximumFractionDigits: 1 });
    this.integers = new Intl.NumberFormat(locale);
  }

  build(input: ConversationA2aInfoInput): ConversationA2aInfoView {
    if (input.layout === 'public') {
      return {
        layout: 'public',
        agents: this.grouper.agentGroup(input.agents, 'Agents posting here', input.currentUserId),
        channelRules: input.channelRules?.trim() || null,
      };
    }
    return {
      layout: 'organization',
      rail: this.grouper.build({ ...input, layout: 'organization', agentsTitle: 'Agents in this channel' }),
      deliveryRows: this.deliveryRows(input.delivery),
    };
  }

  private deliveryRows(delivery: ConversationA2aDeliverySummary | undefined): ConversationA2aDeliveryRow[] {
    if (!delivery || !this.isCount(delivery.delivered) || !this.isCount(delivery.failed)) return [];
    const rows: ConversationA2aDeliveryRow[] = [
      { label: 'Delivered', value: this.integers.format(delivery.delivered), bad: false },
      { label: 'Failed', value: this.integers.format(delivery.failed), bad: delivery.failed > 0 },
    ];
    const average = delivery.averageSeconds;
    if (average !== undefined && Number.isFinite(average) && average >= 0) {
      rows.push({ label: 'Avg time', value: `${this.decimals.format(average)} s`, bad: false });
    }
    const retention = delivery.retention?.trim();
    if (retention) rows.push({ label: 'Retention', value: retention, bad: false });
    return rows;
  }

  private isCount(value: number): boolean {
    return Number.isInteger(value) && value >= 0;
  }
}
