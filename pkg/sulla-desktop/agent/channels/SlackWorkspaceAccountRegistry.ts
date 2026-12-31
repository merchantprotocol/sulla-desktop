// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
/** Instance-scoped Slack team-to-account mapping, populated by workspace registration. */
export class SlackWorkspaceAccountRegistry {
  private readonly accountsByTeam = new Map<string, string>();
  private readonly botIdsByTeam = new Map<string, string>();
  private readonly botUserIdsByTeam = new Map<string, string>();
  register(teamId: string, accountId: string, botUserId?: string, botId?: string): void {
    this.accountsByTeam.set(teamId, accountId);
    if (botUserId) this.botUserIdsByTeam.set(teamId, botUserId);
    if (botId) this.botIdsByTeam.set(teamId, botId);
  }
  resolve(teamId: string): string | undefined { return this.accountsByTeam.get(teamId); }
  mentionUserId(teamId: string): string | undefined { return this.botUserIdsByTeam.get(teamId); }
  botId(teamId: string): string | undefined { return this.botIdsByTeam.get(teamId); }
}
