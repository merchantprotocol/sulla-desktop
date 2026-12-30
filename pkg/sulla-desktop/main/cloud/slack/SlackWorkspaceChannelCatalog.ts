// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import type { SlackSystemContextIssuer } from '@pkg/agent/integrations/slack/SlackSystemContextIssuer';
import { AgentDefinitionModel } from '@pkg/agent/database/models/AgentDefinitionModel';
import type { SlackWebApiClient } from '@pkg/agent/integrations/slack/SlackWebApiClient';
import type { IntegrationService } from '@pkg/agent/services/IntegrationService';

export interface SlackWorkspaceChannel { id: string; name: string; workspaceId: string; isMember: boolean; isPrivate: boolean }
export interface SlackWorkspaceUser { id: string; name: string; workspaceId: string }
export interface SlackEnabledAgent { id: string; slug: string; name: string }

/** Lists Slack channel and user picker data without returning message contents or credential values. */
export class SlackWorkspaceChannelCatalog {
  constructor(
    private readonly api: Pick<SlackWebApiClient, 'authTest' | 'conversationsList' | 'usersList'>,
    private readonly integrations: Pick<IntegrationService, 'getAccounts'>,
    private readonly issuer: Pick<SlackSystemContextIssuer, 'issue'>,
    private readonly logger: Pick<Console, 'warn'> = console,
    private readonly agents: Pick<typeof AgentDefinitionModel, 'list'> = AgentDefinitionModel,
  ) {}

  async listChannels(): Promise<SlackWorkspaceChannel[]> {
    const channels = new Map<string, SlackWorkspaceChannel>();
    for (const account of await this.routableAccounts()) {
      try {
        const context = await this.issuer.issue(account.account_id);
        const workspaceId = this.workspaceId(await this.api.authTest(context, account.account_id));
        if (!workspaceId) {
          this.warn('missing_team_id', account.account_id);
          continue;
        }
        let cursor: string | undefined;
        const visited = new Set<string>();
        do {
          if (cursor && visited.has(cursor)) break;
          if (cursor) visited.add(cursor);
          const response = await this.api.conversationsList(cursor, context, account.account_id);
          for (const item of Array.isArray(response.channels) ? response.channels : []) {
            if (typeof item?.id !== 'string' || typeof item.name !== 'string') continue;
            channels.set(`${workspaceId}:${item.id}`, { id: item.id, name: item.name, workspaceId, isMember: item.is_member === true, isPrivate: item.is_private === true });
          }
          const next = response.response_metadata?.next_cursor;
          cursor = typeof next === 'string' && next ? next : undefined;
        } while (cursor);
      } catch (error) {
        this.warn('channel_list_failed', account.account_id, error);
      }
    }
    return [...channels.values()].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }

  async listUsers(): Promise<SlackWorkspaceUser[]> {
    const users = new Map<string, SlackWorkspaceUser>();
    for (const account of await this.routableAccounts()) {
      try {
        const context = await this.issuer.issue(account.account_id);
        const workspaceId = this.workspaceId(await this.api.authTest(context, account.account_id));
        if (!workspaceId) {
          this.warn('missing_team_id', account.account_id);
          continue;
        }
        let cursor: string | undefined;
        const visited = new Set<string>();
        do {
          if (cursor && visited.has(cursor)) break;
          if (cursor) visited.add(cursor);
          const response = await this.api.usersList(cursor, context, account.account_id);
          for (const item of Array.isArray(response.members) ? response.members : []) {
            const id = typeof item?.id === 'string' ? item.id : '';
            const name = typeof item?.name === 'string' ? item.name : '';
            if (id && name) users.set(`${workspaceId}:${id}`, { id, name, workspaceId });
          }
          const next = response.response_metadata?.next_cursor;
          cursor = typeof next === 'string' && next ? next : undefined;
        } while (cursor);
      } catch (error) {
        this.warn('user_list_failed', account.account_id, error);
      }
    }
    return [...users.values()].sort((left, right) => left.workspaceId.localeCompare(right.workspaceId) || left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  }


  async listAgents(): Promise<SlackEnabledAgent[]> {
    const definitions = await this.agents.list();
    return definitions.filter(agent => agent.enabled && agent.status !== 'archive' && typeof agent.slug === 'string' && agent.slug.trim())
      .map(agent => ({ id: agent.slug, slug: agent.slug, name: agent.name }))
      .sort((left, right) => left.name.localeCompare(right.name) || left.slug.localeCompare(right.slug));
  }

  private async routableAccounts(): Promise<Awaited<ReturnType<IntegrationService['getAccounts']>>> {
    const accounts = await this.integrations.getAccounts('slack');
    if (accounts.length === 0) this.warn('no_slack_accounts');
    return accounts.filter(account => {
      if (account.credentialRequired === false) {
        this.warn('credential_not_required', account.account_id);
        return false;
      }
      if (!account.connected) this.warn('connection_status_false_credential_account_attempted', account.account_id);
      return true;
    });
  }

  private workspaceId(response: unknown): string | undefined {
    if (!response || typeof response !== 'object') return undefined;
    const value = (response as Record<string, unknown>).team_id;
    return typeof value === 'string' && value ? value : undefined;
  }

  private warn(reason: string, accountId?: string, error?: unknown): void {
    this.logger.warn('[SlackWorkspaceChannelCatalog] Slack picker source skipped or failed', {
      reason,
      ...(accountId ? { accountId } : {}),
      ...(error ? { errorName: error instanceof Error ? error.name : 'unknown' } : {}),
    });
  }
}
