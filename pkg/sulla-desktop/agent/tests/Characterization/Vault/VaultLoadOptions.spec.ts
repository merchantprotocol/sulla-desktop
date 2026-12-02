// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { LoadOptionsParser } from '../../../../../../services/sulla-vault/scripts/load/LoadOptions.js';
import { MachineCapacityGuard } from '../../../../../../services/sulla-vault/scripts/load/TestAssets.js';

describe('bounded vault load options', () => {
  it('rejects a concurrency value above the hard connection cap before creating resources', () => {
    // risk: resource exhaustion — user input must never start more than 1,000 streams.
    expect(() => new LoadOptionsParser().parse(['--concurrency', '1001']))
      .toThrow('--concurrency must be between 1 and 1000');
  });

  it('rejects concurrency and body-size combinations above the in-flight memory budget', () => {
    // risk: memory exhaustion — the 1,000-connection hard cap cannot be multiplied by a 350 KB body unchecked.
    expect(() => new LoadOptionsParser().parse(['--concurrency', '1000', '--body-kb', '350']))
      .toThrow('in-flight body budget');
  });

  it('rejects a soak or request body above its configured bound', () => {
    // risk: resource exhaustion — duration and body size are bounded independently of concurrency.
    const parser = new LoadOptionsParser();
    expect(() => parser.parse(['--duration', '301'])).toThrow('--duration must be between 0 and 300');
    expect(() => parser.parse(['--body-kb', '1025'])).toThrow('--body-kb must be between 1 and 1024');
  });

  it('does not bypass a low MemAvailable result through the free-memory fallback', async() => {
    // risk: resource exhaustion — a low /proc reading must stop the load run even if a fallback looks larger.
    const guard = new MachineCapacityGuard(async() => 'MemTotal: 16384000 kB\nMemAvailable: 4194303 kB\n');
    await expect(guard.check()).rejects.toThrow('only 4095 MiB is available (4 GiB required)');
  });

  it('passes repeatable Vault env overrides through but refuses protected database, token, TLS and mode settings', () => {
    // risk: security — a passthrough env flag must not let a load run repoint the Vault at another database or swap its identity.
    const parser = new LoadOptionsParser();
    const options = parser.parse(['--vault-env', 'SULLA_VAULT_ADMISSION_MAX_INFLIGHT=8', '--vault-env=EXTRA_FLAG=a=b']);
    expect(options.vaultEnv).toEqual({ SULLA_VAULT_ADMISSION_MAX_INFLIGHT: '8', EXTRA_FLAG: 'a=b' });
    for (const key of ['SULLA_VAULT_DATABASE_URL', 'SULLA_VAULT_ADMIN_DATABASE_URL', 'SULLA_VAULT_BROKER_TOKEN', 'SULLA_VAULT_TLS_CERT', 'SULLA_VAULT_MODE', 'NODE_OPTIONS', 'NODE_EXTRA_CA_CERTS', 'LOADTEST_SYNTHETIC_UPSTREAM']) {
      expect(() => parser.parse(['--vault-env', `${ key }=x`])).toThrow(`cannot override protected setting ${ key }`);
    }
    expect(() => parser.parse(['--vault-env', 'lower=x'])).toThrow('uppercase environment variable name');
  });

  it('only runs image-backed charters against a pinned sulla-vault image with a safe container name prefix', () => {
    // risk: data safety — a floating tag or unprefixed run could hit a mutable image or collide with someone else's containers.
    const parser = new LoadOptionsParser();
    const sha = '3d8725dbe68f8e629f81bad04f9747d00a3d0bfc';
    expect(parser.parse(['--image', `ghcr.io/merchantprotocol/sulla-vault:sha-${ sha }`, '--name-prefix', 'vcp2-smoke-job1']))
      .toMatchObject({ expectedCommitSha: sha, namePrefix: 'vcp2-smoke-job1', bodySizesKb: [20, 350], repeats: 3, cancelCount: 100, normalBusyConcurrency: 30 });
    expect(() => parser.parse(['--image', 'ghcr.io/merchantprotocol/sulla-vault:latest', '--name-prefix', 'vcp2-x1'])).toThrow('pinned');
    expect(() => parser.parse(['--image', `ghcr.io/merchantprotocol/sulla-vault:sha-${ sha }`])).toThrow('--name-prefix is required');
    expect(() => parser.parse(['--image', `ghcr.io/merchantprotocol/sulla-vault:sha-${ sha }`, '--name-prefix', 'bad name'])).toThrow('safe Docker name prefix');
  });
});
