#!/usr/bin/env node
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// electron-builder 26.4.0 (app-builder-lib) creates a temporary signing
// keychain with a random password, then calls
//   security set-key-partition-list ... -k <password> <keychain>
// passing the .p12 import password instead of that keychain password. Our
// .p12 has no password, so -k is empty. macOS 15 tolerated it; macOS 26 (the
// arm64 re-run pool) rejects it with "SecKeychainUnlock: The user name or
// passphrase you entered is not correct" and `yarn package` fails before
// signing. app-builder-lib 26.18.x fixed this upstream by passing the keychain
// password. This applies the same three-line fix to the installed copy and is
// a no-op once the dependency already contains it.
//
// Usage: node scripts/patch-electron-builder-keychain.mjs [repoRoot]

import fs from 'node:fs';
import path from 'node:path';

class KeychainPasswordPatch {
  static RELATIVE_FILE = path.join('app-builder-lib', 'out', 'codeSign', 'macCodeSign.js');

  static REPLACEMENTS = [
    [
      'return await importCerts(keychainFile, certPaths, cscPasswords);',
      'return await importCerts(keychainFile, certPaths, cscPasswords, keychainPassword);',
    ],
    [
      'async function importCerts(keychainFile, paths, keyPasswords) {',
      'async function importCerts(keychainFile, paths, keyPasswords, keychainPassword) {',
    ],
    [
      '"set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", password, keychainFile]',
      '"set-key-partition-list", "-S", "apple-tool:,apple:", "-s", "-k", keychainPassword, keychainFile]',
    ],
  ];

  constructor(filePath) {
    this.filePath = filePath;
  }

  isFixed(source) {
    return source.includes('"-k", keychainPassword, keychainFile]') &&
      source.includes('importCerts(keychainFile, certPaths, cscPasswords, keychainPassword)');
  }

  apply() {
    const source = fs.readFileSync(this.filePath, 'utf8');

    if (this.isFixed(source)) {
      return 'already fixed';
    }
    let patched = source;

    for (const [before, after] of KeychainPasswordPatch.REPLACEMENTS) {
      const count = patched.split(before).length - 1;

      if (count !== 1) {
        throw new Error(`${ this.filePath }: expected exactly one "${ before }", found ${ count }. electron-builder changed; re-check the keychain fix.`);
      }
      patched = patched.replace(before, after);
    }
    fs.writeFileSync(this.filePath, patched);

    return 'patched';
  }
}

class KeychainPatchRunner {
  constructor(repoRoot) {
    this.repoRoot = repoRoot;
  }

  findTargets(dir = path.join(this.repoRoot, 'node_modules'), found = []) {
    const candidate = path.join(dir, KeychainPasswordPatch.RELATIVE_FILE);

    if (fs.existsSync(candidate)) {
      found.push(candidate);
    }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) {
        continue;
      }
      const nested = path.join(dir, entry.name, 'node_modules');

      if (entry.name.startsWith('@')) {
        for (const scoped of fs.readdirSync(path.join(dir, entry.name), { withFileTypes: true })) {
          const scopedNested = path.join(dir, entry.name, scoped.name, 'node_modules');

          if (scoped.isDirectory() && fs.existsSync(scopedNested)) {
            this.findTargets(scopedNested, found);
          }
        }
      } else if (fs.existsSync(nested)) {
        this.findTargets(nested, found);
      }
    }

    return found;
  }

  run() {
    const targets = this.findTargets();

    if (targets.length === 0) {
      throw new Error(`No ${ KeychainPasswordPatch.RELATIVE_FILE } under ${ this.repoRoot }/node_modules; run yarn install first.`);
    }
    for (const target of targets) {
      console.log(`${ new KeychainPasswordPatch(target).apply() }: ${ path.relative(this.repoRoot, target) }`);
    }
  }
}

new KeychainPatchRunner(path.resolve(process.argv[2] ?? process.cwd())).run();
