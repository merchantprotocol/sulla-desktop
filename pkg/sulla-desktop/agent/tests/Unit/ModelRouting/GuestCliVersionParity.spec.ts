// SPDX-License-Identifier: GPL-2.0-or-later
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/logging', () => {
  const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { default: { background: logger, perf: logger } };
});
vi.mock('@pkg/utils/firstRunTraceSink', () => ({ firstRunTrace: vi.fn() }));

import { ensureGuestCli, GUEST_CLI_PACKAGES } from '@pkg/backend/guestClis';
import paths from '@pkg/utils/paths';

// This config has no agent-global setup or Postgres. The builder is attempted
// here only if import/creation works without DB services; otherwise its
// exclusion is annotated and the synthetic executable's exec route is used.

class NativeActionsParityReceipt {
  emit(syntheticPath: string, versionOutput: string, exec: 'selected' | 'preserved' | 'missing' | 'excluded'): void {
    const version = versionOutput === 'none'
      ? 'none'
      : /^(?:codex|claude) (\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?)$/.exec(versionOutput)?.[1] ?? 'unknown';
    process.stdout.write(`::notice title=Codex parity fixture::synthetic-path=${ syntheticPath }; version=${ version }; exec=${ exec }\n`);
  }
}

class SyntheticGuestCliRunner {
  readonly root = mkdtempSync(path.join(os.tmpdir(), 'sulla-codex-parity-'));
  readonly shimBin = path.join(this.root, 'shims');
  readonly managedPrefix = path.join(this.root, 'managed-prefix');
  readonly managedBin = path.join(this.managedPrefix, 'bin');
  readonly imageBin = path.join(this.root, 'image-bin');
  readonly customBin = path.join(this.root, 'custom-bin');
  readonly runtimePath = path.join(this.root, 'sulla-runtime-fixture');
  readonly installMarker = path.join(this.root, 'install.marker');
  readonly runnerMarker = path.join(this.root, 'runner.marker');
  readonly execMarker = path.join(this.root, 'exec.marker');
  private readonly originalPath = process.env.PATH;
  private readonly originalRuntimeDir = process.env.SULLA_RUNTIME_DIR;
  private readonly originalRuntimePath = paths.sullaRuntime;
  private readonly previousFixtureVariables = new Map<string, string | undefined>();
  private readonly receipt = new NativeActionsParityReceipt();
  private readonly basePath = process.env.PATH ?? '/usr/bin:/bin';

  constructor() {
    for (const key of [
      'FIXTURE_EXPECTED_PACKAGE', 'FIXTURE_MANAGED_BIN', 'FIXTURE_MANAGED_PREFIX', 'FIXTURE_INSTALL_MARKER', 'FIXTURE_RUNNER_MARKER',
      'FIXTURE_INSTALL_FAIL', 'CODEX_INVOCATION_MARKER', 'FIXTURE_REPLACEMENT_CLI', 'FIXTURE_PATH',
    ]) {
      this.previousFixtureVariables.set(key, process.env[key]);
    }
    mkdirSync(this.shimBin, { recursive: true });
    mkdirSync(this.managedBin, { recursive: true });
    mkdirSync(this.imageBin, { recursive: true });
    this.writeExecutable(this.runtimePath, `#!/bin/sh
[ "$1" = exec ] && [ "$2" = -- ] || exit 90
shift 2
exec "$@"
`);
    this.writeExecutable(path.join(this.shimBin, 'sh'), `#!/bin/sh
case "$1" in -lc|-c) ;; *) exit 91 ;; esac
shift
script="$1"
printf '%s\\n' invoked >> "$FIXTURE_RUNNER_MARKER"
PATH="$FIXTURE_PATH"
export PATH
exec /bin/sh -c "$script"
`);
    this.writeExecutable(path.join(this.shimBin, 'nice'), `#!/bin/sh
[ "$1" = -n ] && shift 2
exec "$@"
`);
    this.writeExecutable(path.join(this.shimBin, 'sudo'), `#!/bin/sh
exec "$@"
`);
    this.writeExecutable(path.join(this.shimBin, 'npm'), `#!/bin/sh
if [ "$1" = prefix ] && [ "$2" = -g ]; then
  printf '%s\\n' "$FIXTURE_MANAGED_PREFIX"
  exit 0
fi
printf '%s\\n' "$*" >> "$FIXTURE_INSTALL_MARKER"
case " $* " in *"$FIXTURE_EXPECTED_PACKAGE"*) ;; *) exit 93 ;; esac
[ "$FIXTURE_INSTALL_FAIL" = true ] && exit 94
printf '%s' "$FIXTURE_REPLACEMENT_CLI" > "$FIXTURE_MANAGED_BIN/codex"
chmod +x "$FIXTURE_MANAGED_BIN/codex"
`);

    this.writeCli(path.join(this.managedBin, 'codex'), 'codex', '0.170.0');
    this.writeCli(path.join(this.imageBin, 'codex'), 'codex', this.versionOf(GUEST_CLI_PACKAGES.codex));
    this.writeCli(path.join(this.managedBin, 'claude'), 'claude', '2.1.100');
    this.writeCli(path.join(this.imageBin, 'claude'), 'claude', this.versionOf(GUEST_CLI_PACKAGES.claude));

    process.env.PATH = this.buildPath();
    process.env.SULLA_RUNTIME_DIR = path.join(this.root, 'runtime-state');
    process.env.FIXTURE_EXPECTED_PACKAGE = GUEST_CLI_PACKAGES.codex;
    process.env.FIXTURE_MANAGED_BIN = this.managedBin;
    process.env.FIXTURE_MANAGED_PREFIX = this.managedPrefix;
    process.env.FIXTURE_INSTALL_MARKER = this.installMarker;
    process.env.FIXTURE_INSTALL_FAIL = 'false';
    process.env.FIXTURE_RUNNER_MARKER = this.runnerMarker;
    process.env.CODEX_INVOCATION_MARKER = this.execMarker;
    process.env.FIXTURE_REPLACEMENT_CLI = this.cliScript('codex', this.versionOf(GUEST_CLI_PACKAGES.codex));
    paths.sullaRuntime = this.runtimePath;
  }

