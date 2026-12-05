// SPDX-License-Identifier: GPL-2.0-or-later
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * The guest installer currently treats any PATH-resolved Codex as installed,
 * while the worker-container path has an explicit image-default/selected-version
 * snapshot. Keep these fixtures on the real guest installer and launch builder.
 */
vi.mock('@pkg/utils/logging', () => {
  const logger = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { default: { background: logger, perf: logger } };
});
vi.mock('@pkg/utils/firstRunTraceSink', () => ({ firstRunTrace: vi.fn() }));

import { ensureGuestCli, GUEST_CLI_PACKAGES } from '@pkg/backend/guestClis';
import { createCodexService } from '@pkg/agent/languagemodels/CodexService';
import paths from '@pkg/utils/paths';

interface Fixture {
  root: string;
  runtimePath: string;
  shimBin: string;
  persistentBin: string;
  imageBin: string;
  customBin: string;
  invocationMarker: string;
  npmMarker: string;
  originalPath?: string;
  originalRuntimeDir?: string;
  originalRuntimePath: string;
}

let activeFixture: Fixture | undefined;

function executable(file: string, contents: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, contents);
  chmodSync(file, 0o755);
}

function cliFixture(name: string, version: string): string {
  return `#!/bin/sh
case "$1" in
  --version) printf '%s %s\n' '${ name }' '${ version }' ;;
  features) exit 0 ;;
  exec) printf 'CODEX_EXEC path=%s args=%s\n' "$0" "$*" >> "$CODEX_INVOCATION_MARKER" ;;
  *) exit 97 ;;
esac
`;
}

function makeFixture(): Fixture {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sulla-codex-parity-'));
  const fixture: Fixture = {
    root,
    runtimePath: path.join(root, 'sulla-runtime-fixture'),
    shimBin: path.join(root, 'shims'),
    persistentBin: path.join(root, 'persistent-bin'),
    imageBin: path.join(root, 'image-bin'),
    customBin: path.join(root, 'custom-bin'),
    invocationMarker: path.join(root, 'codex-invocation.log'),
    npmMarker: path.join(root, 'npm-install.log'),
    originalPath: process.env.PATH,
    originalRuntimeDir: process.env.SULLA_RUNTIME_DIR,
    originalRuntimePath: paths.sullaRuntime,
  };
  activeFixture = fixture;

  const codexVersion = GUEST_CLI_PACKAGES.codex.slice(GUEST_CLI_PACKAGES.codex.lastIndexOf('@') + 1);
  executable(fixture.runtimePath, '#!/bin/sh\n[ "$1" = exec ] && [ "$2" = -- ] || exit 90\nshift 2\nexec "$@"\n');
  executable(path.join(fixture.shimBin, 'nice'), '#!/bin/sh\n[ "$1" = -n ] && shift 2\nexec "$@"\n');
  executable(path.join(fixture.shimBin, 'sudo'), '#!/bin/sh\nexec "$@"\n');
  executable(path.join(fixture.shimBin, 'npm'), `#!/bin/sh
printf '%s\n' "$*" >> "$FIXTURE_NPM_MARKER"
case " $* " in *" ${ GUEST_CLI_PACKAGES.codex } "*) ;; *) exit 91 ;; esac
cat > "$FIXTURE_PERSISTENT_BIN/codex" <<'CODEX'
${ cliFixture('codex', codexVersion) }CODEX
chmod +x "$FIXTURE_PERSISTENT_BIN/codex"
`);
  executable(path.join(fixture.persistentBin, 'codex'), cliFixture('codex', '0.170.0'));
  executable(path.join(fixture.imageBin, 'codex'), cliFixture('codex', codexVersion));
  executable(path.join(fixture.persistentBin, 'claude'), cliFixture('claude', '2.1.100'));
  executable(path.join(fixture.imageBin, 'claude'), cliFixture('claude', GUEST_CLI_PACKAGES.claude.slice(GUEST_CLI_PACKAGES.claude.lastIndexOf('@') + 1)));

  paths.sullaRuntime = fixture.runtimePath;
  process.env.PATH = [fixture.shimBin, fixture.persistentBin, fixture.imageBin, '/usr/bin', '/bin'].join(path.delimiter);
  process.env.SULLA_RUNTIME_DIR = path.join(root, 'runtime-state');
  process.env.FIXTURE_PERSISTENT_BIN = fixture.persistentBin;
  process.env.FIXTURE_NPM_MARKER = fixture.npmMarker;
  process.env.FIXTURE_EXPECTED_VERSION = codexVersion;
  process.env.CODEX_INVOCATION_MARKER = fixture.invocationMarker;
  return fixture;
}

