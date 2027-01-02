// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type SlackWebApiEncodingMode = 'form' | 'json';

export class SlackWebApiEncodingPolicy {
  private static readonly JSON_METHODS: ReadonlySet<string> = new Set([
    'chat.postMessage',
    'chat.update',
    'chat.unfurl',
    'chat.postEphemeral',
    'chat.scheduleMessage',
    'chat.delete',
    'reactions.add',
    'reactions.remove',
    'conversations.join',
    'conversations.create',
    'conversations.invite',
    'conversations.open',
    'conversations.setTopic',
    'pins.add',
    'pins.remove',
    'bookmarks.add',
    'bookmarks.edit',
    'bookmarks.remove',
    'files.delete',
    'usergroups.create',
    'usergroups.update',
    'users.setPresence',
    'canvases.sections.lookup',
    'canvases.create',
    'canvases.edit',
    'lists.items.list',
    'slackLists.items.list',
    'slackLists.items.create',
    'slackLists.items.update',
    'slackLists.items.delete',
    'views.open',
    'views.publish',
    'views.push',
    'views.update',
  ]);

  public validateMethod(method: string): string {
    if (typeof method !== 'string') {
      throw new Error('Slack Web API method must not be empty');
    }
    const normalized = method.trim();
    if (!normalized) throw new Error('Slack Web API method must not be empty');
    if (
      normalized.includes('..') ||
      normalized.startsWith('.') ||
      normalized.endsWith('.') ||
      !/^[A-Za-z0-9._-]+$/.test(normalized)
    ) {
      throw new Error(`Invalid Slack Web API method: ${ normalized }`);
    }
    return normalized;
  }

  public resolve(method: string): SlackWebApiEncodingMode {
    const normalized = this.validateMethod(method);
    return SlackWebApiEncodingPolicy.JSON_METHODS.has(normalized) ? 'json' : 'form';
  }
}
