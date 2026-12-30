// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Runs the real guest-CLI install script that ensureGuestCli() generates, but
// in a throwaway directory with fake sudo/npm/curl and fake provider CLIs on
// PATH. Nothing touches a VM, the network, or a real npm registry. The VM's
// /mnt/data/sulla root is relocated into the sandbox so the script's staging,
// verification and atomic switch logic all run for real.

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  spawn:  vi.fn(),
  closed: 0,
  wakeAdmission: undefined as unknown,
  sandbox: { root: '', bin: '', home: '', log: '', env: {} as Record<string, string> },
}));

vi.mock('child_process', async(importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  mocks.spawn.mockImplementation((_runtime: string, args: string[], options: { env?: NodeJS.ProcessEnv } = {}) => {
    // ensureGuestCli runs `<runtime> exec -- sh -lc <script>` in the VM; run the same script locally.
    const script = String(args[args.length - 1]).replaceAll('/mnt/data/sulla', path.join(mocks.sandbox.root, 'data'));
    const child = actual.spawn('sh', ['-c', script], {
      env: {
        ...options.env,
        ...mocks.sandbox.env,
        HOME: mocks.sandbox.home,
        PATH: `${ mocks.sandbox.bin }:${ process.env.PATH }`,
        FAKE_LOG: mocks.sandbox.log,
      },
    });
    child.on('close', () => { mocks.closed += 1 });
    return child;
  });
  return { ...actual, spawn: mocks.spawn, default: { ...actual, spawn: mocks.spawn } };
});
vi.mock('@pkg/utils/paths', () => ({ default: { sullaRuntime: '/fixture/sulla-runtime' } }));
vi.mock('@pkg/utils/firstRunTraceSink', () => ({ firstRunTrace: vi.fn() }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn() } } }));
vi.mock('@pkg/backend/sullaRuntime/artifacts', () => ({ sullaRuntimeDirectory: () => '/fixture/sulla-runtime-dir' }));
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => mocks.wakeAdmission }));

import { beginGuestCliBackendStart, ensureGuestCli, prepareGuestClis } from '@pkg/backend/guestClis';
import { PROVIDER_CLI_PINS } from '@pkg/shared/providerCliSelection';
import { ANTIGRAVITY_MIN_VERSION } from '@pkg/agent/languagemodels/antigravityCliConfig';
import { WakeAdmission } from '@pkg/main/power/WakeAdmission';

const CLAUDE_PIN = PROVIDER_CLI_PINS['claude-code'];
const CODEX_PIN = PROVIDER_CLI_PINS.codex;
const OLD_CLAUDE = '2.1.300';

function writeExecutable(file: string, body: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `#!/bin/sh\n${ body }\n`, { mode: 0o755 });
}

function fakeCli(file: string, version: string): void {
  writeExecutable(file, `echo "${ version } (synthetic)"`);
}

function fakeAgy(file: string, version: string): void {
  writeExecutable(file, [
    'case "$1" in',
    `  --version) echo "agy ${ version }" ;;`,
    '  --help) echo "usage: agy --input-format stream-json --output-format stream-json" ;;',
    '  acp) echo "usage: agy acp --login" ;;',
    '  update)',
    '    echo update >> "$FAKE_LOG/agy-updates"',
    '    cp "$FAKE_AGY_UPDATE_SOURCE" "$0.tmp" && chmod +x "$0.tmp" && mv -f "$0.tmp" "$0"',
    '    [ "${FAKE_AGY_UPDATE_FAIL:-0}" = 1 ] && exit 1',
    '    exit 0 ;;',
    'esac',
  ].join('\n'));
}

function run(file: string, ...args: string[]): string {
  const result = spawnSync(file, args, { encoding: 'utf8', env: { ...process.env, FAKE_LOG: mocks.sandbox.log } });
  return `${ result.stdout }${ result.stderr }`.trim();
}

function npmInstalls(): string[] {
  const file = path.join(mocks.sandbox.log, 'npm-installs');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean) : [];
}

const agyPath = () => path.join(mocks.sandbox.home, '.local/share/sulla/antigravity/bin/agy');

