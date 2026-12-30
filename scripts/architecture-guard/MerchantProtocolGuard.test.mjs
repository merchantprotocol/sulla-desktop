// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { MerchantProtocolGuard } from './MerchantProtocolGuard.mjs';

const OLD = ['merchant', 'protocol'].join('');

function repoWith(files) {
  const root = mkdtempSync(path.join(tmpdir(), 'rebrand-guard-'));

  execFileSync('git', ['init', '--quiet'], { cwd: root });
  for (const [file, body] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    writeFileSync(path.join(root, file), body);
  }
  execFileSync('git', ['add', '-A'], { cwd: root });

  return root;
}

// Story: A new reference to the old org name fails CI so the praxeic rebrand cannot regress
// Asked: 2026-12-29 · Source: Epic B (rebrand leftovers) brief, release 1.9.0 (B6)
// Catches: a PR adding the old org name that the guard lets through, or an allowlist entry that blankets a whole folder
test('fails a new old-name reference, in any case, and passes only reviewed narrow entries', () => {
  const root = repoWith({
    'src/new.ts': `const url = 'https://github.com/${ OLD.toUpperCase() }/sulla-desktop';\n`,
    'src/host.ts': `export const HOST = 'sulla-workers.${ OLD }.workers.dev';\n`,
    'CHANGELOG.md': `- moved from ${ OLD }\n`,
    'src/clean.ts': 'export const ok = 1;\n',
  });

  try {
    const guard = new MerchantProtocolGuard({
      root,
      allowlist: [
        { path: 'CHANGELOG*', reason: 'history' },
        { path: 'src/host.ts', pattern: `workers\\.dev`, reason: 'cloud host pending Epic C' },
      ],
    });
    const { errors } = guard.check();

    assert.equal(errors.length, 1, errors.join('\n'));
    assert.match(errors[0], /^src\/new\.ts:1:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a pattern-scoped entry does not pass other lines in the same file, and stale entries fail', () => {
  const root = repoWith({ 'src/host.ts': `a = 'x.${ OLD }.workers.dev';\nb = 'github.com/${ OLD }/x';\n` });

  try {
    const { errors } = new MerchantProtocolGuard({
      root,
      allowlist: [
        { path: 'src/host.ts', pattern: 'workers\\.dev', reason: 'host' },
        { path: 'gone/**', reason: 'nothing here' },
      ],
    }).check();

    assert.equal(errors.length, 2, errors.join('\n'));
    assert.ok(errors.some(e => e.startsWith('src/host.ts:2:')));
    assert.ok(errors.some(e => e.startsWith('stale allowlist entry')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('glob: ** crosses folders, * does not', () => {
  assert.ok(MerchantProtocolGuard.globToRegExp('a/**/x.ts').test('a/b/c/x.ts'));
  assert.ok(MerchantProtocolGuard.globToRegExp('a/*.ts').test('a/x.ts'));
  assert.ok(!MerchantProtocolGuard.globToRegExp('a/*.ts').test('a/b/x.ts'));
});
