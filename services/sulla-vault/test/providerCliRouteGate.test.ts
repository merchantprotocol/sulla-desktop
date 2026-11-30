// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { describe, expect, it } from 'vitest';

import type { VaultConfig } from '../src/config.js';
import { VaultApplication } from '../src/app.js';
import { LocalVaultError } from '../src/localAuthority/LocalVaultError.js';
import type { Database } from '../src/db.js';
import type { LocalVaultAuthority } from '../src/localAuthority.js';
import type { ProviderCliCapabilityService } from '../src/localAuthority/ProviderCliCapabilityService.js';

const config: VaultConfig = {
  mode: 'desktop',
  port: 8787,
  databaseUrl: 'postgres://synthetic.test/vault',
  extensionOrigins: [],
};

class RejectingProviderCliCapabilities {
  assertDesktopIdentity(): never {
    throw new LocalVaultError('invalid_service_identity', 401, 'Desktop service identity is invalid');
  }

  authorizeCapability(): never {
    throw new LocalVaultError('invalid_provider_cli_capability', 401, 'Provider CLI capability is invalid');
  }
}

class ProviderCliRouteGateHarness {
  private readonly server: Server;

  constructor(testOnlyEnableProviderCliRoutes = false) {
    const repositories = {
      database: {},
      filesCloudEscrow: {},
      filesKeyBundles: {},
      humanActivity: {},
      cloudSync: {},
    };
    const localAuthority = {
      providerCliCapabilities: new RejectingProviderCliCapabilities() as unknown as ProviderCliCapabilityService,
      vaultRepositories: repositories,
    } as unknown as LocalVaultAuthority;
    const app = new VaultApplication({} as Database, config, {
      localAuthority,
      testOnlyEnableProviderCliRoutes,
    }).build();
    this.server = createServer(app);
  }

  async post(path: string): Promise<Response> {
    if (!this.server.listening) {
      await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    }
    const address = this.server.address() as AddressInfo;
    return fetch(`http://127.0.0.1:${ address.port }${ path }`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
  }

  async close(): Promise<void> {
    if (!this.server.listening) return;
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }
}

describe('VaultApplication provider CLI route gate', () => {
  it('keeps direct provider routes unavailable in the normal app composition', async() => {
    // risk: production route exposure — direct provider routes must not be mounted by normal production composition.
    const harness = new ProviderCliRouteGateHarness();
    try {
      const response = await harness.post('/v1/provider-cli/openai/v1/responses');
      expect(response.status).toBe(404);
      const leaseResponse = await harness.post('/v1/desktop/provider-cli/leases');
      expect(leaseResponse.status).toBe(404);
    } finally {
      await harness.close();
    }
  });

  it('mounts direct provider routes only when the synthetic harness opts in', async() => {
    // risk: production route exposure — the test-only composition opt-in must retain coverage of the synthetic path.
    const harness = new ProviderCliRouteGateHarness(true);
    try {
      const response = await harness.post('/v1/provider-cli/openai/v1/responses');
      expect(response.status).toBe(401);
      const leaseResponse = await harness.post('/v1/desktop/provider-cli/leases');
      expect(leaseResponse.status).toBe(401);
    } finally {
      await harness.close();
    }
  });
});