beforeEach(() => {
  mocks.spawn.mockClear();
  mocks.wakeAdmission = new WakeAdmission({ startupProtectionMs: 0, wakeProtectionMs: 0 });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-guest-cli-'));
  mocks.sandbox = { root, bin: path.join(root, 'bin'), home: path.join(root, 'home'), log: path.join(root, 'log'), env: {} };
  mocks.closed = 0;
  fs.mkdirSync(mocks.sandbox.log, { recursive: true });
  fs.mkdirSync(mocks.sandbox.home, { recursive: true });
  writeExecutable(path.join(mocks.sandbox.bin, 'sudo'), 'exec "$@"');
  // Fake docker: no running agent containers, so the Antigravity update path is never deferred by the host runner.
  writeExecutable(path.join(mocks.sandbox.bin, 'docker'), 'exit 0');
  // Fake curl: fails unless a test supplies FAKE_AGY_INSTALL_SOURCE, then serves an installer that copies it to --dir.
  writeExecutable(path.join(mocks.sandbox.bin, 'curl'), [
    'echo "$@" >> "$FAKE_LOG/curl"',
    '[ -n "${FAKE_AGY_INSTALL_SOURCE:-}" ] || exit 1',
    'out=; while [ $# -gt 0 ]; do [ "$1" = -o ] && out=$2; shift; done',
    'printf \'mkdir -p "$2" && cp "%s" "$2/agy" && chmod +x "$2/agy"\\n\' "$FAKE_AGY_INSTALL_SOURCE" > "$out"',
  ].join('\n'));
  // Fake npm: `npm prefix -g` and `npm install --global --prefix <stage> ... <spec>`.
  writeExecutable(path.join(mocks.sandbox.bin, 'npm'), [
    'if [ "$1" = prefix ]; then echo "$FAKE_GLOBAL_PREFIX"; exit 0; fi',
    'prefix=; spec=',
    'while [ $# -gt 0 ]; do case "$1" in --prefix|--cache) [ "$1" = --prefix ] && prefix=$2; shift ;; -*|install) ;; *) spec=$1 ;; esac; shift; done',
    'echo "$spec" >> "$FAKE_LOG/npm-installs"',
    // Optional gate: hold the install open until the test creates $FAKE_NPM_GATE.
    'if [ -n "${FAKE_NPM_GATE:-}" ]; then n=0; while [ ! -e "$FAKE_NPM_GATE" ] && [ $n -lt 400 ]; do sleep 0.05; n=$((n + 1)); done; fi',
    'if [ "${FAKE_NPM_FAIL:-0}" = 1 ]; then echo "npm ERR! synthetic failure"; exit 1; fi',
    'case "$spec" in @anthropic-ai/claude-code@*) cli=claude ;; @openai/codex@*) cli=codex ;; *) exit 1 ;; esac',
    'version=${FAKE_NPM_VERSION:-${spec##*@}}',
    'mkdir -p "$prefix/bin"',
    'printf \'#!/bin/sh\\necho "%s (synthetic)"\\n\' "$version" > "$prefix/bin/$cli"',
    'chmod +x "$prefix/bin/$cli"',
  ].join('\n'));
  mocks.sandbox.env.FAKE_GLOBAL_PREFIX = path.join(root, 'global');
});

afterEach(() => {
  (mocks.wakeAdmission as WakeAdmission | undefined)?.dispose();
  mocks.wakeAdmission = undefined;
  fs.rmSync(mocks.sandbox.root, { recursive: true, force: true });
});

