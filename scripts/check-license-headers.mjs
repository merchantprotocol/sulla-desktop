// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { extname } from 'node:path';
import { pathToFileURL } from 'node:url';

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
const FAIR_CODE_PATTERN = new RegExp(['Sulla', 'Fair-Code'].join('[ -]'), 'i');
const SPDX_PATTERN = /SPDX-License-Identifier:\s*([^\s*<>]+)/;
// Praxeic Inc holds the copyright since the Dec 2026 IP transfer; new headers must not name the former holder.
// Matches the attribution form only ("Copyright (c) <years> <former holder>"), not prose that mentions both words.
const FORMER_HOLDER_PATTERN = /copyright\s*(?:\(c\)|©)?\s*(?:\d{4}(?:\s*[-–,]\s*\d{4})*,?\s*)?Merchant Protocol,? LLC/i;

/**
 * Checks that every tracked source file declares a GPL-compatible SPDX identifier, either in its
 * first 40 lines or in a REUSE-style `<file>.license` sidecar. The sidecar exists for files whose
 * bytes can't change (shipped migrations are hash-pinned by backup restore); it is held to the
 * same identifier rules as an inline header.
 */
export class LicenseHeaderScanner {
  /** Historical changelog entries and verbatim quotes of other repositories keep their original wording. */
  static FORMER_HOLDER_ALLOWLIST = Object.freeze([
    'CHANGELOG.md',
    'pkg/sulla-desktop/agent/tests/Feature/ServerEnrollment/fixtures/device-proof-vectors.json',
  ]);

  /** @param {{ read(file: string): string | null }} files  `read` returns null for a missing or binary file. */
  constructor(files) {
    this.files = files;
  }

  scan(tracked) {
    const errors = [];
    for (const file of tracked) {
      const contents = this.files.read(file);
      if (contents === null) continue;

      if (!THIRD_PARTY_NOTICE_ALLOWLIST.has(file) && FAIR_CODE_PATTERN.test(contents)) {
        errors.push(`${file}: mentions the removed non-GPL license`);
      }
      if (!LicenseHeaderScanner.FORMER_HOLDER_ALLOWLIST.includes(file) && FORMER_HOLDER_PATTERN.test(contents)) {
        errors.push(`${file}: copyright line names the former holder; the holder is Praxeic Inc`);
      }
      if (!SOURCE_EXTENSIONS.has(extname(file).toLowerCase())) continue;

      const declaration = this.declaration(file, contents);
      if (!declaration) {
        errors.push(`${file}: tracked source file has no SPDX-License-Identifier in its first 40 lines or in ${file}.license`);
      } else if (!GPL_COMPATIBLE_IDENTIFIERS.has(declaration.identifier)) {
        errors.push(`${declaration.source}: SPDX identifier ${declaration.identifier} is not on the GPL-compatible allowlist`);
      }
    }
    return errors;
  }

  /** The inline header wins; otherwise the `<file>.license` sidecar, if one exists. */
  declaration(file, contents) {
    const inline = this.identifierIn(contents);
    if (inline) return { identifier: inline, source: file };
    const sidecar = this.files.read(`${file}.license`);
    const fromSidecar = sidecar === null ? null : this.identifierIn(sidecar);
    return fromSidecar ? { identifier: fromSidecar, source: `${file}.license` } : null;
  }

  identifierIn(text) {
    const match = text.split(/\r?\n/, 40).join('\n').match(SPDX_PATTERN);
    return match ? match[1] : null;
  }
}

class GitWorkingTreeFiles {
  read(file) {
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null; // Missing or binary file.
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const tracked = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' })
    .split('\0')
    .filter(Boolean);
  const errors = new LicenseHeaderScanner(new GitWorkingTreeFiles()).scan(tracked);

  if (errors.length) {
    console.error(`License scan failed with ${errors.length} issue(s):`);
    for (const error of errors) console.error(`- ${error}`);
    process.exit(1);
  }
  console.log(`License scan passed: ${tracked.length} tracked files; source headers and Fair-Code references verified.`);
}
