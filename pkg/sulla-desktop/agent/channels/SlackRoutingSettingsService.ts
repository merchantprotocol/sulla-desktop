// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import type { SlackChannelRoutingRule, SlackDmRouting, SlackNotifyPolicy, SlackReplyWhen, SlackRoutingSettings, SlackRoutingSettingsProvider, SlackTrustMode } from './types';

interface SettingsAccessor { get(property: string, defaultValue?: unknown): Promise<unknown> }
interface WarningLogger { warn(message: string, detail?: unknown): void }

/** Reads, validates, and normalizes the Slack factory settings from Sulla Settings. */
export class SlackRoutingSettingsService implements SlackRoutingSettingsProvider {
  private malformedWarningLogged = false;

  constructor(
    private readonly settings: SettingsAccessor = SullaSettingsModel,
    private readonly logger: WarningLogger = console,
  ) {}

  async getSettings(): Promise<SlackRoutingSettings> {
    const raw = await this.settings.get('channels.slack.routing', undefined);
    if (raw === undefined || raw === null) return this.defaults();
    if (!this.isRecord(raw)) {
      this.warnMalformed();
      return this.defaults();
    }
    const channels: SlackChannelRoutingRule[] = [];
    const rawChannels = raw.channels;
    if (rawChannels !== undefined && !Array.isArray(rawChannels)) this.warnMalformed();
    if (Array.isArray(rawChannels)) {
      const seen = new Set<string>();
      for (const candidate of rawChannels) {
        const normalized = this.normalizeChannel(candidate);
        const identity = normalized ? normalized.channelId : '';
        if (!normalized || seen.has(identity)) {
          this.warnMalformed();
          continue;
        }
        seen.add(identity);
        channels.push(normalized);
      }
    }
    const teammateDms = this.normalizeTeammateDms(raw.teammateDms);
    const ownerDms = this.normalizeOwnerDms(raw.ownerDms);
    if (raw.teammateDms !== undefined && !teammateDms) this.warnMalformed();
    if (raw.ownerDms !== undefined && !ownerDms) this.warnMalformed();
    if (raw.askWhenRepoUnclear !== undefined && typeof raw.askWhenRepoUnclear !== 'boolean') this.warnMalformed();
    return {
      channels,
      ...(teammateDms ? { teammateDms } : {}),
      ...(ownerDms ? { ownerDms } : {}),
      askWhenRepoUnclear: typeof raw.askWhenRepoUnclear === 'boolean' ? raw.askWhenRepoUnclear : true,
    };
  }

  async getOwnerUserId(): Promise<string | undefined> {
    const value = await this.settings.get('channels.slack.ownerUserId', '');
    const ownerUserId = this.normalizeString(value, 128);
    return ownerUserId && ownerUserId !== 'USLACKBOT' ? ownerUserId : undefined;
  }

  async getTrustMode(): Promise<SlackTrustMode> {
    const value = await this.settings.get('channels.slack.trustMode', 'workspace_members');
    if (value === 'workspace_members' || value === 'anyone' || value === 'picked_users') return value;
    if (value !== undefined && value !== null) this.warnMalformed();
    return 'workspace_members';
  }

  private defaults(): SlackRoutingSettings {
    return { channels: [], askWhenRepoUnclear: true };
  }

  private normalizeChannel(value: unknown): SlackChannelRoutingRule | null {
    if (!this.isRecord(value)) return null;
    const channelId = this.normalizeString(value.channelId, 128);
    const agentId = this.normalizeAgentId(value.agentId);
    const channelName = value.channelName === undefined ? undefined : this.normalizeString(value.channelName, 128);
    const replyWhen = value.replyWhen as SlackReplyWhen;
    const repo = value.repo === undefined ? undefined : this.normalizeRepo(value.repo);
    const stagingUrl = value.stagingUrl === undefined ? undefined : this.normalizeUrl(value.stagingUrl);
    if (!channelId || !agentId || (value.channelName !== undefined && !channelName) ||
        (replyWhen !== 'every_message' && replyWhen !== 'mentions_only') ||
        (value.repo !== undefined && !repo) || (value.stagingUrl !== undefined && !stagingUrl)) return null;
    return {
      channelId,
      ...(channelName ? { channelName } : {}),
      agentId,
      replyWhen,
      ...(repo ? { repo } : {}),
      ...(stagingUrl ? { stagingUrl } : {}),
    };
  }

  private normalizeTeammateDms(value: unknown): SlackDmRouting | undefined {
    if (!this.isRecord(value)) return undefined;
    const agentId = this.normalizeAgentId(value.agentId);
    const notify = (value.notify === undefined ? 'when_needed' : value.notify) as SlackNotifyPolicy;
    if (!agentId || !['always', 'when_needed', 'never'].includes(notify)) return undefined;
    return { agentId, notify };
  }

  private normalizeOwnerDms(value: unknown): { agentId: string } | undefined {
    if (!this.isRecord(value)) return undefined;
    const agentId = this.normalizeAgentId(value.agentId);
    return agentId ? { agentId } : undefined;
  }

  private normalizeRepo(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const repo = value.trim();
    return /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ? repo : undefined;
  }

  private normalizeUrl(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const input = value.trim();
    try {
      const url = new URL(input);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return undefined;
      return url.toString();
    } catch {
      return undefined;
    }
  }

  private normalizeString(value: unknown, maxLength: number): string | undefined {
    if (typeof value !== 'string') return undefined;
    const normalized = value.trim();
    return normalized.length > 0 && normalized.length <= maxLength ? normalized : undefined;
  }

  private normalizeAgentId(value: unknown): string | undefined {
    if (value === undefined || (typeof value === 'string' && !value.trim())) return 'sulla';
    return this.normalizeString(value, 128);
  }

  private isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === 'object' && !Array.isArray(value));
  }

  private warnMalformed(): void {
    if (this.malformedWarningLogged) return;
    this.malformedWarningLogged = true;
    this.logger.warn('[SlackRoutingSettingsService] malformed_settings_ignored');
  }
}