describe('pinned provider CLIs in the VM', () => {
  // Story: Jonathon's existing VM installs move to the pinned provider CLI on the next Sulla startup
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-a
  // Catches: the old `command -v <cli> && exit 0` short-circuit that left an outdated CLI installed forever
  it('upgrades an existing older Claude CLI to the pin during startup', async() => {
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), OLD_CLAUDE);

    await expect(ensureGuestCli('claude', { upgradeExisting: true })).resolves.toBeUndefined();

    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(CLAUDE_PIN);
    expect(npmInstalls()).toEqual([`@anthropic-ai/claude-code@${ CLAUDE_PIN }`]);
  });

  // Story: A guest CLI install cannot bypass wake admission before a provider turn starts
  // Asked: 2026-12-30 · Source: W3 wake-admission start-path tripwire
  // Catches: a guest runtime exec starting during suspend instead of waiting on the shared admission
  it('waits for wake admission before spawning the guest CLI install exec', async() => {
    const gate = mocks.wakeAdmission as WakeAdmission;
    gate.onSuspend();

    const installing = ensureGuestCli('codex');
    await Promise.resolve();

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(gate.status()).toMatchObject({ powerState: 'suspended', queuedLaunches: 1 });

    gate.onResume();
    await expect(installing).resolves.toBeUndefined();
    expect(mocks.spawn).toHaveBeenCalledTimes(1);
  });

  // Story: A provider CLI is never swapped out from under a running chat; upgrades wait for startup
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), S1 design
  // Catches: an on-demand ensure replacing a working CLI mid-session
  it('leaves a working older CLI in place for an on-demand ensure', async() => {
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), OLD_CLAUDE);

    await expect(ensureGuestCli('claude')).resolves.toBeUndefined();

    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(OLD_CLAUDE);
    expect(npmInstalls()).toEqual([]);
  });

  // Story: A failed CLI upgrade never leaves Jonathon without a working provider CLI
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-b
  // Catches: an npm failure, wrong staged version or failed activation breaking the old CLI or rejecting startup
  it.each([
    ['npm install fails', { FAKE_NPM_FAIL: '1' }, false],
    ['staged version does not match the pin', { FAKE_NPM_VERSION: '9.9.9' }, false],
    ['activating the new command fails', {}, true],
  ])('keeps the old working CLI and resolves when %s', async(_case, env, breakActivation) => {
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), OLD_CLAUDE);
    Object.assign(mocks.sandbox.env, env);
    if (breakActivation) {
      // `ln -s` is the activation step; fail it the way a full or read-only disk would.
      writeExecutable(path.join(mocks.sandbox.bin, 'ln'), 'exit 1');
    }

    await expect(ensureGuestCli('claude', { upgradeExisting: true })).resolves.toBeUndefined();

    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(OLD_CLAUDE);
    expect(fs.readdirSync(mocks.sandbox.bin).filter(name => name.startsWith('claude'))).toEqual(['claude']);
  });

  // Story: Two features asking for the same CLI at once install it once, not twice in parallel
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-c
  // Catches: concurrent ensure calls racing two npm installs into the same command path
  it('shares one install between concurrent ensure calls', async() => {
    const first = ensureGuestCli('codex');
    const second = ensureGuestCli('codex');

    await expect(Promise.all([first, second])).resolves.toEqual([undefined, undefined]);

    expect(npmInstalls()).toEqual([`@openai/codex@${ CODEX_PIN }`]);
    expect(run(path.join(mocks.sandbox.env.FAKE_GLOBAL_PREFIX, 'bin/codex'), '--version')).toContain(CODEX_PIN);
  });

  // Story: The startup upgrade still happens when a chat already started an ensure for the same CLI
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-c
  // Catches: a startup upgrade request being absorbed by an in-flight non-upgrade run, leaving the old CLI
  it('runs the startup upgrade after an in-flight on-demand ensure finishes', async() => {
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), OLD_CLAUDE);

    const onDemand = ensureGuestCli('claude');
    const startup = ensureGuestCli('claude', { upgradeExisting: true });
    await expect(Promise.all([onDemand, startup])).resolves.toEqual([undefined, undefined]);

    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(CLAUDE_PIN);
    expect(npmInstalls()).toEqual([`@anthropic-ai/claude-code@${ CLAUDE_PIN }`]);
  });

  // Story: A chat that needs Claude while Sulla's startup upgrade is running starts right away on the current CLI
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-c (epic review fix)
  // Catches: a turn-time ensure blocking on the whole startup npm upgrade instead of its fast presence check
  it('returns the fast presence check for a turn-time ensure while the startup upgrade is still installing', async() => {
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), OLD_CLAUDE);
    const gate = path.join(mocks.sandbox.root, 'npm-gate');
    mocks.sandbox.env.FAKE_NPM_GATE = gate;

    const startup = ensureGuestCli('claude', { upgradeExisting: true });
    await vi.waitFor(() => expect(npmInstalls()).toEqual([`@anthropic-ai/claude-code@${ CLAUDE_PIN }`]), { timeout: 10_000, interval: 25 });

    // npm is held open, so this only resolves if the turn did not wait on the startup upgrade.
    await expect(ensureGuestCli('claude')).resolves.toBeUndefined();
    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(OLD_CLAUDE);

    fs.writeFileSync(gate, '');
    await expect(startup).resolves.toBeUndefined();
    expect(run(path.join(mocks.sandbox.bin, 'claude'), '--version')).toContain(CLAUDE_PIN);
    expect(npmInstalls()).toHaveLength(1);
  });
});

