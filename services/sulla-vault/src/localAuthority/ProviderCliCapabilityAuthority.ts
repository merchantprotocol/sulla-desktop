// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  ProviderCliCapabilityAuthority,
  ProviderCliWorkloadAssertionClaims,
  ProviderCliProvider,
  ProviderCliIntegration,
  ProviderCliAuthMode,
} from './ProviderCliCapabilityService.js';
import { ProviderCliWorkloadAssertionVerifier } from './ProviderCliWorkloadAssertion.js';
import type { LocalAuthorityHost } from './LocalAuthorityHost.js';
import { LocalVaultError } from './LocalVaultError.js';

/** Binds capability issuance to the unlocked owner and a connected account in that owner's vault. */
export class LocalProviderCliCapabilityAuthority implements ProviderCliCapabilityAuthority {
  private readonly workloadAssertions: ProviderCliWorkloadAssertionVerifier;

  constructor(
    private readonly host: LocalAuthorityHost,
    workloadAssertions?: ProviderCliWorkloadAssertionVerifier,
  ) {
    this.workloadAssertions = workloadAssertions ?? new ProviderCliWorkloadAssertionVerifier(host.config.approvalServiceToken);
  }

  requireDesktopIdentity(serviceId: string, token: string | undefined): void {
    this.host.requireDesktopIdentity(serviceId, token);
  }

  verifyDesktopWorkload(assertion: string | undefined): ProviderCliWorkloadAssertionClaims {
    return this.workloadAssertions.verify(assertion);
  }

  currentVaultIdentity(): { subjectId: string; generation: number } {
    return { subjectId: this.host.requireKeys().userId, generation: this.host.generation };
  }

  requireGeneration(generation: number): void {
    this.host.requireGeneration(generation);
  }

  async assertProviderAccountBinding(binding: {
    subjectId: string;
    provider: ProviderCliProvider;
    integrationId: ProviderCliIntegration;
    accountId: string;
    authMode: ProviderCliAuthMode;
  }): Promise<void> {
    const owner = this.host.requireKeys();
    const generation = this.host.generation;
    if (binding.subjectId !== owner.userId) throw this.denied();

    // Keep the service identity fallback aligned with loadConfig().
    const brokerServiceId = this.host.config.brokerServiceId ?? 'sulla-tools';
    const accounts = await this.host.parts.integrations.integrationMetadata(
      brokerServiceId,
      this.host.config.brokerServiceToken,
      binding.integrationId,
      binding.accountId,
    );
    this.host.requireGeneration(generation);
    const account = accounts.accounts.find(candidate => candidate.accountId === binding.accountId);
    if (!account?.connected) throw this.denied();
  }

  private denied(): LocalVaultError {
    return new LocalVaultError('provider_cli_lease_denied', 403, 'Provider CLI account is not authorized');
  }
}
