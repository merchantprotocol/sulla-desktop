// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CapabilityTokenError, CapabilityTokenService } from './capability.js';

const key = new Uint8Array(32).fill(7);
const keyProvider = { getSigningKey: () => key };
const idGenerator = { generate: () => 'capability-kat-001' };

const service = (now: { value: number }, issuer = 'sulla-cloud') => new CapabilityTokenService(
  keyProvider,
  { nowSeconds: () => now.value },
  {
    issuer,
    allowedAudiences: ['sulla-tools', 'sulla-cloud-plugin'],
    expectedAudience: 'sulla-cloud-plugin',
    clockToleranceSeconds: 0,
    idGenerator,
  },
);

describe('Cloud plugin capability tokens', () => {
  // Story: Jonathon can authorize a Cloud plugin with a shared capability token so Workers and Desktop enforce the same trust boundary
  // Asked: 2026-12-23 · Source: cloud-plugin-memory ACCEPTANCE.md C5
  // Catches: tokens that cannot round-trip through the Worker-portable shared service
  it('issues and verifies a Cloud-plugin capability', async () => {
    const now = { value: 1_800_000_000 };
    const tokens = service(now);
    const token = await tokens.issue({ sub: 'synthetic-user', scopes: ['memory/read'], expiresInSeconds: 60 });

    await expect(tokens.verify(token, { requiredScopes: ['memory/read'] })).resolves.toMatchObject({
      iss: 'sulla-cloud',
      aud: 'sulla-cloud-plugin',
      sub: 'synthetic-user',
      scopes: ['memory/read'],
      jti: 'capability-kat-001',
    });
  });

  // Story: Jonathon's Cloud plugin rejects forged or stale authority instead of exposing memory outside the granted boundary
  // Asked: 2026-12-23 · Source: cloud-plugin-memory ACCEPTANCE.md C5
  // Catches: acceptance of tampered, expired, wrong-audience, wrong-issuer, or wrong-scope tokens
  it.each([
    ['tampered', async () => {
      const now = { value: 1_800_000_000 };
      const tokens = service(now);
      const issued = await tokens.issue({ sub: 'synthetic-user', scopes: ['memory/read'] });
      const final = issued.at(-1) === 'A' ? 'B' : 'A';
      return tokens.verify(`${issued.slice(0, -1)}${final}`);
    }, 'invalid'],
    ['expired', async () => {
      const now = { value: 1_800_000_000 };
      const tokens = service(now);
      const issued = await tokens.issue({ sub: 'synthetic-user', scopes: ['memory/read'], expiresInSeconds: 1 });
      now.value += 62;
      return tokens.verify(issued);
    }, 'expired'],
    ['wrong audience', async () => {
      const now = { value: 1_800_000_000 };
      const tokens = service(now);
      const issued = await tokens.issue({ aud: 'sulla-tools', sub: 'synthetic-user', scopes: ['memory/read'] });
      return tokens.verify(issued);
    }, 'audience'],
    ['wrong issuer', async () => {
      const now = { value: 1_800_000_000 };
      const issued = await service(now, 'untrusted-issuer').issue({ sub: 'synthetic-user', scopes: ['memory/read'] });
      return service(now).verify(issued);
    }, 'malformed'],
    ['wrong scope', async () => {
      const now = { value: 1_800_000_000 };
      const tokens = service(now);
      const issued = await tokens.issue({ sub: 'synthetic-user', scopes: ['files/read'] });
      return tokens.verify(issued, { requiredScopes: ['memory/read'] });
    }, 'scope'],
  ] as const)('rejects a %s token', async (_case, verify, code) => {
    await expect(verify()).rejects.toMatchObject({ code } satisfies Partial<CapabilityTokenError>);
  });
});
