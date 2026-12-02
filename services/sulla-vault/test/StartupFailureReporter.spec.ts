// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { DesktopAccountBootstrapper } from '../src/auth/DesktopAccountBootstrapper.js';
import { VaultLoginVerifier } from '../src/auth/VaultLoginVerifier.js';
import { loadConfig } from '../src/config.js';
import type { VaultConfig } from '../src/config.js';
import { ProcessGuard, type ProcessGuardOptions } from '../src/ProcessGuard.js';
import { StartupFailureReporter, type StartupFailureStage } from '../src/StartupFailureReporter.js';
import type { PostgresDesktopAccountRepository } from '../src/repositories/PostgresDesktopAccountRepository.js';

const failureCases = [
  { stage: 'config', error: new Error('invalid config'), code: 'VAULT_START_CONFIG_INVALID', message: 'Vault startup configuration is invalid.', detail: { message: 'invalid config' } },
  { stage: 'database', error: new Error('connect failed: postgres://synthetic:synthetic-password@db/vault'), code: 'VAULT_START_DB_UNREACHABLE', message: 'Vault startup could not reach its database.' },
  { stage: 'migrations', error: new Error('migration SQL failed'), code: 'VAULT_START_MIGRATION_FAILED', message: 'Vault database migrations failed.' },
  { stage: 'key-material', error: new Error('missing TLS key'), code: 'VAULT_START_KEY_MATERIAL', message: 'Vault startup key material is missing or invalid.' },
  { stage: 'listen', error: Object.assign(new Error('listen EADDRINUSE 0.0.0.0:8787'), { code: 'EADDRINUSE' }), code: 'VAULT_START_PORT_IN_USE', message: 'Vault startup could not bind its configured port.', detail: { code: 'EADDRINUSE' } },
  { stage: 'startup', error: new Error('unexpected startup failure'), code: 'VAULT_START_UNCAUGHT', message: 'Vault startup failed unexpectedly.' },
] as const satisfies ReadonlyArray<{
  stage: StartupFailureStage;
  error: Error;
  code: string;
  message: string;
  detail?: Record<string, string>;
}>;

afterEach(() => vi.unstubAllEnvs());

