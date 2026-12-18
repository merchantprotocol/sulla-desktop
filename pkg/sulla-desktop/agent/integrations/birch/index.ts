// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

import { birchTeardownRegistry, type BirchTeardownRegistry } from '../oauth/birchTeardownRegistry';
import { BirchMcpClient } from './BirchMcpClient';

export {
  BirchError,
  BirchAuthError,
  BirchSessionExpiredError,
  BirchUpstreamError,
  BirchValidationError,
  BirchErrorSanitizer,
  type BirchErrorOptions,
  type BirchErrorSanitizerOptions,
} from './BirchErrorSanitizer';

export {
  BirchSseParser,
  type BirchJsonRpcId,
  type BirchJsonRpcErrorPayload,
  type BirchJsonRpcResponse,
  type BirchSseParseOptions,
} from './BirchSseParser';

export {
  BirchAccountResolver,
  type BirchIntegrationAccountPort,
  type BirchAccountSummary,
  type BirchListAccountsResult,
  type BirchResolvedAccount,
} from './BirchAccountResolver';

export {
  BirchRetryPolicy,
  type BirchRetryPolicyOptions,
  type BirchRetryDecisionInput,
  type BirchRetryDecision,
} from './BirchRetryPolicy';

export {
  BirchSessionStore,
  type BirchMcpTool,
  type BirchMcpToolAnnotations,
  type BirchSessionStoreOptions,
  type BirchAccountSessionEntry,
  type BirchSessionSnapshot,
} from './BirchSessionStore';

export {
  BirchAuthTransport,
  type BirchBrokerPort,
  type BirchOAuthRefreshPort,
  type BirchAuthTransportOptions,
  type BirchTransportRequest,
} from './BirchAuthTransport';

export {
  BirchMcpClient,
  type BirchStatusResult,
  type BirchListToolsOptions,
  type BirchListToolsResult,
  type BirchCallToolOptions,
  type BirchCallToolResult,
  type BirchMcpClientDependencies,
} from './BirchMcpClient';

/**
 * Thin OOP composition root owning the shared BirchMcpClient lifecycle and
 * disconnect teardown registration against birchTeardownRegistry.
 */
export class BirchClientRegistry {
  private client: BirchMcpClient | null = null;
  private unsubscribeTeardown: (() => void) | null = null;

  constructor(
    private readonly clientFactory: () => BirchMcpClient = () => new BirchMcpClient(),
    teardownRegistry: Pick<BirchTeardownRegistry, 'register'> | null = birchTeardownRegistry,
  ) {
    if (teardownRegistry) {
      this.unsubscribeTeardown = teardownRegistry.register((accountId) => this.teardownAccount(accountId));
    }
  }

  getClient(): BirchMcpClient {
    if (!this.client) {
      this.client = this.clientFactory();
    }
    return this.client;
  }

  async teardownAccount(accountId: string): Promise<void> {
    if (!this.client) return;
    await this.client.teardownAccount(accountId);
  }

  reset(): void {
    this.client = null;
  }

  dispose(): void {
    if (this.unsubscribeTeardown) {
      this.unsubscribeTeardown();
      this.unsubscribeTeardown = null;
    }
    this.client = null;
  }
}

export const birchClientRegistry = new BirchClientRegistry();
