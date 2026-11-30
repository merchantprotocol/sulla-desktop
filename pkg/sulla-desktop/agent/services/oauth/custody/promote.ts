// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PendingCredential } from '@pkg/main/firstRun/pendingCredentials';
import { VaultUnreachable } from '@pkg/agent/languagemodels/failures';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker';
import type { BrokerIntegrationAccountImportRequest } from '@pkg/vault-broker';

interface VaultCredentialImporter {
  importIntegrationAccount(integrationId: string, input: BrokerIntegrationAccountImportRequest): Promise<unknown>;
}

export interface VaultCredentialImporterProvider {
  getConfiguredApprovalClient(): VaultCredentialImporter | null;
}

/** Owns the only first-run credential handoff from Desktop memory into vault custody. */
export class MemoryCredentialVaultPromoter {
  constructor(
    private readonly brokers: VaultCredentialImporterProvider = configuredVaultBrokerProvider,
  ) {}

  /** The credential values go only to the trusted vault import endpoint, never to a provider or CLI. */
  async promote(entry: PendingCredential): Promise<void> {
    const client = this.brokers.getConfiguredApprovalClient();
    if (!client) throw new VaultUnreachable('vault', { cause: new Error('Desktop vault session service is unavailable') });
    await client.importIntegrationAccount(entry.integrationId, {
      accountId: entry.accountId,
      label: entry.values.account_label,
      values: entry.values,
      active: entry.activate !== false,
      connected: entry.activate !== false,
    });
  }
}

/** Compatibility entry point for the existing first-run flush coordinator. */
export async function promoteMemoryCredentialToVault(entry: PendingCredential): Promise<void> {
  await new MemoryCredentialVaultPromoter().promote(entry);
}
