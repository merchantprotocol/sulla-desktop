// SPDX-License-Identifier: GPL-2.0-or-later

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MAC_INSTALL_SCRIPT, cleanStaleStages } from './macSelfInstall';

vi.mock('electron', () => ({ default: { app: { getPath: () => '' } }, app: { getPath: () => '' } }));

const targetVersion = '2.0.0';
const tempDirs: string[] = [];

function makeFixture(openMode: 'healthy' | 'never'): {
  root: string;
  appPath: string;
  stagedPath: string;
  healthDir: string;
  logPath: string;
  openTrace: string;
  helperPath: string;
} {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-mac-update-helper-'));
  const appParent = path.join(root, 'Applications');
  const stageDir = path.join(appParent, '.sulla-update-2.0.0');
  const appPath = path.join(appParent, 'Sulla Desktop.app');
  const stagedPath = path.join(stageDir, 'Sulla Desktop.app');
  const stubs = path.join(root, 'stubs');
  const helperDir = path.join(root, 'helper');
  const healthDir = path.join(root, 'user-data', 'update-health');
  const logPath = path.join(root, 'Library', 'Logs', 'sulla-desktop', 'update-install.log');
  const openTrace = path.join(root, 'open.log');
  const xattrPath = path.join(stubs, 'xattr');
  const helperPath = path.join(helperDir, 'install.sh');

  tempDirs.push(root);
  fs.mkdirSync(appPath, { recursive: true });
  fs.mkdirSync(stagedPath, { recursive: true });
  fs.mkdirSync(stubs, { recursive: true });
  fs.mkdirSync(helperDir, { recursive: true });
  fs.writeFileSync(path.join(appPath, 'version'), '1.0.0');
  fs.writeFileSync(path.join(stagedPath, 'version'), targetVersion);
  fs.writeFileSync(helperPath, MAC_INSTALL_SCRIPT, { mode: 0o700 });
  fs.writeFileSync(xattrPath, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  fs.writeFileSync(path.join(stubs, 'open'), [
    '#!/bin/sh',
    '[ "$1" = "-n" ] && shift',
    'bundle="$1"',
    'version=$(cat "$bundle/version" 2>/dev/null || echo missing)',
    'printf "%s\\n" "$version" >>"$OPEN_TRACE"',
    'if [ "$OPEN_MODE" = healthy ] && [ "$version" = "$TARGET_VERSION" ]; then',
    '  mkdir -p "$HEALTH_DIR"',
    '  printf "ok\\n" >"$HEALTH_DIR/$TARGET_VERSION.ok"',
    'fi',
    'exit 0',
    '',
  ].join('\n'), { mode: 0o700 });
  fs.writeFileSync(path.join(stubs, 'pgrep'), [
    '#!/bin/sh',
    '[ "$1" = "-P" ] || exit 2',
    'if [ -d /proc ]; then',
    '  for stat_file in /proc/[0-9]*/stat; do parent_pid=$(awk \'{ print $4 }\' "$stat_file" 2>/dev/null); if [ "$parent_pid" = "$2" ]; then child_pid=$(basename "$(dirname "$stat_file")"); printf "%s\\n" "$child_pid"; fi; done',
    'else',
    '  exec /usr/bin/pgrep -P "$2"',
    'fi',
    '',
  ].join('\n'), { mode: 0o700 });
  fs.writeFileSync(path.join(stubs, 'ps'), [
    '#!/bin/sh',
    'if [ ! -d /proc ]; then exec /bin/ps "$@"; fi',
    'if [ "$1" = -axo ]; then',
    '  for stat_file in /proc/[0-9]*/stat; do process_pid=$(basename "$(dirname "$stat_file")"); command_line=$(tr "\\000" " " <"/proc/$process_pid/cmdline" 2>/dev/null); printf "%s %s\\n" "$process_pid" "$command_line"; done',
    '  exit 0',
    'fi',
    'process_pid=""; stat_only=0',
    'while [ "$#" -gt 0 ]; do case "$1" in -p) shift; process_pid="$1";; -o) shift; [ "$1" = stat= ] && stat_only=1;; esac; shift; done',
    '[ -n "$process_pid" ] || exit 1',
    'stat_line=$(cat "/proc/$process_pid/stat" 2>/dev/null) || exit 1',
    'if [ "$stat_only" -eq 1 ]; then printf "%s\\n" "$stat_line" | awk \'{ print $3 }\'; else start_time=$(printf "%s\\n" "$stat_line" | awk \'{ print $22 }\'); command_line=$(tr "\\000" " " <"/proc/$process_pid/cmdline" 2>/dev/null); printf "%s %s\\n" "$start_time" "$command_line"; fi',
    '',
  ].join('\n'), { mode: 0o700 });

  return { root, appPath, stagedPath, healthDir, logPath, openTrace, helperPath };
}

async function endedPid(command: string, args: string[] = []): Promise<number> {
  const child = spawn(command, args, { stdio: 'ignore' });

  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', () => resolve());
  });
  return child.pid!;
}

