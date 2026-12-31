// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { SlackSystemContextIssuer } from '../integrations/slack/SlackSystemContextIssuer';
import type { SlackWebApiClient } from '../integrations/slack/SlackWebApiClient';
import type { InboundMessage, SenderAllowlist, SlackRoutingSettingsProvider, SlackTrustMode } from './types';
import type { SlackWorkspaceAccountRegistry } from './SlackWorkspaceAccountRegistry';

interface CachedTrust { trusted: boolean; expiresAt: number }
interface TrustLogger { warn(message: string, detail?: unknown): void }
interface LegacyAllowlist { allows(message: InboundMessage): Promise<boolean> }

/** Fail-closed Slack membership authority with an instance-scoped bounded TTL cache. */
export class SlackWorkspaceMemberTrust implements SenderAllowlist {
  private readonly cache = new Map<string, CachedTrust>();
  private readonly ttlMs = 10 * 60 * 1000;
  private readonly maxEntries = 1000;

  constructor(
    private readonly api: Pick<SlackWebApiClient, 'userInfo'>,
    private readonly accounts: SlackWorkspaceAccountRegistry,
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'>,
    private readonly legacyAllowlist: LegacyAllowlist,
    private readonly routingSettings?: Pick<SlackRoutingSettingsProvider, 'getOwnerUserId' | 'getTrustMode'>,
    private readonly now: () => number = Date.now,
    private readonly logger: TrustLogger = console,
  ) {}

  async allows(message: InboundMessage): Promise<boolean> {
    if (message.channel !== 'slack' || !message.workspaceId || !message.senderId || message.senderId === 'USLACKBOT') return false;
    let trustMode: SlackTrustMode = 'workspace_members';
    try {
      trustMode = await this.routingSettings?.getTrustMode() ?? 'workspace_members';
    } catch (error) {
      this.logger.warn('[SlackWorkspaceMemberTrust] Slack trust-mode lookup failed; treating sender as untrusted', {
        workspaceId: message.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
    if (trustMode === 'picked_users') return this.isExplicitlyTrusted(message);
    if (trustMode === 'workspace_members' && await this.isExplicitlyTrusted(message)) return true;

    const trusted = await this.lookupUser(message, trustMode);
    return trusted;
  }

  private async isExplicitlyTrusted(message: InboundMessage): Promise<boolean> {
    try {
      if (await this.routingSettings?.getOwnerUserId() === message.senderId) return true;
    } catch (error) {
      this.logger.warn('[SlackWorkspaceMemberTrust] Slack owner setting lookup failed', {
        workspaceId: message.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
    return this.isInLegacyAllowlist(message);
  }

  private async isInLegacyAllowlist(message: InboundMessage): Promise<boolean> {
    try { return await this.legacyAllowlist.allows(message) }
    catch (error) {
      this.logger.warn('[SlackWorkspaceMemberTrust] Explicit Slack allowlist lookup failed', {
        workspaceId: message.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
  }

  private async lookupUser(message: InboundMessage, trustMode: SlackTrustMode): Promise<boolean> {
    const key = `${trustMode}:${message.workspaceId}:${message.senderId}`;
    const cached = this.cache.get(key);
    if (cached && cached.expiresAt > this.now()) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached.trusted;
    }
    this.cache.delete(key);

    const accountId = this.accounts.resolve(message.workspaceId);
    if (!accountId) return false;
    try {
      const context = await this.issuer.issue(accountId);
      const response = await this.api.userInfo(message.senderId, context, accountId);
      const trusted = trustMode === 'anyone'
        ? this.isNonBotUser(response?.user, message.senderId)
        : this.isWorkspaceMember(response?.user, message.workspaceId, message.senderId);
      this.remember(key, trusted);
      return trusted;
    } catch (error) {
      this.remember(key, false);
      this.logger.warn('[SlackWorkspaceMemberTrust] Slack user lookup failed; treating sender as untrusted', {
        workspaceId: message.workspaceId,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return false;
    }
  }

  private isWorkspaceMember(user: unknown, workspaceId: string, senderId: string): boolean {
    if (!user || typeof user !== 'object') return false;
    const record = user as Record<string, unknown>;
    if (record.id !== senderId || record.is_bot === true || record.is_app_user === true || record.deleted === true ||
        record.is_restricted === true || record.is_ultra_restricted === true || record.is_stranger === true) return false;
    const teamIdMatches = record.team_id === workspaceId;
    const enterpriseUser = record.enterprise_user;
    const enterpriseTeams = enterpriseUser && typeof enterpriseUser === 'object' && Array.isArray((enterpriseUser as Record<string, unknown>).teams)
      ? (enterpriseUser as Record<string, unknown>).teams as unknown[]
      : [];
    return teamIdMatches || enterpriseTeams.includes(workspaceId);
  }

  private isNonBotUser(user: unknown, senderId: string): boolean {
    if (!user || typeof user !== 'object') return false;
    const record = user as Record<string, unknown>;
    return record.id === senderId && record.is_bot !== true && record.is_app_user !== true && record.deleted !== true;
  }

  private remember(key: string, trusted: boolean): void {
    this.cache.set(key, { trusted, expiresAt: this.now() + this.ttlMs });
    while (this.cache.size > this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest === undefined) break;
      this.cache.delete(oldest);
    }
  }
}
