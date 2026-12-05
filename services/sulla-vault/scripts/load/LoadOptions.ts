// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface LoadOptions {
  concurrency: number;
  holdSeconds: number;
  bodyKb: number;
  bodySizesKb: number[];
  cancelCount: number;
  normalBusyConcurrency: number;
  /** Non-zero enables the optional resource soak and holds streams this long (max five minutes). */
  durationSeconds: number;
  repeats: number;
  namePrefix: string;
  image: string;
  expectedCommitSha: string;
  unlockTimeoutSeconds: number;
  vaultEnv: Record<string, string>;
}

export class LoadOptionsParser {
  static readonly maximumConcurrentRequestBodyBytes = 128 * 1024 * 1024;
  static readonly defaults: LoadOptions = {
    concurrency: 300,
    holdSeconds: 30,
    bodyKb: 350,
    bodySizesKb: [20, 350],
    cancelCount: 100,
    normalBusyConcurrency: 30,
    durationSeconds: 0,
    repeats: 3,
    namePrefix: '',
    image: '',
    expectedCommitSha: '',
    unlockTimeoutSeconds: 5,
    vaultEnv: {},
  };

  /** Settings that pick the Vault's database, identity, TLS, ports, audit sink or runtime flags stay harness-owned. */
  private static readonly protectedVaultEnvSegments = new Set(['DATABASE', 'TOKEN', 'TLS', 'CERT', 'KEY', 'SECRET', 'PASSWORD', 'ORIGIN', 'AUDIT', 'UID', 'GID', 'MODE', 'PORT']);

  static isProtectedVaultEnv(key: string): boolean {
    if (/^(?:NODE_OPTIONS|NODE_EXTRA_CA_CERTS|UV_THREADPOOL_SIZE|SULLA_LOAD_|LOADTEST_SYNTHETIC_UPSTREAM$)/.test(key)) return true;
    if (!key.startsWith('SULLA_VAULT_')) return false;
    return key.split('_').some(segment => LoadOptionsParser.protectedVaultEnvSegments.has(segment));
  }