async function spawnMainWithStubbornChild(): Promise<{ main: ChildProcess; childPid: number }> {
  const main = spawn(process.execPath, ['-e', [
    'const { spawn } = require("node:child_process");',
    'const child = spawn(process.execPath, ["-e", "process.on(\\\"SIGTERM\\\", () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });',
    'console.log(child.pid);',
    'setInterval(() => {}, 1000);',
  ].join(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
  main.stdout?.setEncoding('utf8');
  const childPid = await new Promise<number>((resolve, reject) => {
    let output = '';

    main.once('error', reject);
    main.stdout?.on('data', (chunk: string) => {
      output += chunk;
      if (output.includes('\n')) resolve(Number(output.trim()));
    });
  });

  return { main, childPid };
}

async function runInstaller(fixture: ReturnType<typeof makeFixture>, oldPid: number, openMode: 'healthy' | 'never'): Promise<number | null> {
  const stubs = path.join(fixture.root, 'stubs');
  const child = spawn('/bin/sh', [
    fixture.helperPath,
    String(oldPid),
    fixture.appPath,
    fixture.stagedPath,
    fixture.logPath,
    fixture.healthDir,
    targetVersion,
    '1', // force old-pid timeout in the process-tree test
    '1', // short SIGTERM grace for the process-tree test
    '10',
    '0',
    '1', // a missing process/marker must immediately roll back
  ], {
    stdio: 'ignore',
    env: {
      ...process.env,
      PATH: `${ stubs }:${ process.env.PATH ?? '' }`,
      OPEN_TRACE: fixture.openTrace,
      OPEN_MODE: openMode,
      TARGET_VERSION: targetVersion,
      HEALTH_DIR: fixture.healthDir,
    },
  });
  return await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code));
  });
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('macOS installer shell helper', () => {
  // risk: update availability — a successful LaunchServices open is insufficient without the new app's health handshake.
  it('keeps the rollback bundle until the new app writes its healthy marker', async() => {
    const fixture = makeFixture('healthy');
    const code = await runInstaller(fixture, await endedPid('/bin/sh', ['-c', 'exit 0']), 'healthy');

    expect(code).toBe(0);
    expect(fs.readFileSync(path.join(fixture.appPath, 'version'), 'utf8')).toBe(targetVersion);
    expect(fs.existsSync(path.join(fixture.healthDir, `${ targetVersion }.ok`))).toBe(true);
    expect(fs.existsSync(path.join(path.dirname(fixture.appPath), '.Sulla Desktop.app.previous'))).toBe(false);
    expect(fs.readFileSync(fixture.logPath, 'utf8')).toContain('new application reported healthy');
  });

  // risk: rollback recovery — a launch without the core-services marker must restore and relaunch the previous bundle.
  it('restores and relaunches the previous app when no healthy marker appears', async() => {
    const fixture = makeFixture('never');
    const code = await runInstaller(fixture, await endedPid('/bin/sh', ['-c', 'exit 0']), 'never');

    expect(code).toBe(1);
    expect(fs.readFileSync(path.join(fixture.appPath, 'version'), 'utf8')).toBe('1.0.0');
    expect(fs.readFileSync(path.join(fixture.healthDir, `${ targetVersion }.failed`), 'utf8')).toMatch(/(did not report core-services health|repeatedly exited before core services became ready)/);
    expect(fs.readFileSync(fixture.openTrace, 'utf8').trim().split('\n')).toEqual([targetVersion, '1.0.0']);
    expect(fs.readFileSync(fixture.logPath, 'utf8')).toContain('relaunching restored application with open -n');
  });

  // risk: restart recovery — an old main process that ignores SIGTERM must receive SIGKILL before the bundle swap continues.
  it('force-kills an old process after its grace period and then continues installation', async() => {
    const fixture = makeFixture('healthy');
    const stubborn: ChildProcess = spawn(process.execPath, ['-e', [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "process.on(\\\"SIGTERM\\\", () => {}); setInterval(() => {}, 1000)"], { stdio: "ignore" });',
      'console.log(child.pid);',
      'process.on("SIGTERM", () => {});',
      'setInterval(() => {}, 1000);',
    ].join(' ')], { stdio: ['ignore', 'pipe', 'ignore'] });
    stubborn.stdout?.setEncoding('utf8');
    const stubbornChildPid = await new Promise<number>((resolve, reject) => {
      let output = '';

      stubborn.once('error', reject);
      stubborn.stdout?.on('data', (chunk: string) => {
        output += chunk;
        if (output.includes('\n')) resolve(Number(output.trim()));
      });
    });
    const stubbornExit = new Promise<void>(resolve => stubborn.once('exit', () => resolve()));

    try {
      const code = await runInstaller(fixture, stubborn.pid!, 'healthy');

      expect(code).toBe(0);
      expect(fs.readFileSync(path.join(fixture.appPath, 'version'), 'utf8')).toBe(targetVersion);
      const log = fs.readFileSync(fixture.logPath, 'utf8');

      expect(log).toContain('sending SIGTERM to its process tree');
      expect(log).toContain('old application process tree survived SIGTERM; sending SIGKILL');
      expect(log).toContain('old application process tree exited after forced termination');
      expect(log.split('sent SIGKILL to process').length - 1).toBeGreaterThanOrEqual(2);
    } finally {
      if (stubborn.exitCode === null && stubborn.signalCode === null) stubborn.kill('SIGKILL');
      await stubbornExit;
      try { process.kill(stubbornChildPid, 'SIGKILL') } catch { /* already exited with its parent */ }
    }
  });

  // risk: child-process recovery — terminating the Electron main PID must not leave helpers alive or block the whole-bundle swap.
  it('force-kills child helpers that survive after the old main process exits', async() => {
    const fixture = makeFixture('healthy');
    const { main, childPid } = await spawnMainWithStubbornChild();
    const mainExit = new Promise<void>(resolve => main.once('exit', () => resolve()));

    try {
      const code = await runInstaller(fixture, main.pid!, 'healthy');

      expect(code).toBe(0);
      expect(fs.readFileSync(path.join(fixture.appPath, 'version'), 'utf8')).toBe(targetVersion);
      const log = fs.readFileSync(fixture.logPath, 'utf8');

      expect(log).toContain('main process exited while child helper processes remained; continuing process-tree shutdown');
      expect(log).toContain(`sent SIGKILL to process ${ childPid }`);
      expect(log).toContain('old application process tree exited after forced termination');
    } finally {
      if (main.exitCode === null && main.signalCode === null) main.kill('SIGKILL');
      await mainExit;
      try { process.kill(childPid, 'SIGKILL') } catch { /* already exited with its parent */ }
    }
  });
});

