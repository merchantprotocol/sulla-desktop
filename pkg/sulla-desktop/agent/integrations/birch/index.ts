// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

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
  BirchSessionStore,
  type BirchMcpTool,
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
  type BirchCallToolResult,
  type BirchMcpClientDependencies,
} from './BirchMcpClient';

/**
 * Thin OOP composition root owning the shared BirchMcpClient lifecycle.
 * Story 3 wires this registry into birchTeardownRegistry once Stories 1 & 2 merge.
 */
export class BirchClientRegistry {
  private client: BirchMcpClient | null = null;

  constructor(
    private readonly clientFactory: () => BirchMcpClient = () => new BirchMcpClient(),
  ) {}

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
}

export const birchClientRegistry = new BirchClientRegistry();
