#!/usr/bin/env node
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Reports bundled GHCR pins that lag the image workflows' own push.paths.
// Registry checks fail only when a published replacement exists (or the pin
// itself is unpublished); inputs without a built replacement are warnings.

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export class ImageGitRepository {
  constructor(root = process.cwd(), exec = execFileSync) {
    this.root = root;
    this.exec = exec;
  }

  run(args) {
    return this.exec('git', ['-C', this.root, ...args], { encoding: 'utf8' }).trim();
  }

  commitExists(sha) {
    try { this.run(['cat-file', '-e', `${ sha }^{commit}`]); return true } catch { return false }
  }

  isAncestor(ancestor, descendant) {
    try { this.run(['merge-base', '--is-ancestor', ancestor, descendant]); return true } catch { return false }
  }

  lastCommitTouching(paths, ref = 'HEAD') {
    const out = this.run(['log', '-1', '--format=%H', ref, '--', ...this.pathspecs(paths)]);
    return out || null;
  }

  commitsBetween(from, to, paths = []) {
    const args = ['log', '--format=%H%x09%s', `${ from }..${ to }`];
    if (paths.length) args.push('--', ...this.pathspecs(paths));
    const out = this.run(args);
    return out.split('\n').filter(Boolean).map(line => {
      const [sha, ...subject] = line.split('\t');
      return { sha, subject: subject.join('\t') };
    });
  }

  pathspecs(paths) {
    return paths.map(path => `:(glob)${ path }`);
  }
}

// Anonymous pull-scope lookups against the GHCR v2 API.
export class GhcrManifestRegistry {
  static origin = 'https://ghcr.io';
  static manifestAccept = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');

  constructor(fetchImpl = globalThis.fetch) {
    this.fetch = fetchImpl;
  }

  async tokenFor(repository) {
    const response = await this.fetch(`${ GhcrManifestRegistry.origin }/token?scope=repository:${ repository }:pull`);
    if (!response.ok) throw new Error(`GHCR token request for ${ repository } failed: HTTP ${ response.status }`);
    const { token } = await response.json();
    return token;
  }

