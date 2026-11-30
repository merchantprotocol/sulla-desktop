// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  TestVaultInstance,
  type SyntheticCredentialProvisioner,
  type SyntheticServiceIdentities,
} from '../scripts/load/TestVaultInstance.js';

const identities: SyntheticServiceIdentities = {
  broker: 'synthetic-broker-token',
  control: 'synthetic-control-token',
  approval: 'synthetic-approval-token',
  files: 'synthetic-files-token',
  bootstrap: 'synthetic-bootstrap-token',
};

class SyntheticCredentialSetup implements SyntheticCredentialProvisioner {
  closed = false;

  async createUserAndCredential(_identities: SyntheticServiceIdentities): Promise<{ principalId: string; capability: string }> {
    return { principalId: 'synthetic-principal', capability: 'synthetic-provider-cli-capability' };
  }

  async close(): Promise<void> { this.closed = true; }
}

describe('TestVaultInstance synthetic credential wiring', () => {
  it('returns the capability minted by the setup API and closes the setup client', async() => {
    // risk: credential wiring — a dropped capability makes the synthetic CLI send an unusable credential.
    const setup = new SyntheticCredentialSetup();
    const vault = new TestVaultInstance({
      tempDir: '/tmp/synthetic-vault-test',
      vaultCertificatePath: '/tmp/synthetic-vault-cert.pem',
      vaultPrivateKeyPath: '/tmp/synthetic-vault-key.pem',
      vaultCertificatePem: Buffer.from('synthetic certificate'),
      upstreamCertificatePath: '/tmp/synthetic-upstream-cert.pem',
      upstreamOrigin: 'https://127.0.0.1:40136',
      identities,
    }, () => setup);

    try {
      await expect(vault.provisionSyntheticCredential()).resolves.toEqual({
        principalId: 'synthetic-principal',
        capability: 'synthetic-provider-cli-capability',
      });
      expect(setup.closed).toBe(true);
    } finally {
      await vault.stop();
    }
  });
});
