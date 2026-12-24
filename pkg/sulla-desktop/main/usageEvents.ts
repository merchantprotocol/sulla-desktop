// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IpcController, IpcRegistrar } from './ipc/IpcController';
import { AGENT_THREAD_TOKEN_USAGE_CHANNEL } from '@pkg/shared/agentThreadTokenUsage';
import type { AgentThreadTokenUsageSummary } from '@pkg/shared/agentThreadTokenUsage';

export interface UsageEventsDependencies {
  summary(hours: number | undefined, profileId: string): Promise<unknown>;
  /** Optional: when bound, also serves usage:insights. */
  insights?(hours: number | undefined, profileId: string): Promise<unknown>;
  agentThreadSummary(threadId: string): Promise<AgentThreadTokenUsageSummary>;
  /** The signed-in contractor id; throws on local/offline installs. */
  activeContractorId(): Promise<string>;
}

/** usage:summary — provider usage; usage:insights — "Where tokens went" for the active (or given) profile. */
export class UsageIpcController implements IpcController {
  constructor(private readonly ipc: IpcRegistrar, private readonly deps: UsageEventsDependencies) {}

  register(): void {
    this.ipc.handle('usage:summary', async(_event: unknown, options?: { hours?: number; profileId?: string }) =>
      this.deps.summary(options?.hours, await this.profileId(options?.profileId)));
    const insights = this.deps.insights?.bind(this.deps);
    if (insights) {
      this.ipc.handle('usage:insights', async(_event: unknown, options?: { hours?: number; profileId?: string }) =>
        insights(options?.hours, await this.profileId(options?.profileId)));
    }
    this.ipc.handle(AGENT_THREAD_TOKEN_USAGE_CHANNEL, async(_event: unknown, threadId: string) =>
      this.deps.agentThreadSummary(threadId));
  }

  private async profileId(requested?: string): Promise<string> {
    let profileId = requested?.trim();
    if (!profileId) {
      try {
        profileId = (await this.deps.activeContractorId()).trim();
      } catch { /* local/offline installs use the default profile */ }
    }

    return profileId || 'default';
  }
}
