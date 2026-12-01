// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { loadConfig } from '../src/config.js';
import { ProcessGuard, type ProcessGuardOptions } from '../src/ProcessGuard.js';
import { StartupFailureReporter, type StartupFailureStage } from '../src/StartupFailureReporter.js';

const failureCases = [
  { stage: 'config', error: new Error('invalid config'), code: 'VAULT_START_CONFIG_INVALID', message: 'Vault startup configuration is invalid.' },
  { stage: 'database', error: new Error('connect failed: postgres://synthetic:synthetic-password@db/vault'), code: 'VAULT_START_DB_UNREACHABLE', message: 'Vault startup could not reach its database.' },
  { stage: 'migrations', error: new Error('migration SQL failed'), code: 'VAULT_START_MIGRATION_FAILED', message: 'Vault database migrations failed.' },
  { stage: 'key-material', error: new Error('missing TLS key'), code: 'VAULT_START_KEY_MATERIAL', message: 'Vault startup key material is missing or invalid.' },
  { stage: 'listen', error: Object.assign(new Error('listen EADDRINUSE 0.0.0.0:8787'), { code: 'EADDRINUSE' }), code: 'VAULT_START_PORT_IN_USE', message: 'Vault startup could not bind its configured port.' },
  { stage: 'startup', error: new Error('unexpected startup failure'), code: 'VAULT_START_UNCAUGHT', message: 'Vault startup failed unexpectedly.' },
] as const satisfies ReadonlyArray<{
  stage: StartupFailureStage;
  error: Error;
  code: string;
  message: string;
}>;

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
    expect(lines[0]).not.toContain(error.message);
    expect(exitCodes).toEqual([1]);
  });

  it('routes an uncaught process exception through the safe reporter', () => {
    // risk: secrets/availability — uncaught exceptions must not fall back to raw stack logging or a zero exit.
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const lines: string[] = [];
    const exitCodes: number[] = [];
    const host = {
      on: (event: string, listener: (...args: unknown[]) => void) => { listeners.set(event, listener); },
      once: () => undefined,
      exit: (code: number) => { exitCodes.push(code); return undefined as never; },
    } as unknown as NonNullable<ProcessGuardOptions['host']>;
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });
    new ProcessGuard({
      name: 'sulla-vault-test',
      host,
      onFatal: (_reason, error) => reporter.report(error, 'startup'),
    }).catchCrashes();

    listeners.get('uncaughtException')?.(new Error('synthetic-secret-must-not-appear'));

    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_UNCAUGHT', stage: 'startup' });
    expect(lines[0]).not.toContain('synthetic-secret-must-not-appear');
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

    let configError: unknown;
    try { loadConfig(); } catch (error) { configError = error; }
    expect(configError).toBeInstanceOf(SyntaxError);
    reporter.report(configError, 'config');

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(marker);
    expect(lines[0]).not.toContain('synthetic-password');
    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_CONFIG_INVALID', stage: 'config' });
  });

  it('classifies an invalid port as configuration failure before listen', () => {
    // risk: availability — invalid startup ports must fail fast with a configuration code, not an uncaught socket error.
    vi.stubEnv('SULLA_VAULT_MODE', 'desktop');
    vi.stubEnv('SULLA_VAULT_DATABASE_URL', 'postgres://synthetic:synthetic-password@127.0.0.1/vault');
    vi.stubEnv('SULLA_VAULT_PORT', 'not-a-port');
    const lines: string[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });
    let configError: unknown;

    try { loadConfig(); } catch (error) { configError = error; }
    expect(configError).toBeInstanceOf(Error);
    reporter.report(configError, 'config');

    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_CONFIG_INVALID', stage: 'config' });
    expect(lines[0]).not.toContain('synthetic-password');
  });
});