  async hasTag(repository, tag) {
    const token = await this.tokenFor(repository);
    const response = await this.fetch(`${ GhcrManifestRegistry.origin }/v2/${ repository }/manifests/${ tag }`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${ token }`, Accept: GhcrManifestRegistry.manifestAccept },
    });
    if (response.status === 404) return false;
    if (!response.ok) throw new Error(`GHCR manifest lookup for ${ repository }:${ tag } failed: HTTP ${ response.status }`);
    return true;
  }

  async listTags(repository) {
    const token = await this.tokenFor(repository);
    let url = `${ GhcrManifestRegistry.origin }/v2/${ repository }/tags/list?n=1000`;
    const visited = new Set();
    const tags = new Set();
    while (url && !visited.has(url)) {
      visited.add(url);
      const response = await this.fetch(url, { headers: { Authorization: `Bearer ${ token }` } });
      if (!response.ok) throw new Error(`GHCR tag listing for ${ repository } failed: HTTP ${ response.status }`);
      const payload = await response.json();
      for (const tag of payload.tags ?? []) tags.add(tag);
      const link = response.headers?.get?.('link') ?? response.headers?.get?.('Link') ?? '';
      const next = link.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
      url = next ? new URL(next[1], GhcrManifestRegistry.origin).href : null;
    }
    return [...tags];
  }
}

export class BundledImageManifestParser {
  static parse(manifest) {
    const images = [];
    for (const line of manifest.split(/\r?\n/)) {
      const match = line.match(/^\s*-\s*\{\s*name:\s*([\w-]+)\s*,\s*source:\s*['"]?ghcr\.io\/(merchantprotocol\/[\w-]+):([^,'"\s}]+)['"]?/);
      if (!match) continue;
      images.push({ name: match[1], repository: match[2], tag: match[3] });
    }
    return images;
  }
}

export class WorkflowPushPathParser {
  static parse(source) {
    const paths = [];
    const lines = source.split(/\r?\n/);
    let onIndent = null;
    let pushIndent = null;
    let pathsIndent = null;

    for (const raw of lines) {
      const line = this.withoutComment(raw);
      if (!line.trim()) continue;
      const indent = line.length - line.trimStart().length;
      const trimmed = line.trim();

      if (onIndent === null) {
        if (indent === 0 && /^on\s*:\s*$/.test(trimmed)) onIndent = indent;
        continue;
      }

      if (indent <= onIndent) {
        onIndent = indent === 0 && /^on\s*:\s*$/.test(trimmed) ? indent : null;
        pushIndent = null;
        pathsIndent = null;
        continue;
      }

      if (pushIndent === null) {
        const push = trimmed.match(/^push\s*:\s*$/);
        if (push && indent > onIndent) pushIndent = indent;
        continue;
      }

      if (indent <= pushIndent) {
        pushIndent = null;
        pathsIndent = null;
        continue;
      }

      if (pathsIndent !== null && indent > pathsIndent) {
        const item = trimmed.match(/^-\s*(.*?)\s*$/);
        if (item) paths.push(this.unquote(item[1]));
        continue;
      }
      if (pathsIndent !== null) pathsIndent = null;

      const pathEntry = trimmed.match(/^paths\s*:\s*(.*?)\s*$/);
      if (!pathEntry || indent <= pushIndent) continue;
      if (pathEntry[1].startsWith('[') && pathEntry[1].endsWith(']')) {
        paths.push(...this.parseFlowList(pathEntry[1]));
      } else if (!pathEntry[1]) {
        pathsIndent = indent;
      }
    }
    return [...new Set(paths)];
  }

  static parseFlowList(value) {
    const contents = value.slice(1, -1);
    const items = [];
    let item = '';
    let quote = null;
    let escaped = false;
    for (const character of contents) {
      if (escaped) {
        item += character;
        escaped = false;
        continue;
      }
      if (character === '\\' && quote === '"') {
        item += character;
        escaped = true;
        continue;
      }
      if (quote) {
        if (character === quote) quote = null;
        item += character;
        continue;
      }
      if (character === '"' || character === "'") {
        quote = character;
        item += character;
      } else if (character === ',') {
        if (item.trim()) items.push(this.unquote(item.trim()));
        item = '';
      } else {
        item += character;
      }
    }
    if (item.trim()) items.push(this.unquote(item.trim()));
    return items;
  }

  static withoutComment(line) {
    let quote = null;
    let escaped = false;
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      if (escaped) { escaped = false; continue }
      if (character === '\\' && quote === '"') { escaped = true; continue }
      if (quote) {
        if (character === quote) quote = null;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '#') {
        return line.slice(0, index);
      }
    }
    return line;
  }

  static unquote(value) {
    const match = value.match(/^(['"])(.*)\1$/);
    return match ? match[2] : value;
  }
}

export class BundledImageFreshnessGuard {
  static manifestPath = 'packaging/bundled-images.yaml';

  constructor({ root = process.cwd(), repository, readFile, registry = new GhcrManifestRegistry(), log = console.log } = {}) {
    this.root = root;
    this.repository = repository ?? new ImageGitRepository(root);
    this.readFile = readFile ?? ((path, encoding) => readFileSync(resolve(root, path), encoding));
    this.registry = registry;
    this.log = log;
  }

  async verify({ checkRegistry = false, head = process.env.PIN_CHECK_HEAD ?? 'HEAD' } = {}) {
    const manifest = this.readFile(BundledImageFreshnessGuard.manifestPath, 'utf8');
    const results = [];
    let failed = false;
    for (const image of BundledImageManifestParser.parse(manifest)) {
      const result = await this.verifyImage(image, { checkRegistry, head });
      results.push(result);
      if (result.status === 'STALE-BUMPABLE' || result.status === 'UNPUBLISHED' || result.status === 'INVALID') failed = true;
    }
    const staleCount = results.filter(result => result.status.startsWith('STALE')).length;
    if (failed) this.log(`\n${ results.filter(result => ['STALE-BUMPABLE', 'UNPUBLISHED', 'INVALID'].includes(result.status)).length } bundled image pin(s) need action.`);
    else if (staleCount) this.log(`\n${ staleCount } bundled image pin(s) are stale; warning-only cases do not block packaging.`);
    else this.log('\nAll checked bundled image pins are fresh.');
    return { exitCode: failed ? 1 : 0, results };
  }

  async verifyImage(image, { checkRegistry, head }) {
    if (image.tag === 'latest') return this.skip(image, 'uses mutable :latest tag');
    const pinned = image.tag.match(/^sha-([0-9a-f]{40})$/);
    if (!pinned) return this.skip(image, `tag :${ image.tag } is not an immutable sha-<40hex> pin`);
    const pinnedSha = pinned[1];
    const workflowPath = `.github/workflows/${ image.name }-image.yml`;
    let workflow;
    try {
      workflow = this.readFile(workflowPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return this.skip(image, `no ${ image.name }-image.yml workflow`);
      throw error;
    }
    const paths = WorkflowPushPathParser.parse(workflow);
    if (!paths.length) return this.skip(image, `${ image.name }-image.yml has no on.push.paths`);

    if (checkRegistry && !await this.registry.hasTag(image.repository, image.tag)) {
      const reason = `ghcr.io/${ image.repository }:${ image.tag } does not exist in GHCR`;
      this.log(`UNPUBLISHED ${ image.name }: pinned ${ image.tag } is absent from GHCR.`);
      return { name: image.name, status: 'UNPUBLISHED', reason };
    }
    if (!this.repository.commitExists(pinnedSha)) {
      const reason = `pinned commit ${ pinnedSha } is not in this repository history`;
      this.log(`INVALID ${ image.name }: ${ reason }.`);
      return { name: image.name, status: 'INVALID', reason };
    }
    if (!this.repository.isAncestor(pinnedSha, head)) {
      const reason = `pinned commit ${ pinnedSha } is not reachable from ${ head }`;
      this.log(`INVALID ${ image.name }: ${ reason }.`);
      return { name: image.name, status: 'INVALID', reason };
    }

    const lastInput = this.repository.lastCommitTouching(paths, head);
    if (!lastInput) return this.skip(image, 'no commits found under workflow on.push.paths');
    if (this.repository.isAncestor(lastInput, pinnedSha)) {
      const message = `pin ${ pinnedSha.slice(0, 12) } contains last input commit ${ lastInput.slice(0, 12) }`;
      this.log(`OK ${ image.name }: ${ message }.`);
      return { name: image.name, status: 'OK', pinnedSha, lastInput, paths };
    }

    const inputChanges = this.repository.commitsBetween(pinnedSha, head, paths);
    if (!inputChanges.length) {
      const reason = `last input commit ${ lastInput } is not contained by pin ${ pinnedSha }, but no path changes were found after the pin`;
      this.log(`INVALID ${ image.name }: ${ reason }.`);
      return { name: image.name, status: 'INVALID', reason };
    }

    if (!checkRegistry) {
      const detail = this.describeCommits(inputChanges);
      const message = `${ image.name } has input changes after sha-${ pinnedSha.slice(0, 12) }: ${ detail }; registry not checked`;
      this.log(`STALE-UNVERIFIED ${ image.name }: ${ message}.`);
      this.log(`::warning::${ image.name } has input changes after its pin; run with --registry to determine whether a newer sha tag is published.`);
      return { name: image.name, status: 'STALE-UNVERIFIED', pinnedSha, lastInput, inputChanges, paths };
    }

    const replacement = await this.newestPublishedReplacement(image, pinnedSha, lastInput, paths, head);
    if (replacement) {
      const detail = this.describeCommits(inputChanges);
      this.log(`STALE-BUMPABLE ${ image.name }: pinned sha-${ pinnedSha.slice(0, 12 ) }; input changes after pin: ${ detail }; newer published image: sha-${ replacement }.`);
      return { name: image.name, status: 'STALE-BUMPABLE', pinnedSha, replacementSha: replacement, lastInput, inputChanges, paths };
    }

    const detail = this.describeCommits(inputChanges);
    this.log(`STALE-UNBUILT ${ image.name }: pinned sha-${ pinnedSha.slice(0, 12 ) }; input changes after pin: ${ detail }; no published sha tag contains the latest input commit ${ lastInput.slice(0, 12 ) }; dispatch ${ image.name }-image.yml to build the new image.`);
    this.log(`::warning::${ image.name } image inputs changed after its pin, but no published sha tag contains the latest input commit. Dispatch ${ image.name }-image.yml.`);
    return { name: image.name, status: 'STALE-UNBUILT', pinnedSha, lastInput, inputChanges, paths };
  }

  async newestPublishedReplacement(image, pinnedSha, lastInput, paths, head) {
    const tags = await this.registry.listTags(image.repository);
    const published = new Set(tags.map(tag => tag.match(/^sha-([0-9a-f]{40})$/)?.[1]).filter(Boolean));
    const history = this.repository.commitsBetween(pinnedSha, head);
    for (const { sha } of history) {
      if (!published.has(sha)) continue;
      if (!this.repository.isAncestor(pinnedSha, sha)) continue;
      if (!this.repository.isAncestor(lastInput, sha)) continue;
      if (this.repository.commitsBetween(pinnedSha, sha, paths).length) return sha;
    }
    return null;
  }

  describeCommits(commits) {
    return commits.map(({ sha, subject }) => `${ sha.slice(0, 12) } ${ subject }`).join('; ');
  }

  skip(image, reason) {
    this.log(`SKIPPED ${ image.name }: ${ reason }.`);
    return { name: image.name, status: 'SKIPPED', reason };
  }
}

if (process.argv[1]?.endsWith('check-bundled-image-freshness.mjs')) {
  const rootArgument = process.argv.slice(2).find(argument => !argument.startsWith('--'));
  const root = resolve(rootArgument ?? process.cwd());
  new BundledImageFreshnessGuard({ root }).verify({ checkRegistry: process.argv.includes('--registry') }).then(({ exitCode }) => {
    if (exitCode) process.exitCode = exitCode;
  }).catch(error => {
    console.error(`bundled-image-freshness: FAILED: ${ error.message }`);
    process.exit(1);
  });
}
