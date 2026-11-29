// SPDX-License-Identifier: GPL-2.0-or-later
// Run: node --test scripts/check-license-headers.test.mjs
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { LicenseHeaderScanner } from './check-license-headers.mjs';

/** In-memory tracked files: path -> contents. A path that isn't in the map reads as missing. */
class MemoryFiles {
  constructor(files) { this.files = new Map(Object.entries(files)); }
  read(file) { return this.files.has(file) ? this.files.get(file) : null; }
}

const MIGRATION = 'services/sulla-files/migrations/064_fuse_directory_paging.sql';
const SQL = 'CREATE TABLE t (id int);\n';
const scan = (files, tracked = Object.keys(files).filter(file => !file.endsWith('.license'))) => new LicenseHeaderScanner(new MemoryFiles(files)).scan(tracked);

test('a hash-pinned file without an inline header passes when its .license sidecar declares an allowed identifier', () => {
  // risk: data integrity, because a shipped migration must keep its exact bytes for backup restore hashes.
  assert.deepEqual(scan({ [MIGRATION]: SQL, [`${MIGRATION}.license`]: 'SPDX-License-Identifier: GPL-2.0-or-later\n' }), []);
});

test('a source file with neither an inline header nor a sidecar fails', () => {
  // risk: licensing, because an undeclared source file must never pass the scan.
  const errors = scan({ [MIGRATION]: SQL });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /has no SPDX-License-Identifier in its first 40 lines or in .*064_fuse_directory_paging\.sql\.license/);
});

test('a sidecar with an identifier outside the GPL-compatible allowlist fails and names the sidecar', () => {
  // risk: licensing, because the sidecar must meet the same identifier rules as an inline header.
  const errors = scan({ [MIGRATION]: SQL, [`${MIGRATION}.license`]: 'SPDX-License-Identifier: LicenseRef-Proprietary\n' });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /064_fuse_directory_paging\.sql\.license: SPDX identifier LicenseRef-Proprietary is not on the GPL-compatible allowlist/);
});

test('a sidecar with no SPDX line fails like a missing declaration', () => {
  // risk: licensing, because an empty or malformed sidecar must not count as a declaration.
  assert.equal(scan({ [MIGRATION]: SQL, [`${MIGRATION}.license`]: 'GPL\n' }).length, 1);
});

test('inline headers keep working and a bad inline identifier still fails', () => {
  // risk: licensing, so the existing inline rule stays as strict as before.
  assert.deepEqual(scan({ 'src/a.ts': '// SPDX-License-Identifier: GPL-2.0-or-later\nexport {};\n' }), []);
  assert.match(scan({ 'src/b.ts': '// SPDX-License-Identifier: SSPL-1.0\n' })[0], /src\/b\.ts: SPDX identifier SSPL-1\.0/);
});
