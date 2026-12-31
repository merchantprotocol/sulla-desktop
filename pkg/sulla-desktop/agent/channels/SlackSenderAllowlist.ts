// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import type { InboundMessage, SenderAllowlist } from './types';
export class SlackSenderAllowlist implements SenderAllowlist {
  constructor(private readonly settings: Pick<typeof SullaSettingsModel, 'get'> = SullaSettingsModel) {}
  async allows(message: InboundMessage): Promise<boolean> {
    if (message.channel !== 'slack' || !message.senderId) return false;
    const value = await this.settings.get('channels.slack.directorUserIds', []);
    return Array.isArray(value) && value.some(id => typeof id === 'string' && id === message.senderId);
  }
}
