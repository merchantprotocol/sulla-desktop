// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const wrapper = fileURLToPath(new URL('../yarn-cache-wrapper.sh', import.meta.url));
const sweep = fileURLToPath(new URL('../yarn-cache-sweep.sh', import.meta.url));
const entrypoint = fileURLToPath(new URL('../entrypoint.sh', import.meta.url));

/** A PID that no process holds: a child that already exited. */
function deadPid() {
  const result = spawnSync('sh', ['-c', 'echo $$']);
  return Number(String(result.stdout).trim());
}

/** Plants a per-call cache the way the wrapper builds it, owned by `pid`. */
function plantCallCache(cacheFolder, suffix, pid) {
  const dir = path.join(cacheFolder, `call.${ suffix }`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'cache-marker'), 'x');
  if (pid !== undefined) writeFileSync(path.join(dir, '.sulla-yarn-pid'), `${ pid }\n`);
  return dir;
}

function leftovers(cacheFolder) {
  return existsSync(cacheFolder) ? readdirSync(cacheFolder) : [];
}

function fixture(version = '1.22.22', exitCode = 0) {
  const root = mkdtempSync(path.join(os.tmpdir(), 'sulla-yarn-cache-wrapper-test-'));
  const corepack = path.join(root, 'corepack');
  writeFileSync(corepack, `#!/bin/sh
set -eu
[ "\${1:-}" = yarn ] || exit 91
shift
if [ "\${1:-}" = --version ]; then
  printf '%s\\n' "\${SULLA_TEST_YARN_VERSION:-${ version }}"
  exit 0
fi
if [ -n "\${SULLA_TEST_ARGS_FILE:-}" ]; then printf '%s\\0' "$@" > "$SULLA_TEST_ARGS_FILE"; fi
mkdir -p -- "$YARN_CACHE_FOLDER"
: > "$YARN_CACHE_FOLDER/cache-marker"
if [ -n "\${SULLA_TEST_RUN_ID:-}" ]; then
  printf 'start:%s\\n' "$SULLA_TEST_RUN_ID" >> "$SULLA_TEST_LOG"
  sleep \${SULLA_TEST_SLEEP:-0.05}
  printf 'end:%s\\n' "$SULLA_TEST_RUN_ID" >> "$SULLA_TEST_LOG"
fi
exit \${SULLA_TEST_EXIT_CODE:-${ exitCode }}
`);
  chmodSync(corepack, 0o755);
  const cacheFolder = path.join(root, 'yarn');
  return {
    argsFile: path.join(root, 'args.bin'),
    cacheFolder,
    corepack,
    logFile: path.join(root, 'order.log'),
    root,
    env: {
      ...process.env,
      YARN_CACHE_FOLDER: cacheFolder,
      SULLA_YARN_COREPACK_BIN: corepack,
      SULLA_YARN_CACHE_SWEEP_BIN: sweep,
      SULLA_TEST_ARGS_FILE: path.join(root, 'args.bin'),
      SULLA_TEST_YARN_VERSION: version,
      SULLA_TEST_EXIT_CODE: String(exitCode),
      SULLA_TEST_LOG: path.join(root, 'order.log'),
    },
  };
}

function runWrapper(environment, args = ['install']) {
  return spawnSync(wrapper, args, { encoding: 'utf8', env: environment });
}

function runWrapperAsync(environment) {
  return new Promise((resolve, reject) => {
    const child = spawn(wrapper, ['install'], { env: environment, stdio: 'pipe' });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', code => resolve({ code, stderr }));
  });
}