  parse(argv: string[]): LoadOptions {
    const options: LoadOptions = { ...LoadOptionsParser.defaults, bodySizesKb: [...LoadOptionsParser.defaults.bodySizesKb], vaultEnv: {} };
    const values: Record<string, keyof LoadOptions> = {
      '--concurrency': 'concurrency',
      '--hold-seconds': 'holdSeconds',
      '--body-kb': 'bodyKb',
      '--cancel': 'cancelCount',
      '--normal-busy-concurrency': 'normalBusyConcurrency',
      '--duration': 'durationSeconds',
      '--repeats': 'repeats',
      '--name-prefix': 'namePrefix',
      '--image': 'image',
      '--expected-commit': 'expectedCommitSha',
      '--unlock-timeout-seconds': 'unlockTimeoutSeconds',
    };
    for (let index = 0; index < argv.length; index++) {
      const argument = argv[index];
      const equalsAt = argument.startsWith('--') ? argument.indexOf('=') : -1;
      const flag = equalsAt === -1 ? argument : argument.slice(0, equalsAt);
      const inlineValue = equalsAt === -1 ? undefined : argument.slice(equalsAt + 1);
      if (flag === '--help' || flag === '-h') {
        throw new Error('Usage: tsx test-load.ts --image <pinned-vault-image> --name-prefix <job-prefix> [--concurrency 300] [--body-sizes 20,350] [--repeats 3] [--vault-env KEY=VALUE]');
      }
      if (flag === '--body-sizes') {
        const raw = inlineValue ?? argv[index + 1];
        if (raw === undefined || raw.startsWith('--')) throw new Error('Missing value for --body-sizes');
        if (inlineValue === undefined) index++;
        const sizes = raw.split(',').map(value => {
          if (!/^\d+$/.test(value)) throw new Error('--body-sizes must be a comma-separated list of whole numbers');
          const number = Number(value);
          if (number < 1 || number > 1_024) throw new Error('--body-sizes entries must be between 1 and 1024 KB');
          return number;
        });
        if (sizes.length === 0 || new Set(sizes).size !== sizes.length) throw new Error('--body-sizes entries must be unique');
        options.bodySizesKb = sizes;
        options.bodyKb = sizes.at(-1)!;
        continue;
      }
      if (flag === '--vault-env') {
        const raw = inlineValue ?? argv[index + 1];
        if (raw === undefined || raw.startsWith('--')) throw new Error('Missing value for --vault-env');
        if (inlineValue === undefined) index++;
        const equalsAt = raw.indexOf('=');
        if (equalsAt < 1 || /[\r\n]/.test(raw)) throw new Error('--vault-env must be KEY=VALUE on one line');
        const key = raw.slice(0, equalsAt);
        if (!/^[A-Z_][A-Z0-9_]*$/.test(key)) throw new Error('--vault-env key must be an uppercase environment variable name');
        if (LoadOptionsParser.isProtectedVaultEnv(key)) {
          throw new Error(`--vault-env cannot override protected setting ${ key }`);
        }
        options.vaultEnv[key] = raw.slice(equalsAt + 1);
        continue;
      }
      const key = values[flag];
      if (!key) throw new Error(`Unknown flag: ${ flag }`);
      const rawValue = inlineValue ?? argv[index + 1];
      if (rawValue === undefined || rawValue.startsWith('--')) {
        if (flag === '--cancel' && inlineValue === undefined) {
          options.cancelCount = 100;
          continue;
        }
        throw new Error(`Missing value for ${ flag }`);
      }
      if (inlineValue === undefined) index++;
      if (key === 'namePrefix' || key === 'image' || key === 'expectedCommitSha') {
        if (key === 'namePrefix') options.namePrefix = rawValue;
        else if (key === 'image') options.image = rawValue;
        else options.expectedCommitSha = rawValue;
        continue;
      }
      if (!/^\d+$/.test(rawValue)) throw new Error(`${ flag } must be a whole number`);
      const value = Number(rawValue);
      const ranges: Record<keyof LoadOptions, { min: number; max: number }> = {
        concurrency: { min: 1, max: 1_000 },
        holdSeconds: { min: 1, max: 300 },
        bodyKb: { min: 1, max: 1_024 },
        bodySizesKb: { min: 1, max: 1_024 },
        cancelCount: { min: 0, max: 1_000 },
        normalBusyConcurrency: { min: 1, max: 300 },
        durationSeconds: { min: 0, max: 300 },
        repeats: { min: 1, max: 20 },
        namePrefix: { min: 0, max: 0 },
        image: { min: 0, max: 0 },
        expectedCommitSha: { min: 0, max: 0 },
        unlockTimeoutSeconds: { min: 1, max: 60 },
        vaultEnv: { min: 0, max: 0 },
      };
      const range = ranges[key];
      if (value < range.min || value > range.max) throw new Error(`${ flag} must be between ${ range.min } and ${ range.max }`);
      Object.assign(options, { [key]: value });
      if (key === 'bodyKb') options.bodySizesKb = [value];
    }
    if (options.cancelCount > options.concurrency) options.cancelCount = options.concurrency;
    const inFlightBodyBytes = options.concurrency * Math.max(...options.bodySizesKb) * 1_000;
    if (inFlightBodyBytes > LoadOptionsParser.maximumConcurrentRequestBodyBytes) {
      throw new Error(`concurrency × body size exceeds the ${ LoadOptionsParser.maximumConcurrentRequestBodyBytes } byte in-flight body budget`);
    }
    if (options.namePrefix && !/^[a-z0-9][a-z0-9_.-]{2,100}$/i.test(options.namePrefix)) throw new Error('--name-prefix must be a safe Docker name prefix');
    if (options.image && !options.namePrefix) throw new Error('--name-prefix is required with --image');
    if (options.image && !/^ghcr\.io\/merchantprotocol\/sulla-vault(?::sha-[0-9a-f]{40}|@sha256:[0-9a-f]{64})$/.test(options.image)) {
      throw new Error('--image must be a pinned sulla-vault SHA tag or immutable digest');
    }
    if (options.expectedCommitSha && !/^[0-9a-f]{40}$/.test(options.expectedCommitSha)) throw new Error('--expected-commit must be a full 40-character SHA');
    const taggedCommit = /^ghcr\.io\/merchantprotocol\/sulla-vault:sha-([0-9a-f]{40})$/.exec(options.image)?.[1];
    options.expectedCommitSha ||= taggedCommit ?? '';
    if (options.image && !options.expectedCommitSha) throw new Error('--expected-commit is required for digest-pinned images');
    if (taggedCommit && options.expectedCommitSha !== taggedCommit) throw new Error('--expected-commit must match the SHA image tag');
    return options;
  }
}
