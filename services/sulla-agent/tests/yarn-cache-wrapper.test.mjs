// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const wrapper = fileURLToPath(new URL('../yarn-cache-wrapper.sh', import.meta.url));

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