  private versionOf(packageSpec: string): string {
    return packageSpec.slice(packageSpec.lastIndexOf('@') + 1);
  }

  pinnedVersion(cli: 'codex' | 'claude'): string {
    return this.versionOf(GUEST_CLI_PACKAGES[cli]);
  }

  private buildPath(): string {
    const directories = [this.shimBin, this.managedBin, this.imageBin];
    if (existsSync(this.customBin)) directories.splice(1, 0, this.customBin);
    const value = [...directories, this.basePath].join(path.delimiter);
    process.env.FIXTURE_PATH = value;
    return value;
  }

  private writeExecutable(file: string, contents: string): void {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, contents);
    chmodSync(file, 0o755);
  }

  private cliScript(name: 'codex' | 'claude', version: string): string {
    return `#!/bin/sh
case "$1" in
  --version) printf '%s\\n' '${ name } ${ version }' ;;
  features) exit 0 ;;
  exec) printf '%s\\n' "CLI_EXEC provider=${ name } path=$0 args=$*" >> "$CODEX_INVOCATION_MARKER" ;;
  *) exit 97 ;;
esac
`;
  }

  private writeCli(file: string, name: 'codex' | 'claude', version: string): void {
    this.writeExecutable(file, this.cliScript(name, version));
  }

  addCustomCodex(version: string): void {
    mkdirSync(this.customBin, { recursive: true });
    this.writeCli(path.join(this.customBin, 'codex'), 'codex', version);
    process.env.PATH = this.buildPath();
  }

  failInstallation(): void {
    process.env.FIXTURE_INSTALL_FAIL = 'true';
  }

  environment(): NodeJS.ProcessEnv {
    return { ...process.env, PATH: this.buildPath() };
  }

  async ensure(cli: 'codex' | 'claude'): Promise<void> {
    try {
      await ensureGuestCli(cli);
    } catch {
      this.receipt.emit(`guest-${ cli }-ensure`, 'none', 'missing');
      throw new Error('Synthetic guest ensureGuestCli invocation failed');
    }
  }

  async codexServiceArgs(): Promise<string[] | undefined> {
    try {
      const { createCodexService } = await import('@pkg/agent/languagemodels/CodexService');
      const service = createCodexService('gpt-6-luna') as unknown as { buildSpawnArgs(input: { pidFile: string }): string[] };
      return service.buildSpawnArgs({ pidFile: path.join(this.root, 'codex.pid') });
    } catch {
      this.receipt.emit('codex-service-builder-exclusion', 'none', 'excluded');
      return undefined;
    }
  }

  resolve(name: 'codex' | 'claude', environment: NodeJS.ProcessEnv): string {
    try {
      return execFileSync('/bin/sh', ['-c', `command -v ${ name }`], { encoding: 'utf8', env: environment }).trim();
    } catch {
      this.receipt.emit(`guest-${ name }-path`, 'none', 'missing');
      throw new Error('Synthetic guest CLI path resolution failed');
    }
  }

  version(executablePath: string, environment: NodeJS.ProcessEnv): string {
    try {
      return execFileSync(executablePath, ['--version'], { encoding: 'utf8', env: environment }).trim();
    } catch {
      this.receipt.emit('guest-cli-version', 'none', 'missing');
      throw new Error('Synthetic guest CLI version command failed');
    }
  }

  executeCli(cli: 'codex' | 'claude', executablePath: string, environment: NodeJS.ProcessEnv): boolean {
    try {
      execFileSync(executablePath, ['exec', '--', 'synthetic-parity-task'], { encoding: 'utf8', env: environment });
    } catch {
      this.receipt.emit(`guest-${ cli }-exec`, 'none', 'missing');
      throw new Error('Synthetic guest CLI exec failed');
    }
    if (!existsSync(this.execMarker)) return false;
    return readFileSync(this.execMarker, 'utf8').split('\n').some(line => line.startsWith(`CLI_EXEC provider=${ cli } path=${ executablePath } args=exec --`));
  }

  executeCodexService(args: string[], executablePath: string, environment: NodeJS.ProcessEnv): boolean {
    try {
      execFileSync(this.runtimePath, args, { encoding: 'utf8', env: environment });
    } catch {
      this.receipt.emit('codex-service-builder-exec', 'none', 'missing');
      throw new Error('Synthetic CodexService builder exec failed');
    }
    if (!existsSync(this.execMarker)) return false;
    return readFileSync(this.execMarker, 'utf8').split('\n').some(line => line.startsWith(`CLI_EXEC provider=codex path=${ executablePath } args=exec `));
  }

  installWasRequested(): boolean {
    if (!existsSync(this.installMarker)) return false;
    return readFileSync(this.installMarker, 'utf8').includes(GUEST_CLI_PACKAGES.codex);
  }

  installInvocationCount(): number {
    if (!existsSync(this.installMarker)) return 0;
    return readFileSync(this.installMarker, 'utf8').trim().split('\n').filter(Boolean).length;
  }

  runnerInvocationCount(): number {
    if (!existsSync(this.runnerMarker)) return 0;
    return readFileSync(this.runnerMarker, 'utf8').trim().split('\n').filter(Boolean).length;
  }

  isCustomPath(executablePath: string): boolean {
    return path.dirname(executablePath) === this.customBin;
  }

  isManagedPath(executablePath: string, cli: 'codex' | 'claude'): boolean {
    return executablePath === path.join(this.managedBin, cli);
  }

  versionReceipt(syntheticPath: string, version: string, exec: 'selected' | 'preserved' | 'missing'): void {
    this.receipt.emit(syntheticPath, version, exec);
  }

  dispose(): void {
    paths.sullaRuntime = this.originalRuntimePath;
    if (this.originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = this.originalPath;
    if (this.originalRuntimeDir === undefined) delete process.env.SULLA_RUNTIME_DIR;
    else process.env.SULLA_RUNTIME_DIR = this.originalRuntimeDir;
    for (const [key, value] of this.previousFixtureVariables) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(this.root, { recursive: true, force: true });
  }
}

