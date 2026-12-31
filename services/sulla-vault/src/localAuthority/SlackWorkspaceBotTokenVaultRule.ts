// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { LocalVaultError } from './LocalVaultError.js';

export interface SlackBotTokenSource {
  read(accountId: string): Promise<string | undefined>;
}

/** Vault-only rule for the bot token Cloud uses to prove Slack workspace ownership. */
export class SlackWorkspaceBotTokenVaultRule {
  static readonly HEADER = 'X-Sulla-Slack-Bot-Token';

  constructor(
    private readonly tokens: SlackBotTokenSource,
    private readonly cloudOrigin: string,
  ) {}

  async inject(input: { method: string; url: string; accountId?: string }, headers: Record<string, string>): Promise<boolean> {
    for (const name of Object.keys(headers)) {
      if (name.toLowerCase() === SlackWorkspaceBotTokenVaultRule.HEADER.toLowerCase()) delete headers[name];
    }
    if (!input.accountId) return false;
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(input.accountId)) {
      throw new LocalVaultError('invalid_operation', 400, 'Slack credential account is invalid');
    }
    let target: URL;
    try { target = new URL(input.url); }
    catch { throw new LocalVaultError('invalid_operation', 400, 'Slack registration target is invalid'); }
    if (input.method.trim().toUpperCase() !== 'POST' || target.protocol !== 'https:' ||
        target.origin !== this.cloudOrigin || target.pathname !== '/slack/workspaces') {
      throw new LocalVaultError('destination_denied', 403, 'Slack bot token is restricted to Cloud workspace registration');
    }
    const token = await this.tokens.read(input.accountId);
    if (typeof token !== 'string' || !token.trim()) return false;
    headers[SlackWorkspaceBotTokenVaultRule.HEADER] = token.trim();
    return true;
  }
}
