#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// Rebrand guard: the company is Praxeic, so a new reference to the old org name must not slip in.
// Runs `git grep -I -n -i <old name>` and fails on any hit that is not matched by a reviewed entry in
// merchantprotocol-allowlist.json. Each entry is { path (glob), pattern? (regex on the line), reason }.
// An entry that matches no hit is stale and also fails, so the list always equals the real exceptions.
//
// Usage: node scripts/architecture-guard/MerchantProtocolGuard.mjs [--list]

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Built from pieces so this file does not need a blanket allowlist entry for its own source line.
const OLD_NAME = ['merchant', 'protocol'].join('');

export class MerchantProtocolGuard {
  static ALLOWLIST_FILE = 'scripts/architecture-guard/merchantprotocol-allowlist.json';

  /** @param {{ root: string, allowlist: Array<{path: string, pattern?: string, reason: string, optional?: boolean}> }} options */
  constructor({ root, allowlist }) {
    this.root = root;
    this.entries = allowlist.map(entry => ({
      ...entry,
      pathRe: MerchantProtocolGuard.globToRegExp(entry.path),
      lineRe: entry.pattern ? new RegExp(entry.pattern) : null,
      used: 0,
    }));
  }

  static fromRepo(root) {
    const raw = JSON.parse(readFileSync(path.join(root, MerchantProtocolGuard.ALLOWLIST_FILE), 'utf8'));

    return new MerchantProtocolGuard({ root, allowlist: raw.entries });
  }

  /** `**` crosses folders, `*` stays inside one folder, `?` is one character. */
  static globToRegExp(glob) {
    let out = '';

    for (let i = 0; i < glob.length; i++) {
      const c = glob[i];

      if (c === '*' && glob[i + 1] === '*') {
        out += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else if (c === '*') out += '[^/]*';
      else if (c === '?') out += '[^/]';
      else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }

    return new RegExp(`^${ out }$`);
  }

  /** @returns {Array<{file: string, line: number, text: string}>} every tracked-file hit */
  grep() {
    let stdout = '';

    try {
      stdout = execFileSync('git', ['grep', '-I', '-n', '-i', '-e', OLD_NAME], { cwd: this.root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    } catch (error) {
      if (error.status !== 1) throw error; // 1 = no matches
    }

    return stdout.split('\n').filter(Boolean).map((row) => {
      const [, file, line, text] = /^([^:]+):(\d+):(.*)$/.exec(row);

      return { file, line: Number(line), text };
    });
  }

  allowedBy(hit) {
    return this.entries.find(entry => entry.pathRe.test(hit.file) && (!entry.lineRe || entry.lineRe.test(hit.text)));
  }

  /** @returns {{ errors: string[], hits: number, allowed: number }} */
  check() {
    const errors = [];
    const hits = this.grep();
    let allowed = 0;

    for (const entry of this.entries) {
      if (!entry.reason || !entry.reason.trim()) errors.push(`allowlist entry for "${ entry.path }" has no reason`);
    }
    for (const hit of hits) {
      const entry = this.allowedBy(hit);

      if (entry) {
        entry.used++;
        allowed++;
      } else {
        errors.push(`${ hit.file }:${ hit.line }: references the old org name. Use praxeic, or add a narrow reviewed entry (path + pattern + reason) to ${ MerchantProtocolGuard.ALLOWLIST_FILE }.`);
      }
    }
    for (const entry of this.entries) {
      if (!entry.used && !entry.optional) errors.push(`stale allowlist entry (matches nothing, remove it): path=${ entry.path }${ entry.pattern ? ` pattern=${ entry.pattern }` : '' }`);
    }

    return { errors, hits: hits.length, allowed };
  }

  static main(root = process.cwd()) {
    const { errors, hits, allowed } = MerchantProtocolGuard.fromRepo(root).check();

    if (errors.length) {
      console.error(`merchantprotocol-guard: ${ errors.length } problem(s)\n${ errors.map(e => `  ${ e }`).join('\n') }`);

      return 1;
    }
    console.log(`merchantprotocol-guard: OK (${ hits } hit(s), all ${ allowed } on the reviewed allowlist)`);

    return 0;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = MerchantProtocolGuard.main();
}
