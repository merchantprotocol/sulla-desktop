// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

const SOURCE_EXTENSIONS = new Set([
  '.applescript', '.bash', '.c', '.cc', '.cjs', '.conf', '.cpp', '.css', '.entitlements',
  '.go', '.h', '.hpp', '.html', '.js', '.jsx', '.mjs', '.mod', '.mts', '.pbxproj',
  '.plist', '.py', '.rs', '.scss', '.sh', '.sql', '.swift', '.toml', '.ts',
  '.tsx', '.vue', '.work', '.yaml', '.yml',
]);
const GPL_COMPATIBLE_IDENTIFIERS = new Set([
  'GPL-2.0-or-later',
  'Apache-2.0',
  'MIT',
  'BSD-2-Clause',
  'BSD-3-Clause',
  'ISC',
]);
// These are notices/license texts, not source files. Keep third-party attribution intact.
const THIRD_PARTY_NOTICE_ALLOWLIST = new Set([
  'LICENSES/Apache-2.0.txt',
  'NOTICE.md',
]);
// Shipped Files migrations are hash-pinned: MigrationCatalog hashes each migration's raw SQL and
// IsolatedRestoreService refuses a backup whose recorded hash differs, so adding a header to one of
// these would break restore of every existing Files backup. Exactly these files, no glob; a new
// migration still needs its header before it ships.
const HASH_PINNED_SHIPPED_MIGRATIONS = new Set([
  'services/sulla-files/migrations/064_fuse_directory_paging.sql',
  'services/sulla-files/migrations/066_chunk_metadata_integrity.sql',
  'services/sulla-files/migrations/070_cloud_sync_org_key_status.sql',
  'services/sulla-files/migrations/071_fuse_change_journal.sql',
  'services/sulla-files/migrations/072_fuse_journal_snapshot_cursor.sql',
  'services/sulla-files/migrations/073_chunk_quarantine_audit.sql',
]);
const FAIR_CODE_PATTERN = new RegExp(['Sulla', 'Fair-Code'].join('[ -]'), 'i');
const SPDX_PATTERN = /SPDX-License-Identifier:\s*([^\s*<>]+)/;

const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
  .split('\0')
  .filter(Boolean);
const errors = [];

for (const file of tracked) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch {
    continue; // Binary file.
  }

  if (!THIRD_PARTY_NOTICE_ALLOWLIST.has(file) && FAIR_CODE_PATTERN.test(contents)) {
    errors.push(`${file}: mentions the removed non-GPL license`);
  }
  if (!SOURCE_EXTENSIONS.has(extname(file).toLowerCase()) || HASH_PINNED_SHIPPED_MIGRATIONS.has(file)) {
    continue;
  }

  const header = contents.split(/\r?\n/, 40).join('\n');
  const match = header.match(SPDX_PATTERN);
  if (!match) {
    errors.push(`${file}: tracked source file has no SPDX-License-Identifier in its first 40 lines`);
  } else if (!GPL_COMPATIBLE_IDENTIFIERS.has(match[1])) {
    errors.push(`${file}: SPDX identifier ${match[1]} is not on the GPL-compatible allowlist`);
  }
}

if (errors.length) {
  console.error(`License scan failed with ${errors.length} issue(s):`);
  for (const error of errors) console.error(`- ${error}`);
  process.exit(1);
}
console.log(`License scan passed: ${tracked.length} tracked files; source headers and Fair-Code references verified.`);