describe('Antigravity install coalescing', () => {
  // Story: Picking Antigravity in a chat installs it even while Sulla's startup check is running
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-c/E-d (epic review must-fix)
  // Catches: a plain ensure joining the in-flight startup only-if-installed run and resolving with nothing installed
  it('installs a missing Antigravity for a plain ensure that arrives during the startup only-if-installed check', async() => {
    const source = path.join(mocks.sandbox.root, 'agy-download');
    fakeAgy(source, ANTIGRAVITY_MIN_VERSION);
    mocks.sandbox.env.FAKE_AGY_INSTALL_SOURCE = source;

    const startupCheck = ensureGuestCli('antigravity', { upgradeExisting: true, onlyIfInstalled: true });
    const chatEnsure = ensureGuestCli('antigravity');
    await expect(Promise.all([startupCheck, chatEnsure])).resolves.toEqual([undefined, undefined]);

    expect(fs.existsSync(agyPath())).toBe(true);
    expect(run(agyPath(), '--version')).toContain(ANTIGRAVITY_MIN_VERSION);
  });
});

describe('Antigravity at startup', () => {
  async function startup(): Promise<void> {
    // Claude and Codex already on their pins so startup only has Antigravity work to do.
    fakeCli(path.join(mocks.sandbox.bin, 'claude'), CLAUDE_PIN);
    fakeCli(path.join(mocks.sandbox.bin, 'codex'), CODEX_PIN);
    // Each test is a fresh backend start; the warm-up guard otherwise runs startup once per backend.
    beginGuestCliBackendStart();
    expect(prepareGuestClis()).toBe(true);
    await vi.waitFor(() => expect(mocks.closed).toBe(3), { timeout: 20_000, interval: 25 });
  }

  // Story: Sulla startup never installs Antigravity for someone who doesn't use it
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-d
  // Catches: startup warm-up downloading and installing Antigravity unasked
  it('skips Antigravity when it is not installed', async() => {
    await startup();

    expect(fs.existsSync(agyPath())).toBe(false);
    expect(fs.existsSync(path.join(mocks.sandbox.log, 'curl'))).toBe(false);
  });

  // Story: An installed Antigravity older than the minimum is updated at startup
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-d
  // Catches: an old Antigravity staying below the minimum version the latest models need
  it('updates an installed Antigravity older than the minimum', async() => {
    fakeAgy(agyPath(), '1.6.0');
    const updated = path.join(mocks.sandbox.root, 'agy-updated');
    fakeAgy(updated, ANTIGRAVITY_MIN_VERSION);
    mocks.sandbox.env.FAKE_AGY_UPDATE_SOURCE = updated;

    await startup();

    expect(run(agyPath(), '--version')).toContain(ANTIGRAVITY_MIN_VERSION);
  });

  // Story: A failed Antigravity update leaves the previous working Antigravity in place
  // Asked: 2026-12-29 · Source: 1.9.0 brief E (provider CLIs on latest), story E-d
  // Catches: a half-applied `agy update` leaving a broken binary instead of restoring the backup
  it('restores the previous Antigravity when its update fails', async() => {
    fakeAgy(agyPath(), '1.6.0');
    const broken = path.join(mocks.sandbox.root, 'agy-broken');
    writeExecutable(broken, 'exit 127');
    Object.assign(mocks.sandbox.env, { FAKE_AGY_UPDATE_SOURCE: broken, FAKE_AGY_UPDATE_FAIL: '1' });

    await startup();

    expect(fs.existsSync(path.join(mocks.sandbox.log, 'agy-updates'))).toBe(true);
    expect(run(agyPath(), '--version')).toContain('1.6.0');
    expect(run(agyPath(), '--help')).toContain('--input-format');
  });
});