test('passes Yarn Classic a private per-call cache and mutex, then clears it', () => {
  // risk: disk exhaustion inside one worker
  const setup = fixture();
  try {
    const result = runWrapper(setup.env, ['install', '--frozen-lockfile']);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(setup.argsFile, 'utf8').split('\0').filter(Boolean);
    assert.equal(args.length, 6);
    assert.equal(args[0], '--cache-folder');
    assert.match(args[1], new RegExp(`^${ setup.cacheFolder }/call\\.[A-Za-z0-9]{6}$`));
    assert.deepEqual(args.slice(2), ['--mutex', `file:${ args[1] }/.sulla-yarn-mutex`, 'install', '--frozen-lockfile']);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('clears the cache even when Yarn Classic fails', () => {
  // risk: a failed install leaves multi-gigabyte downloads in a retained worker layer
  const setup = fixture('1.22.22', 17);
  try {
    const result = runWrapper(setup.env);
    assert.equal(result.status, 17);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('does not add Yarn Classic flags to a non-classic Corepack Yarn', () => {
  // risk: package-manager compatibility — Yarn Berry must keep its own cache flags
  const setup = fixture('4.5.0');
  try {
    const result = runWrapper(setup.env, ['install']);
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(setup.argsFile, 'utf8').split('\0').filter(Boolean);
    assert.deepEqual(args, ['install']);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('refuses a cache path outside the container-local temporary root', () => {
  // risk: cleanup scope — an environment override must not remove a workspace or host bind
  const setup = fixture();
  const sentinel = path.join(setup.root, 'must-survive');
  writeFileSync(sentinel, 'keep');
  try {
    const result = runWrapper({ ...setup.env, YARN_CACHE_FOLDER: sentinel });
    assert.equal(result.status, 64);
    assert.match(result.stderr, /container-local temporary directory/);
    assert.equal(readFileSync(sentinel, 'utf8'), 'keep');
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('runs simultaneous Yarn Classic calls independently with separate caches', async() => {
  // risk: a long-running yarn command (dev server, watcher) must not block or break another call
  const setup = fixture();
  try {
    const long = runWrapperAsync({ ...setup.env, SULLA_TEST_RUN_ID: 'long', SULLA_TEST_SLEEP: '1' });
    await new Promise(resolve => setTimeout(resolve, 200));
    const short = await runWrapperAsync({ ...setup.env, SULLA_TEST_RUN_ID: 'short', SULLA_TEST_ARGS_FILE: '' });
    assert.equal(short.code, 0, short.stderr);
    const midway = readFileSync(setup.logFile, 'utf8').trim().split('\n');
    assert.deepEqual(midway, ['start:long', 'start:short', 'end:short']);
    const finished = await long;
    assert.equal(finished.code, 0, finished.stderr);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('sweeps an orphaned call cache whose wrapper died on the next Yarn call', () => {
  // risk: disk exhaustion — a killed call or a stopped container strands a multi-GB cache forever
  const setup = fixture();
  try {
    plantCallCache(setup.cacheFolder, 'orphan', deadPid());
    plantCallCache(setup.cacheFolder, 'nopid1');
    plantCallCache(setup.cacheFolder, 'reusedpid', `${ process.pid } 1`);
    const staleStaging = path.join(setup.cacheFolder, '.new.stale1');
    mkdirSync(staleStaging);
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(staleStaging, old, old);
    const result = runWrapper(setup.env);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('never sweeps the call cache of a Yarn call that is still running', async() => {
  // risk: a concurrent install must not lose its cache mid-download to another call's sweep
  const setup = fixture();
  try {
    const live = plantCallCache(setup.cacheFolder, 'living', process.pid);
    const freshStaging = path.join(setup.cacheFolder, '.new.fresh1');
    mkdirSync(freshStaging);
    const long = runWrapperAsync({ ...setup.env, SULLA_TEST_RUN_ID: 'long', SULLA_TEST_SLEEP: '1' });
    for (let waited = 0; !existsSync(setup.logFile) && waited < 5000; waited += 25) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    const running = leftovers(setup.cacheFolder).filter(name => name.startsWith('call.') && name !== 'call.living');
    assert.equal(running.length, 1);
    const short = await runWrapperAsync({ ...setup.env, SULLA_TEST_ARGS_FILE: '' });
    assert.equal(short.code, 0, short.stderr);
    assert.ok(existsSync(path.join(setup.cacheFolder, running[0], 'cache-marker')), 'live call cache was swept');
    assert.ok(existsSync(path.join(live, 'cache-marker')), 'live planted cache was swept');
    assert.ok(existsSync(freshStaging), 'a cache being created was swept');
    const finished = await long;
    assert.equal(finished.code, 0, finished.stderr);
    assert.deepEqual(leftovers(setup.cacheFolder).sort(), ['.new.fresh1', 'call.living']);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('sweep --all clears every call cache and refuses paths outside the allowlist', () => {
  // risk: cleanup scope — the before-stop sweep must clear live caches but never a workspace
  const setup = fixture();
  try {
    plantCallCache(setup.cacheFolder, 'living', process.pid);
    mkdirSync(path.join(setup.cacheFolder, '.new.fresh1'));
    const result = spawnSync(sweep, ['--all'], { encoding: 'utf8', env: setup.env });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
    const sentinel = path.join(setup.root, 'must-survive');
    plantCallCache(sentinel, 'keep');
    const refused = spawnSync(sweep, ['--all', sentinel], { encoding: 'utf8', env: setup.env });
    assert.equal(refused.status, 64);
    assert.ok(existsSync(path.join(sentinel, 'call.keep', 'cache-marker')));
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});

test('the container entrypoint clears orphaned call caches on boot', () => {
  // risk: a restarted container keeps the caches its previous run stranded
  const setup = fixture();
  try {
    plantCallCache(setup.cacheFolder, 'orphan', deadPid());
    plantCallCache(setup.cacheFolder, 'reused', process.pid);
    const bin = path.join(setup.root, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'sleep'), 0o755);
    const result = spawnSync('sh', [entrypoint], {
      encoding: 'utf8',
      env: { ...setup.env, PATH: `${ bin }:${ process.env.PATH }`, SULLA_AGENT_MODE: 'transport', SULLA_AGENT_MANAGED: '' },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(leftovers(setup.cacheFolder), []);
  } finally {
    rmSync(setup.root, { recursive: true, force: true });
  }
});
