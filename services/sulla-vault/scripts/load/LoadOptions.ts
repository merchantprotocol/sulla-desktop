// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface LoadOptions {
  concurrency: number;
  holdSeconds: number;
  bodyKb: number;
  bodyBytes: number;
  cancelCount: number;
  /** Non-zero enables the optional resource soak and holds streams this long (max five minutes). */
  durationSeconds: number;
  scenario: 'load' | 'stall';
  cpuProfileDirectory: string | null;
  bodyShape: 'padded' | 'codex';
}

type NumericLoadOption = 'concurrency' | 'holdSeconds' | 'bodyKb' | 'cancelCount' | 'durationSeconds';

export class LoadOptionsParser {
  static readonly maximumConcurrentRequestBodyBytes = 128 * 1024 * 1024;
  static readonly defaults: LoadOptions = {
    concurrency: 300,
    holdSeconds: 30,
    bodyKb: 350,
    bodyBytes: 350_000,
    cancelCount: 100,
    durationSeconds: 0,
    scenario: 'load',
    cpuProfileDirectory: null,
    bodyShape: 'padded',
  };

  parse(argv: string[]): LoadOptions {
    const options = { ...LoadOptionsParser.defaults };
    const values: Record<string, NumericLoadOption> = {
      '--concurrency': 'concurrency',
      '--hold-seconds': 'holdSeconds',
      '--body-kb': 'bodyKb',
      '--cancel': 'cancelCount',
      '--duration': 'durationSeconds',
    };
    for (let index = 0; index < argv.length; index++) {
      const [flag, inlineValue] = argv[index].split('=', 2);
      if (flag === '--scenario') {
        const value = inlineValue ?? argv[++index];
        if (value !== 'load' && value !== 'stall') throw new Error('--scenario must be load or stall');
        options.scenario = value;
        continue;
      }
      if (flag === '--body-shape') {
        const value = inlineValue ?? argv[++index];
        if (value !== 'padded' && value !== 'codex') throw new Error('--body-shape must be padded or codex');
        options.bodyShape = value;
        continue;
      }
      if (flag === '--cpu-profile-directory') {
        const value = inlineValue ?? argv[++index];
        if (!value || value.startsWith('--')) throw new Error('Missing value for --cpu-profile-directory');
        options.cpuProfileDirectory = value;
        continue;
      }
      if (flag === '--body-bytes') {
        const rawValue = inlineValue ?? argv[++index];
        if (!rawValue || !/^\d+$/.test(rawValue)) throw new Error('--body-bytes must be a whole number');
        options.bodyBytes = Number(rawValue);
        options.bodyKb = Math.ceil(options.bodyBytes / 1_000);
        continue;
      }
      if (flag === '--help' || flag === '-h') {
        throw new Error('Usage: tsx test-load.ts [--concurrency 300] [--hold-seconds 30] [--body-kb 350] [--duration 0|300] [--cancel 100] [--body-shape padded|codex]');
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
      if (!/^\d+$/.test(rawValue)) throw new Error(`${ flag } must be a whole number`);
      const value = Number(rawValue);
      const ranges: Record<NumericLoadOption, { min: number; max: number }> = {
        concurrency: { min: 1, max: 1_000 },
        holdSeconds: { min: 1, max: 300 },
        bodyKb: { min: 1, max: 2_097 },
        cancelCount: { min: 0, max: 1_000 },
        durationSeconds: { min: 0, max: 300 },
      };
      const range = ranges[key];
      if (value < range.min || value > range.max) throw new Error(`${ flag} must be between ${ range.min } and ${ range.max }`);
      options[key] = value;
    }
    if (options.cancelCount > options.concurrency) options.cancelCount = options.concurrency;
    if (!argv.some(value => value === '--body-bytes' || value.startsWith('--body-bytes='))) options.bodyBytes = options.bodyKb * 1_000;
    const inFlightBodyBytes = options.concurrency * options.bodyBytes;
    if (inFlightBodyBytes > LoadOptionsParser.maximumConcurrentRequestBodyBytes) {
      throw new Error(`concurrency × body size exceeds the ${ LoadOptionsParser.maximumConcurrentRequestBodyBytes } byte in-flight body budget`);
    }
    return options;
  }
}