describe('StartupFailureReporter', () => {
  it.each(failureCases)('emits one safe fatal line and exits non-zero for $stage failures', failureCase => {
    const { stage, error, code, message } = failureCase;
    const detail = 'detail' in failureCase ? failureCase.detail : undefined;
    // risk: availability/security — fatal startup failures must be visible to Docker without logging secret-bearing errors.
    const lines: string[] = [];
    const exitCodes: number[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: code => exitCodes.push(code) });

    reporter.report(error, stage);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toEqual({ level: 'fatal', code, message, stage, detail: detail ?? {} });
    if (stage !== 'config') expect(lines[0]).not.toContain(error.message);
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
      onFatal: (reason, error) => reporter.reportFatal(reason, error),
    }).catchCrashes();

    listeners.get('uncaughtException')?.(new Error('synthetic-secret-must-not-appear'));

    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_UNCAUGHT', stage: 'startup' });
    expect(lines[0]).not.toContain('synthetic-secret-must-not-appear');
    expect(exitCodes).toEqual([1]);
  });

  it('reports post-listen fatals with runtime diagnostics and no exception message', () => {
    // risk: availability — after listen succeeds, process crashes still need usable stacks without leaking messages.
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
      onFatal: (reason, error) => reporter.reportFatal(reason, error),
    }).catchCrashes();

    reporter.markStarted();
    const runtimeError = Object.assign(new TypeError('runtime-synthetic-secret'), {
      stack: 'TypeError: runtime-synthetic-secret\n    at VaultWorker.run (/vault/worker.js:12:3)\n    at processTicksAndRejections (node:internal/process/task_queues:95:5)',
    });
    listeners.get('uncaughtException')?.(runtimeError);

    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0])).toMatchObject({
      code: 'VAULT_RUNTIME_FATAL',
      reason: 'uncaught exception',
      errorName: 'TypeError',
      stack: ['at VaultWorker.run (/vault/worker.js:12:3)', 'at processTicksAndRejections (node:internal/process/task_queues:95:5)'],
    });
    expect(lines[0]).not.toContain('runtime-synthetic-secret');
    expect(lines[0]).not.toContain('VAULT_START_UNCAUGHT');
    expect(exitCodes).toEqual([1]);
  });

  it('redacts URL credentials and token-like values while preserving config error detail', () => {
    // risk: secrets — config diagnostics help identify bad settings without exposing credentials or tokens.
    const token = 'AbCdEf0123456789abcdefghijklmn==';
    const configError = new Error(`SULLA_VAULT_DATABASE_URL is invalid: postgres://user:SECRET@host/db, token=${ token }`);
    const lines: string[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });

    reporter.report(configError, 'config');

    const event = JSON.parse(lines[0]);
    expect(event).toMatchObject({ code: 'VAULT_START_CONFIG_INVALID', stage: 'config' });
    expect(event.detail.message).toContain('SULLA_VAULT_DATABASE_URL');
    expect(event.detail.message).toContain('postgres://[REDACTED]@host/db');
    expect(event.detail.message).not.toContain('SECRET');
    expect(event.detail.message).not.toContain(token);
    expect(event.detail.message).toContain('[REDACTED]');
  });

  it('emits database code and syscall without database error message values', () => {
    // risk: secrets — DB errors need a useful machine cause but must never serialize connection/message data.
    const dbError = Object.assign(new Error('password=synthetic-db-secret'), {
      code: 'ECONNREFUSED', errno: -111, syscall: 'connect',
    });
    const lines: string[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });

    reporter.report(dbError, 'database');

    expect(JSON.parse(lines[0])).toMatchObject({
      code: 'VAULT_START_DB_UNREACHABLE',
      stage: 'database',
      detail: { code: 'ECONNREFUSED', errno: -111, syscall: 'connect' },
    });
    expect(lines[0]).not.toContain('synthetic-db-secret');
    expect(lines[0]).not.toContain('password=');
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

    expect(JSON.parse(lines[0])).toMatchObject({ code: 'VAULT_START_CONFIG_INVALID', stage: 'config', detail: { message: expect.any(String) } });
    expect(lines[0]).not.toContain('synthetic-password');
  });

  it('classifies desktop-account bootstrap database errors as database and missing key material separately', async() => {
    // risk: availability — a database outage during desktop account bootstrap must not be mislabeled as missing keys.
    const databaseError = Object.assign(new Error('synthetic database failure'), { code: 'ECONNREFUSED', syscall: 'connect' });
    const accounts = {
      anyUserExists: async() => { throw databaseError; },
      insert: async() => undefined,
    } as unknown as PostgresDesktopAccountRepository;
    const bootstrapper = new DesktopAccountBootstrapper(accounts, new VaultLoginVerifier());
    const config = {
      mode: 'desktop',
      port: 8787,
      databaseUrl: 'postgres://synthetic:synthetic-password@localhost/vault',
      extensionOrigins: [],
      desktopLoginHash: 'synthetic-login-hash',
      desktopPublicKey: 'synthetic-public-key',
      desktopEncryptedPrivateKey: {},
      desktopEncryptedUserKey: {},
      desktopKdf: {},
    } as VaultConfig;
    const lines: string[] = [];
    const reporter = new StartupFailureReporter({ writeLine: line => lines.push(line), exit: () => undefined });
    let repositoryFailure: unknown;

    try { await bootstrapper.ensure(config); } catch (error) { repositoryFailure = error; }
    reporter.report(repositoryFailure, 'database');

    expect(JSON.parse(lines[0])).toMatchObject({
      code: 'VAULT_START_DB_UNREACHABLE',
      stage: 'database',
      detail: { code: 'ECONNREFUSED', syscall: 'connect' },
    });

    lines.length = 0;
    let keyMaterialFailure: unknown;
    try { await bootstrapper.ensure({ ...config, desktopPublicKey: undefined }); } catch (error) { keyMaterialFailure = error; }
    reporter.report(keyMaterialFailure, 'database');

    expect(JSON.parse(lines[0])).toMatchObject({
      code: 'VAULT_START_KEY_MATERIAL',
      stage: 'database',
    });
  });
});
