// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SLACK_ROUTING_SETTING_KEYS, SlackRoutingConfig } from './SlackRoutingConfig';

import type { SlackRoutingState } from './SlackRoutingConfig';

export interface SlackChannelOption { id: string; name: string; isMember?: boolean }
export interface SlackUserOption { id: string; name: string }
export interface SlackAgentOption { slug: string; name: string }
export interface SlackRoutingEvent { at: string; channelName?: string; summary: string; status?: string }

/** Read-only intake status from the Slack backend (`slack-routing:status`). */
export type SlackClaimStatus = 'pending' | 'verified' | 'unknown';
export interface SlackRoutingStatus { signingSecretConfigured: boolean; workspaceRegistered: boolean; claimStatus: SlackClaimStatus; lastRegistrationError?: string }

export interface RendererIpc { invoke(channel: string, ...args: any[]): Promise<any> }

/**
 * Reads and writes the Slack routing settings through the settings store the Slack intake
 * backend reads, and asks the backend for channel, people and activity lists when it offers
 * them. A missing list handler is not an error: the panel falls back to typed ids.
 */
export class SlackRoutingSettingsClient {
  constructor(private readonly ipc: RendererIpc, private readonly config = new SlackRoutingConfig()) {}

  async load(): Promise<SlackRoutingState> {
    const [routing, ownerUserId, trustMode, pickedUserIds] = await Promise.all([
      this.ipc.invoke('sulla-settings-get', SLACK_ROUTING_SETTING_KEYS.routing, null),
      this.ipc.invoke('sulla-settings-get', SLACK_ROUTING_SETTING_KEYS.ownerUserId, ''),
      this.ipc.invoke('sulla-settings-get', SLACK_ROUTING_SETTING_KEYS.trustMode, 'workspace_members'),
      this.ipc.invoke('sulla-settings-get', SLACK_ROUTING_SETTING_KEYS.pickedUserIds, []),
    ]);
    return this.config.normalize({ routing, ownerUserId, trustMode, pickedUserIds });
  }

  /** Validates, then stores every key. Returns the problems instead of saving when there are any. */
  async save(state: SlackRoutingState): Promise<string[]> {
    const errors = this.config.validate(state);
    if (errors.length) return errors;
    // Build every payload before the first asynchronous write; later edits must not
    // produce a partially old, partially new save across the separate settings keys.
    const routing = this.config.toStoredRouting(state);
    const ownerUserId = state.ownerUserId.trim();
    const trustMode = state.trustMode;
    const pickedUserIds = [...state.pickedUserIds];
    await this.ipc.invoke('sulla-settings-set', SLACK_ROUTING_SETTING_KEYS.routing, routing, 'json');
    await this.ipc.invoke('sulla-settings-set', SLACK_ROUTING_SETTING_KEYS.ownerUserId, ownerUserId, 'string');
    await this.ipc.invoke('sulla-settings-set', SLACK_ROUTING_SETTING_KEYS.trustMode, trustMode, 'string');
    await this.ipc.invoke('sulla-settings-set', SLACK_ROUTING_SETTING_KEYS.pickedUserIds, pickedUserIds, 'json');
    return [];
  }

  async listAgents(): Promise<SlackAgentOption[]> {
    let rows: any[];
    try {
      const value = await this.ipc.invoke('slack-routing:list-agents');
      rows = Array.isArray(value) ? value : [];
    } catch (error) {
      if (!this.isMissingHandler(error)) return [];
      rows = await this.optional<any[]>('agent-definitions:list', []);
    }
    return (Array.isArray(rows) ? rows : [])
      .filter(row => row && typeof row.slug === 'string' && row.status !== 'archive' && row.status !== 'disabled')
      .map(row => ({ slug: row.slug, name: String(row.name || row.slug) }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  listChannels(): Promise<SlackChannelOption[] | null> {
    return this.optional('slack-routing:list-channels', null);
  }

  listUsers(): Promise<SlackUserOption[] | null> {
    return this.optional('slack-routing:list-users', null);
  }

  recentEvents(): Promise<SlackRoutingEvent[] | null> {
    return this.optional('slack-routing:recent-events', null);
  }

  /** `null` when the backend doesn't offer the status handler yet or returns something unexpected. */
  async status(): Promise<SlackRoutingStatus | null> {
    try {
      const value = await this.ipc.invoke('slack-routing:status');
      if (!value || typeof value !== 'object' || typeof value.signingSecretConfigured !== 'boolean') return null;
      const lastRegistrationError = typeof value.lastRegistrationError === 'string' && value.lastRegistrationError.trim() ? value.lastRegistrationError.trim() : undefined;
      return {
        signingSecretConfigured: value.signingSecretConfigured,
        workspaceRegistered: value.workspaceRegistered === true,
        claimStatus: this.normalizeClaimStatus(value.claimStatus),
        lastRegistrationError,
      };
    } catch {
      return null;
    }
  }

  private normalizeClaimStatus(value: unknown): SlackClaimStatus {
    return value === 'pending' || value === 'verified' ? value : 'unknown';
  }

  private isMissingHandler(error: unknown): boolean {
    return /no handler registered/i.test(error instanceof Error ? error.message : String(error));
  }

  /** `null` (or the fallback) when the backend hasn't registered the handler yet or the list can't be read. */
  private async optional<T>(channel: string, fallback: T): Promise<T> {
    try {
      const value = await this.ipc.invoke(channel);
      return Array.isArray(value) ? value as T : fallback;
    } catch {
      return fallback;
    }
  }
}
