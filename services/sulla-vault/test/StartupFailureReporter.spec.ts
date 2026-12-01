// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config.js';
import { StartupFailureReporter, type StartupFailureStage } from '../src/StartupFailureReporter.js';

const failureCases: Array<{
  stage: StartupFailureStage;
  error: Error;
  code: string;
  message: string;
}> = [
  { stage: 'config', error: new Error('invalid config'), code: 'VAULT_START_CONFIG_INVALID', message: 'Vault startup configuration is invalid.' },
  { stage: 'database', error: new Error('connect ECONNREFUSED'), code: 'VAULT_START_DB_UNREACHABLE', message: 'Vault startup could not reach its database.' },
  { stage: 'migrations', error: new Error('migration SQL failed'), code: 'VAULT_START_MIGRATION_FAILED', message: 'Vault database migrations failed.' },
  { stage: 'key-material', error: new Error('missing TLS key'), code: 'VAULT_START_KEY_MATERIAL', message: 'Vault startup key material is missing or invalid.' },
  { stage: 'listen', error: Object.assign(new Error('listen EADDRINUSE 0.0.0.0:8787'), { code: 'EADDRINUSE' }), code: 'VAULT_START_PORT_IN_USE', message: 'Vault startup could not bind its configured port.' },
  { stage: 'startup', error: new Error('unexpected startup failure'), code: 'VAULT_START_UNCAUGHT', message: 'Vault startup failed unexpectedly.' },
];

afterEach(() => vi.unstubAllEnvs());

describe('StartupFailureReporter', () => {
  it.each(failureCases)('emits one safe fatal line and exits non-zero for $stage failures', ({ stage, error, code, message }) => {
    // risk: availability/security — fatal startup failures must be visible to Docker without logging secret-bearing errors.
    const lines: string[] = [];
    const exitCodes: number[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: code => exitCodes.push(code) });

    reporter.report(error, stage);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ level: 'fatal', code, message, stage });
    expect(exitCodes).toEqual([1]);
  });

  it('redacts a synthetic secret from an actual config parse failure', () => {
    // risk: secrets — malformed configuration must never echo its contents to Docker logs.
    const marker = 'synthetic-fake-key-DO-NOT-LOG';
    vi.stubEnv('SULLA_VAULT_MODE', 'desktop');
    vi.stubEnv('SULLA_VAULT_DATABASE_URL', 'postgres://synthetic:synthetic-password@127.0.0.1/vault');
    vi.stubEnv('SULLA_VAULT_DESKTOP_ENCRYPTED_PRIVATE_KEY', `{"privateKey":"${ marker }"`);
    const lines: string[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });

    try {
      loadConfig();
      throw new Error('expected malformed config to be rejected');
    } catch (error) {
      reporter.report(error, 'config');
    }

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(marker);
    expect(lines[0]).not.toContain('synthetic-password');
    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_CONFIG_INVALID', stage: 'config' });
  });
});
