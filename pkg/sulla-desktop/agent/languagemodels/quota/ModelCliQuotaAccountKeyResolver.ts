// SPDX-License-Identifier: GPL-2.0-or-later

import type { BaseThreadState } from '../../nodes/Graph';

/** Resolves only opaque provider account ids; credentials are never returned to callers. */
export class ModelCliQuotaAccountKeyResolver {
  async resolve(providerId: string, state?: unknown): Promise<string | undefined> {
    const provider = providerId.trim().toLowerCase();
    const routedAccount = this.routedAccount(provider, state);
    if (routedAccount) return routedAccount;

    try {
      if (provider === 'codex') {
        const { getIntegrationService } = await import('../../services/IntegrationService');
        return this.safeAccount(await getIntegrationService().getActiveAccountId('codex'));
      }
      if (provider === 'claude-code') {
        const { claudeCredentialResolver } = await import('../credentials/ClaudeCredentialResolver');
        const metadata = this.metadata(state);
        const result = await claudeCredentialResolver.resolve({
          execution: false,
          ...(typeof metadata?.threadId === 'string' ? { conversationId: metadata.threadId } : {}),
          ...(state && typeof state === 'object' ? { state: state as BaseThreadState } : {}),
        });
        return this.safeAccount(result.accountId);
      }
      if (provider === 'antigravity') {
        const { antigravityProfileAccountId } = await import('../antigravityProfile');
        return this.safeAccount(await antigravityProfileAccountId());
      }
    } catch {
      // An unreadable identity falls back to a provider-wide gate, never to a run with an unknown account.
    }
    return undefined;
  }

  private routedAccount(provider: string, state?: unknown): string | undefined {
    const connections = this.metadata(state)?.workerModelRoute?.connections;
    if (!connections || typeof connections !== 'object') return undefined;
    const entries = Object.entries(connections);
    const match = entries.find(([key]) => key.trim().toLowerCase() === provider)?.[1];
    return this.safeAccount(match);
  }

  private metadata(state?: unknown): {
    threadId?: unknown;
    workerModelRoute?: { connections?: Record<string, unknown> };
  } | undefined {
    if (!state || typeof state !== 'object') return undefined;
    const metadata = (state as { metadata?: unknown }).metadata;
    return metadata && typeof metadata === 'object'
      ? metadata as { threadId?: unknown; workerModelRoute?: { connections?: Record<string, unknown> } }
      : undefined;
  }

  private safeAccount(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 512 ? value.trim() : undefined;
  }
}
