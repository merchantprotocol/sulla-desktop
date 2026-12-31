#!/usr/bin/env node
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export class GitRepository {
  run(args) {
    return execFileSync('git', args, { encoding: 'utf8' }).trim();
  }

  isAncestor(ancestor, descendant = 'HEAD') {
    try { this.run(['merge-base', '--is-ancestor', ancestor, descendant]); return true } catch { return false }
  }

  commitDistance(ancestor, descendant = 'HEAD') {
    return Number(this.run(['rev-list', '--count', `${ ancestor }..${ descendant }`]));
  }

  manifestNames(commit = 'HEAD') {
    return new Set(this.manifestKeys(commit).map(key => key.slice(key.indexOf('/') + 1)));
  }

  /** Every manifest tool as `category/name`, the form the placement policy uses. */
  manifestKeys(commit = 'HEAD') {
    const root = BundledToolsParityGuard.manifestsRoot;
    const output = this.run(['grep', '-E', '^    name:', commit, '--', root]);
    return [...output.matchAll(/^[^:]+:([^:]+):\s*name:\s*['\"]([^'\"]+)['\"]/gm)]
      .map(([, file, name]) => `${ file.slice(root.length + 1).split('/')[0] }/${ name }`);
  }
}

export class BundledToolsParityGuard {
  static manifestPath = 'packaging/bundled-images.yaml';
  static manifestsRoot = 'pkg/sulla-desktop/agent/tools';
  static placementPolicyPath = 'pkg/sulla-desktop/agent/tools/tool-placement-policy.json';

  constructor(repository = new GitRepository(), readFile = readFileSync) {
    this.repository = repository;
    this.readFile = readFile;
  }

  pinnedCommit(manifest) {
    const match = manifest.match(/name:\s*sulla-tools,\s*source:\s*ghcr\.io\/praxeic\/sulla-tools:sha-([0-9a-f]{40})/);
    if (!match) throw new Error('sulla-tools must use an immutable sha-<40 hex> tag');
    return match[1];
  }

  verify() {
    const pinned = this.pinnedCommit(this.readFile(BundledToolsParityGuard.manifestPath, 'utf8'));
    if (!this.repository.isAncestor(pinned)) throw new Error(`Bundled sulla-tools commit ${ pinned } is not an ancestor of HEAD`);
    const distance = this.repository.commitDistance(pinned);
    const current = this.repository.manifestNames();
    const bundled = this.repository.manifestNames(pinned);
    // desktopOnly tools run in the desktop app and never belong in the tools image.
    // A name is exempt only when every HEAD tool carrying it is desktopOnly.
    const { desktopOnly } = JSON.parse(this.readFile(BundledToolsParityGuard.placementPolicyPath, 'utf8'));
    const eligible = new Set(this.repository.manifestKeys()
      .filter(key => !desktopOnly.includes(key))
      .map(key => key.slice(key.indexOf('/') + 1)));
    const missing = [...current].filter(name => !bundled.has(name) && eligible.has(name)).sort();
    if (missing.length) throw new Error(`Bundled sulla-tools manifests are missing: ${ missing.join(', ') }`);
    console.log(`bundled-tools-parity: OK (${ pinned.slice(0, 12) }, ${ distance } commits behind, ${ current.size } manifest tools)`);
  }
}

if (process.argv[1]?.endsWith('check-bundled-tools-parity.mjs')) new BundledToolsParityGuard().verify();
