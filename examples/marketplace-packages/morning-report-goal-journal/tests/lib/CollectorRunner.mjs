// SPDX-License-Identifier: GPL-2.0-or-later
// Runs the shipped generate_morning_report.py against a throwaway Files root with
// Postgres made unreachable, and re-validates its output with the collector's own
// MorningReportSchemaValidator.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PackagePaths } from './PackagePaths.mjs';

export class CollectorRunner {
  constructor({ collectorPath, filesRoot, python = 'python3' }) {
    this.collectorPath = collectorPath;
    this.filesRoot = filesRoot;
    this.python = python;
  }

  /** Env with no reachable Postgres and no inherited Sulla/PG config from the host. */
  isolatedEnv(extra = {}) {
    const env = {};

    for (const key of ['PATH', 'HOME', 'LANG', 'TMPDIR']) if (process.env[key]) env[key] = process.env[key];

    return {
      ...env,
      SULLA_FILES_ROOT: this.filesRoot,
      PGHOST:           '127.0.0.1',
      PGPORT:           '1',
      PGCONNECT_TIMEOUT: '2',
      PGPASSWORD:       '',
      ...extra,
    };
  }

  run(extraEnv = {}, args = []) {
    const proc = spawnSync(this.python, ['-I', '-B', this.collectorPath, ...args], {
      env:      this.isolatedEnv(extraEnv),
      cwd:      this.filesRoot,
      encoding: 'utf8',
      timeout:  110_000,
    });

    return { status: proc.status, stdout: proc.stdout || '', stderr: proc.stderr || '', error: proc.error };
  }

  dataJsonPath() {
    return path.join(this.filesRoot, ...PackagePaths.dataJsonRel().split('/'));
  }

  readDataJson() {
    return JSON.parse(fs.readFileSync(this.dataJsonPath(), 'utf8'));
  }

  /** Runs the collector's own MorningReportSchemaValidator over the written file. */
  validateWithCollectorSchema() {
    const code = [
      'import importlib.util, json, sys',
      'spec = importlib.util.spec_from_file_location("collector", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
      'mod.MorningReportSchemaValidator().validate(json.load(open(sys.argv[2], encoding="utf-8")))',
      'print("valid")',
    ].join('\n');
    const proc = spawnSync(this.python, ['-I', '-B', '-c', code, this.collectorPath, this.dataJsonPath()], { encoding: 'utf8', env: this.isolatedEnv() });

    return { ok: proc.status === 0 && proc.stdout.includes('valid'), output: `${ proc.stdout }${ proc.stderr }` };
  }
}
