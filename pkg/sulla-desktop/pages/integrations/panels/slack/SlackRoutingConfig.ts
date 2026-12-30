// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Slack routing settings shared with the Slack intake backend (contract agreed 2026-12-30).
 *  - `channels.slack.routing`     SlackRoutingRules (json)
 *  - `channels.slack.ownerUserId` the Slack user id that is "you"
 *  - `channels.slack.trustMode`   who can give the bot work
 *  - `channels.slack.directorUserIds` the people picked when trustMode is `picked_users`
 */
export type SlackReplyWhen = 'every_message' | 'mentions_only';
export type SlackDmNotify = 'always' | 'when_needed' | 'never';
export type SlackTrustMode = 'workspace_members' | 'anyone' | 'picked_users';

export interface SlackChannelRule {
  channelId:    string;
  channelName?: string;
  /** Agent slug; empty means Sulla's default agent. */
  agentId:      string;
  replyWhen:    SlackReplyWhen;
  /** Optional GitHub repo the channel's work lands in, `owner/name`. */
  repo?:        string;
  /** Optional staging URL posted back in the thread once the work is on staging. */
  stagingUrl?:  string;
}

export interface SlackRoutingRules {
  channels:           SlackChannelRule[];
  teammateDms:        { agentId: string; notify: SlackDmNotify };
  ownerDms:           { agentId: string };
  askWhenRepoUnclear: boolean;
}

export interface SlackRoutingState {
  routing:        SlackRoutingRules;
  ownerUserId:    string;
  trustMode:      SlackTrustMode;
  pickedUserIds:  string[];
}

export const SLACK_ROUTING_SETTING_KEYS = Object.freeze({
  routing:       'channels.slack.routing',
  ownerUserId:   'channels.slack.ownerUserId',
  trustMode:     'channels.slack.trustMode',
  pickedUserIds: 'channels.slack.directorUserIds',
});

/** Turns whatever is stored into a complete, valid state, and checks edits before they are saved. */
export class SlackRoutingConfig {
  static readonly REPLY_WHEN: readonly SlackReplyWhen[] = ['every_message', 'mentions_only'];
  static readonly DM_NOTIFY: readonly SlackDmNotify[] = ['always', 'when_needed', 'never'];
  static readonly TRUST_MODES: readonly SlackTrustMode[] = ['workspace_members', 'anyone', 'picked_users'];

  defaults(): SlackRoutingState {
    return {
      routing: {
        channels:           [],
        teammateDms:        { agentId: '', notify: 'when_needed' },
        ownerDms:           { agentId: '' },
        askWhenRepoUnclear: true,
      },
      ownerUserId:   '',
      trustMode:     'workspace_members',
      pickedUserIds: [],
    };
  }

  normalize(raw: { routing?: unknown; ownerUserId?: unknown; trustMode?: unknown; pickedUserIds?: unknown }): SlackRoutingState {
    const fallback = this.defaults();
    const routing = this.parseObject(raw.routing);
    const teammate = this.parseObject(routing.teammateDms);
    const owner = this.parseObject(routing.ownerDms);
    const channels = Array.isArray(routing.channels) ? routing.channels.map(item => this.normalizeRule(item)).filter((rule): rule is SlackChannelRule => !!rule) : [];

    return {
      routing: {
        channels,
        teammateDms: {
          agentId: this.text(teammate.agentId),
          notify:  this.oneOf(teammate.notify, SlackRoutingConfig.DM_NOTIFY, fallback.routing.teammateDms.notify),
        },
        ownerDms:           { agentId: this.text(owner.agentId) },
        askWhenRepoUnclear: typeof routing.askWhenRepoUnclear === 'boolean' ? routing.askWhenRepoUnclear : fallback.routing.askWhenRepoUnclear,
      },
      ownerUserId:   this.text(raw.ownerUserId),
      trustMode:     this.oneOf(raw.trustMode, SlackRoutingConfig.TRUST_MODES, fallback.trustMode),
      pickedUserIds: this.parseList(raw.pickedUserIds),
    };
  }

  normalizeRule(raw: unknown): SlackChannelRule | null {
    const item = this.parseObject(raw);
    const channelId = this.text(item.channelId);
    if (!channelId) return null;
    const rule: SlackChannelRule = {
      channelId,
      agentId:   this.text(item.agentId),
      replyWhen: this.oneOf(item.replyWhen, SlackRoutingConfig.REPLY_WHEN, 'mentions_only'),
    };
    const channelName = this.text(item.channelName).replace(/^#/, '');
    const repo = this.text(item.repo);
    const stagingUrl = this.text(item.stagingUrl);
    if (channelName) rule.channelName = channelName;
    if (repo) rule.repo = repo;
    if (stagingUrl) rule.stagingUrl = stagingUrl;
    return rule;
  }

  /** Plain-language problems that stop a save. */
  validate(state: SlackRoutingState): string[] {
    const errors: string[] = [];
    const seen = new Set<string>();
    state.routing.channels.forEach((rule) => {
      const label = rule.channelName ? `#${ rule.channelName }` : rule.channelId || 'A channel';
      if (!rule.channelId.trim()) errors.push('Pick a channel for every watched-channel row.');
      else if (seen.has(rule.channelId)) errors.push(`${ label } is listed twice.`);
      seen.add(rule.channelId);
      if (rule.repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(rule.repo)) errors.push(`${ label }: repo must look like owner/name.`);
      if (rule.stagingUrl && !/^https?:\/\/\S+$/i.test(rule.stagingUrl)) errors.push(`${ label }: staging link must start with https://.`);
    });
    if (state.trustMode === 'picked_users' && !state.pickedUserIds.length) errors.push('Pick at least one person who can give it work.');
    return [...new Set(errors)];
  }

  /** The `channels.slack.routing` value to store: trimmed, empty optionals dropped. */
  toStoredRouting(state: SlackRoutingState): SlackRoutingRules {
    return {
      channels:           state.routing.channels.map(rule => this.normalizeRule(rule)).filter((rule): rule is SlackChannelRule => !!rule),
      teammateDms:        { agentId: state.routing.teammateDms.agentId.trim(), notify: state.routing.teammateDms.notify },
      ownerDms:           { agentId: state.routing.ownerDms.agentId.trim() },
      askWhenRepoUnclear: state.routing.askWhenRepoUnclear,
    };
  }

  private parseObject(value: unknown): Record<string, any> {
    if (typeof value === 'string') {
      try { return this.parseObject(JSON.parse(value)) } catch { return {} }
    }
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
  }

  private parseList(value: unknown): string[] {
    if (typeof value === 'string') {
      try { return this.parseList(JSON.parse(value)) } catch { return value.split(',').map(item => item.trim()).filter(Boolean) }
    }
    return Array.isArray(value) ? [...new Set(value.map(item => this.text(item)).filter(Boolean))] : [];
  }

  private text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
  }

  private oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
    return allowed.includes(value as T) ? value as T : fallback;
  }
}
