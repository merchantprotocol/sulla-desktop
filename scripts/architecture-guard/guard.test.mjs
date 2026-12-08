// SPDX-License-Identifier: GPL-2.0-or-later
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';

test('the real guard accepts a production source file over 400 lines', () => {
  // risk: CI delivery — long files must not fail a job solely because of their line count.
  const root = mkdtempSync(path.join(tmpdir(), 'architecture-guard-long-file-'));
  const guardDir = path.join(root, 'scripts', 'architecture-guard');
  try {
    execFileSync('git', ['init', '--quiet'], { cwd: root, stdio: 'ignore' });
    mkdirSync(guardDir, { recursive: true });
    copyFileSync(new URL('./guard.mjs', import.meta.url), path.join(guardDir, 'guard.mjs'));
    copyFileSync(new URL('./FrozenFileGuard.mjs', import.meta.url), path.join(guardDir, 'FrozenFileGuard.mjs'));
    writeFileSync(path.join(root, 'over-400.ts'), `${Array.from({ length: 401 }, (_, i) => `// line ${i + 1}`).join('\n')}\n`);
    execFileSync('git', ['add', 'over-400.ts', 'scripts/architecture-guard'], { cwd: root, stdio: 'ignore' });

    const result = spawnSync(process.execPath, ['scripts/architecture-guard/guard.mjs'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, GUARD_BASE_REF: '' },
    });

    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /architecture-guard: OK/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
