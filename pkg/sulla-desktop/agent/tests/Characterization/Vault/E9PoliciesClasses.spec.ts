// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// E9 characterization of active integration helpers and the integration_definitions repository.
// Route-policy behavior is intentionally not asserted here after its broker gates were removed.
// risk: configuration correctness / data loss — see the per-test notes.

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { Database } from '../../../../../../services/sulla-vault/src/db';
import { EnterpriseGatewayPolicy } from '../../../../../../services/sulla-vault/src/gatewayPolicy';
import { MemorySyncKeyWrap } from '../../../../../../services/sulla-vault/src/memorySyncKeyWrap';
import { isNativeOAuthIntegration } from '../../../../../../services/sulla-vault/src/oauthPolicy';
import { TrustedIntegrationOrigins } from '../../../../../../services/sulla-vault/src/operationPolicy';
import { PostgresIntegrationDefinitionRepository } from '../../../../../../services/sulla-vault/src/repositories/PostgresIntegrationDefinitionRepository';
import * as legacyOperation from '../../Support/E9Legacy/operationPolicy.legacy';

/** pg-pool shaped adapter over PGlite (same shape the VaultPostgresRepositories spec uses). */
class EmbeddedDatabase {
  constructor(private readonly db: PGlite) {}

  async query<T>(sql: string, values?: unknown[]) {
    const r = await this.db.query<T>(sql, values) as { rows: T[]; affectedRows?: number };
    return { rows: r.rows, rowCount: r.rows.length > 0 ? r.rows.length : r.affectedRows ?? 0 };
  }

  asDatabase(): Database {
    return this as unknown as Database;
  }
}

const definitions: Record<string, unknown> = {
  stripe: {
    'stripe.v1-auth.yaml': 'api:\n  base_url: https://api.stripe.com/v1\nauth:\n  type: bearer\n',
  },
};

describe('E9 policies: TrustedIntegrationOrigins class', () => {
  it('returns trusted origins from the injected map as fresh copies', () => {
    const origins = new TrustedIntegrationOrigins({ demo: ['a.test'] });
    const copy = origins.originsFor('demo');
    copy.push('evil.test');
    expect(origins.originsFor('demo')).toEqual(['a.test']);
    expect(origins.originsFor('github')).toEqual([]);
    expect(new TrustedIntegrationOrigins().originsFor('github')).toEqual(legacyOperation.trustedOriginsForIntegration('github'));
  });
});

describe('native OAuth integration classification', () => {
  it('recognizes built-in sign-in integrations without treating inherited names as built-ins', () => {
    expect(isNativeOAuthIntegration('quickbooks')).toBe(true);
    expect(isNativeOAuthIntegration('google_drive')).toBe(true);
    expect(isNativeOAuthIntegration('constructor')).toBe(false);
    expect(isNativeOAuthIntegration('unlisted-provider')).toBe(false);
  });
});

describe('E9 policies: EnterpriseGatewayPolicy and MemorySyncKeyWrap classes', () => {
  it('EnterpriseGatewayPolicy parses the configured gateway origin for relay setup', () => { // risk: configuration correctness
    const policy = new EnterpriseGatewayPolicy();
    expect(policy.origin('https://gw.test/').href).toBe('https://gw.test/');
    expect(() => policy.origin('https://gw.test/path')).toThrow('destination_denied');
  });

  it('MemorySyncKeyWrap uses its injected crypto for the nonce and reproduces the recorded blob', async() => { // risk: data loss
    const deterministic = {
      subtle: globalThis.crypto.subtle,
      getRandomValues: <T extends ArrayBufferView | null>(array: T): T => {
        const view = array as unknown as Uint8Array;
        for (let i = 0; i < view.length; i++) view[i] = (0xa0 + i) & 0xff;
        return array;
      },
    } as unknown as ConstructorParameters<typeof MemorySyncKeyWrap>[0];
    const wrap = new MemorySyncKeyWrap(deterministic);
    const userKey = Uint8Array.from({ length: 32 }, (_, i) => i);
    const memoryKey = Uint8Array.from({ length: 32 }, (_, i) => 255 - i);
    const blob = await wrap.wrap(userKey, 'user-1', memoryKey);
    expect(blob).toBe('oKGio6SlpqeoqaqrGeaB0b4x+0eVk3In9IgxLp9CtPx5XauEe+jDYpxJlOH6RrlOTkLDNIHoGiqFklkR');
    expect(Buffer.from(await new MemorySyncKeyWrap().unwrap(userKey, 'user-1', blob))).toEqual(Buffer.from(memoryKey));
    await expect(new MemorySyncKeyWrap().unwrap(userKey, 'user-2', blob)).rejects.toThrow('memory_key_unwrap_failed');
  });
});

describe('E9 policies: PostgresIntegrationDefinitionRepository on PGlite', () => {
  const pglite = new PGlite();
  const database = new EmbeddedDatabase(pglite);

  beforeAll(async() => {
    await pglite.exec('CREATE TABLE integration_definitions (slug text PRIMARY KEY, files jsonb NOT NULL)');
    for (const [slug, files] of Object.entries(definitions)) {
      await pglite.query('INSERT INTO integration_definitions (slug, files) VALUES ($1, $2)', [slug, JSON.stringify(files)]);
    }
  });
  afterAll(() => pglite.close());

  it('returns the stored files for a slug and undefined for a missing one', async() => { // risk: data accuracy
    const repository = new PostgresIntegrationDefinitionRepository(database.asDatabase());
    await expect(repository.findFilesBySlug('stripe')).resolves.toEqual(definitions.stripe);
    await expect(repository.findFilesBySlug('missing')).resolves.toBeUndefined();
    await expect(repository.findFilesBySlug("stripe' OR '1'='1")).resolves.toBeUndefined();
  });

});