describe('macOS installer quarantine step', () => {
  // risk: update availability — a read-only bundled file made xattr fail, rolling back and retrying every few minutes.
  it('continues to the health check when xattr cannot clear every file', async() => {
    const fixture = makeFixture('healthy');
    fs.writeFileSync(path.join(fixture.root, 'stubs', 'xattr'), '#!/bin/sh\necho "xattr: [Errno 13] Permission denied" >&2\nexit 1\n', { mode: 0o700 });
    const code = await runInstaller(fixture, await endedPid('/bin/sh', ['-c', 'exit 0']), 'healthy');
    const log = fs.readFileSync(fixture.logPath, 'utf8');

    expect(code).toBe(0);
    expect(log).toContain('could not clear quarantine from every file');
    expect(log).toContain('installation complete for 2.0.0');
    expect(log).not.toContain('restoring previous application bundle');
  });
});

describe('stale update stage cleanup', () => {
  // risk: update availability — one leftover stage with an app.asar blocked every later macOS update (ENOTEMPTY).
  it('removes leftover stages that contain an app.asar and keeps the installed app', async() => {
    const appParent = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-stale-stage-'));
    tempDirs.push(appParent);
    const resources = path.join(appParent, '.sulla-update-1.7.7-nightly.20261102.10', 'Sulla Desktop.app', 'Contents', 'Resources');
    fs.mkdirSync(resources, { recursive: true });
    fs.writeFileSync(path.join(resources, 'app.asar'), 'asar');
    fs.mkdirSync(path.join(appParent, 'Sulla Desktop.app'));

    await cleanStaleStages(appParent);

    expect(fs.readdirSync(appParent)).toEqual(['Sulla Desktop.app']);
  });
});

describe('MAC_INSTALL_SCRIPT bash 3.2 compatibility', () => {
  // macOS /bin/sh is bash 3.2. It misparses a case pattern ")" inside a
  // multi-line $( ... ), which broke the helper on a real Mac while Linux shells
  // parsed it fine. Keep case statements out of command substitutions.
  it('has no case statement inside a multi-line command substitution', () => {
    const offenders: string[] = [];
    let depth = 0;

    MAC_INSTALL_SCRIPT.split('\n').forEach((line, index) => {
      if (depth > 0 && /\bcase\b/.test(line)) offenders.push(`${ index + 1 }: ${ line.trim() }`);
      if (/\$\([^)]*$/.test(line)) depth += 1;
      else if (depth > 0 && /^\s*\w*\)/.test(line)) depth -= 1;
    });

    expect(offenders).toEqual([]);
  });

  it('parses with /bin/sh -n', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-install-parse-'));
    const file = path.join(dir, 'install.sh');

    fs.writeFileSync(file, MAC_INSTALL_SCRIPT);
    const result = spawnSync('/bin/sh', ['-n', file], { encoding: 'utf8' });

    fs.rmSync(dir, { recursive: true, force: true });
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });
});