function fixtureEnvironment(fixture: Fixture): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PATH: process.env.PATH,
    SULLA_RUNTIME_DIR: path.join(fixture.root, 'runtime-state'),
    FIXTURE_PERSISTENT_BIN: fixture.persistentBin,
    FIXTURE_NPM_MARKER: fixture.npmMarker,
    FIXTURE_EXPECTED_VERSION: GUEST_CLI_PACKAGES.codex.slice(GUEST_CLI_PACKAGES.codex.lastIndexOf('@') + 1),
    CODEX_INVOCATION_MARKER: fixture.invocationMarker,
  };
}

function resolvedCli(name: 'codex' | 'claude', environment: NodeJS.ProcessEnv): string {
  return execFileSync('sh', ['-c', `command -v ${ name }`], { encoding: 'utf8', env: environment }).trim();
}

function cliVersion(executablePath: string, environment: NodeJS.ProcessEnv): string {
  return execFileSync(executablePath, ['--version'], { encoding: 'utf8', env: environment }).trim();
}

afterEach(() => {
  if (!activeFixture) return;
  const fixture = activeFixture;
  paths.sullaRuntime = fixture.originalRuntimePath;
  if (fixture.originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = fixture.originalPath;
  if (fixture.originalRuntimeDir === undefined) delete process.env.SULLA_RUNTIME_DIR;
  else process.env.SULLA_RUNTIME_DIR = fixture.originalRuntimeDir;
  delete process.env.FIXTURE_PERSISTENT_BIN;
  delete process.env.FIXTURE_NPM_MARKER;
  delete process.env.FIXTURE_EXPECTED_VERSION;
  delete process.env.CODEX_INVOCATION_MARKER;
  rmSync(fixture.root, { recursive: true, force: true });
  activeFixture = undefined;
});

describe('managed guest Codex default parity', () => {
  it('replaces a stale managed Codex before the regular codex exec route runs', async() => {
    const fixture = makeFixture();
    const expectedVersion = GUEST_CLI_PACKAGES.codex.slice(GUEST_CLI_PACKAGES.codex.lastIndexOf('@') + 1);

    await ensureGuestCli('codex');
    const environment = fixtureEnvironment(fixture);
    const executablePath = resolvedCli('codex', environment);
    const version = cliVersion(executablePath, environment);
    const service = createCodexService('gpt-6-luna') as any;
    const args = service.buildSpawnArgs({ pidFile: path.join(fixture.root, 'codex.pid') });
    const launch = spawnSync(fixture.runtimePath, args, { encoding: 'utf8', env: environment });
    const invocation = existsSync(fixture.invocationMarker) ? readFileSync(fixture.invocationMarker, 'utf8').trim() : '(no exec marker)';

    console.info(`fixture resolved executable: ${ executablePath}`);
    console.info(`fixture --version: ${ version }`);
    console.info(`regular Codex invocation marker: ${ invocation }`);
    console.info(`fixture install command: ${ existsSync(fixture.npmMarker) ? readFileSync(fixture.npmMarker, 'utf8').trim() : '(not invoked)' }`);

    expect(launch.status, launch.stderr).toBe(0);
    expect(invocation).toContain(`CODEX_EXEC path=${ executablePath }`);
    expect(version).toMatch(new RegExp(`(^|[^0-9])${ expectedVersion.replaceAll('.', '[.]') }([^0-9]|$)`));
  });

  it('keeps a custom PATH-resolved Codex executable selected and leaves Claude provisioning unchanged', async() => {
    const fixture = makeFixture();
    const expectedVersion = GUEST_CLI_PACKAGES.codex.slice(GUEST_CLI_PACKAGES.codex.lastIndexOf('@') + 1);
    const customCodexPath = path.join(fixture.customBin, 'codex');
    executable(customCodexPath, cliFixture('codex', '9.9.9'));
    process.env.PATH = [fixture.shimBin, fixture.customBin, fixture.persistentBin, fixture.imageBin, '/usr/bin', '/bin'].join(path.delimiter);

    await ensureGuestCli('codex');
    const environment = fixtureEnvironment(fixture);
    const selectedCodexPath = resolvedCli('codex', environment);
    const selectedCodexVersion = cliVersion(selectedCodexPath, environment);
    await ensureGuestCli('claude');
    const selectedClaudePath = resolvedCli('claude', environment);
    const selectedClaudeVersion = cliVersion(selectedClaudePath, environment);
    const installCalls = existsSync(fixture.npmMarker) ? readFileSync(fixture.npmMarker, 'utf8').trim().split('\n') : [];

    console.info(`custom Codex executable retained: ${ selectedCodexPath } (${ selectedCodexVersion })`);
    console.info(`non-Codex Claude executable retained: ${ selectedClaudePath } (${ selectedClaudeVersion })`);

    expect(selectedCodexPath).toBe(customCodexPath);
    expect(selectedCodexVersion).toBe('codex 9.9.9');
    expect(selectedClaudePath).toBe(path.join(fixture.persistentBin, 'claude'));
    expect(selectedClaudeVersion).toBe('claude 2.1.100');
    expect(installCalls).toHaveLength(1);
    expect(installCalls[0]).toContain(`@openai/codex@${ expectedVersion }`);
  });
});