describe('managed guest Codex default parity', () => {
  it('replaces a stale managed Codex before the regular exec route runs', async() => {
    const fixture = new SyntheticGuestCliRunner();
    try {
      await fixture.ensure('codex');
      const environment = fixture.environment();
      const executablePath = fixture.resolve('codex', environment);
      const version = fixture.version(executablePath, environment);
      const serviceArgs = await fixture.codexServiceArgs();
      const execSelected = serviceArgs
        ? fixture.executeCodexService(serviceArgs, executablePath, environment)
        : fixture.executeCli('codex', executablePath, environment);
      fixture.versionReceipt('guest-managed-default', version, execSelected ? 'selected' : 'missing');

      const expectedVersion = `codex ${ fixture.pinnedVersion('codex') }`;
      expect(version === expectedVersion).toBe(true);
      expect(fixture.installWasRequested()).toBe(true);
      expect(fixture.installInvocationCount()).toBe(1);
      expect(fixture.runnerInvocationCount()).toBe(serviceArgs ? 2 : 1);
      expect(execSelected).toBe(true);
    } finally {
      fixture.dispose();
    }
  });

  it('preserves an explicitly selected Codex executable and leaves Claude unchanged', async() => {
    const fixture = new SyntheticGuestCliRunner();
    try {
      fixture.addCustomCodex('9.9.9');
      await fixture.ensure('codex');
      await fixture.ensure('claude');

      const environment = fixture.environment();
      const codexPath = fixture.resolve('codex', environment);
      const codexVersion = fixture.version(codexPath, environment);
      const codexExecSelected = fixture.executeCli('codex', codexPath, environment);
      const claudePath = fixture.resolve('claude', environment);
      const claudeVersion = fixture.version(claudePath, environment);
      const claudeExecSelected = fixture.executeCli('claude', claudePath, environment);
      const codexPreserved = fixture.isCustomPath(codexPath) && fixture.installInvocationCount() === 0 && codexExecSelected;
      fixture.versionReceipt('guest-explicit-codex', codexVersion, codexPreserved ? 'preserved' : 'missing');
      const claudePreserved = fixture.isManagedPath(claudePath, 'claude');
      fixture.versionReceipt('guest-non-codex-control', claudeVersion, claudePreserved && claudeExecSelected ? 'preserved' : 'missing');

      expect(codexPreserved).toBe(true);
      expect(codexVersion === 'codex 9.9.9').toBe(true);
      expect(claudeVersion === 'claude 2.1.100').toBe(true);
      expect(claudePreserved).toBe(true);
      expect(fixture.runnerInvocationCount()).toBe(2);
    } finally {
      fixture.dispose();
    }
  });

  it('rejects when repairing a stale managed Codex fails', async() => {
    const fixture = new SyntheticGuestCliRunner();
    try {
      fixture.failInstallation();
      await expect(fixture.ensure('codex')).rejects.toThrow('Synthetic guest ensureGuestCli invocation failed');
      expect(fixture.installInvocationCount()).toBe(1);
      expect(fixture.runnerInvocationCount()).toBe(1);
    } finally {
      fixture.dispose();
    }
  });
});
