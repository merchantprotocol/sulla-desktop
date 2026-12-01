// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';

/** Owns only job-prefixed disposable Docker resources through Sulla's Docker tool surface. */
export class LoadContainerRuntime {
  constructor(prefix, runTool = (name, input) => execFileSync('sulla', [`docker/${ name }`, JSON.stringify(input)], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }), anchor = hostname()) {
    if (!/^[a-z0-9][a-z0-9_.-]{2,100}$/i.test(prefix)) throw new Error('Load harness requires a safe --name-prefix');
    this.prefix = prefix;
    this.runTool = runTool;
    this.anchor = anchor;
    this.runCounter = 0;
  }

  tool(name, input) {
    let raw;
    try { raw = this.runTool(name, input); }
    catch (error) {
      const firstLine = String(error?.stderr ?? '').split('\n')[0];
      throw new Error(`Sulla Docker ${ name } failed${ firstLine ? `: ${ firstLine }` : '' }`);
    }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { throw new Error(`Sulla Docker ${ name } returned malformed output`); }
    if (!parsed.success) throw new Error(`Sulla Docker ${ name } failed: ${ String(parsed.error?.message ?? 'unknown error').split('\n')[0] }`);
    return parsed.result;
  }

  options(args) {
    if (args.some(arg => /\s/.test(arg))) throw new Error('Load harness Docker arguments may not contain whitespace');
    return args.join(' ');
  }

  async ensureImage(image) {
    if (!image.startsWith('ghcr.io/merchantprotocol/sulla-vault:sha-') && !image.startsWith('ghcr.io/merchantprotocol/sulla-vault@sha256:')) {
      throw new Error('--image must be a pinned sulla-vault image tag or digest');
    }
    const listing = String(this.tool('images', { all: true }));
    if (listing.split(/\r?\n/).some(line => line.trim().split(/\s+/)[0] === image)) return;
    this.tool('pull', { image });
  }

  ensurePostgresImage() {
    const image = 'postgres:16-alpine';
    const listing = String(this.tool('images', { all: true }));
    if (!listing.split(/\r?\n/).some(line => line.trim().split(/\s+/)[0] === image)) this.tool('pull', { image });
  }

  networkArgs() { return ['--network', `container:${ this.anchor }`]; }

  startAnchor(name, args, image) {
    this.assertOwnedName(name);
    this.tool('run', { image, name, options: this.options(['-d', '--restart=no', ...this.networkArgs(), ...args]) });
    this.anchorContainer = name;
  }

  startDetached(name, args, image, command) {
    this.assertOwnedName(name);
    const fullArgs = ['-d', '--restart=no', ...this.networkArgs(), ...args];
    this.tool('run', { image, name, options: this.options(fullArgs), ...(command ? { command: command.join(' ') } : {}) });
  }

  runOnce(args, image, command) {
    const name = this.name(`probe-${ ++this.runCounter }`);
    this.assertOwnedName(name);
    const result = String(this.tool('run', {
      image,
      name,
      options: this.options(['--rm', '--restart=no', ...this.networkArgs(), ...args]),
      command: command.join(' '),
    }));
    const marker = 'Container ID: ';
    return result.includes(marker) ? result.slice(result.indexOf(marker) + marker.length).trim() : result.trim();
  }

  name(suffix) { return `${ this.prefix }-${ suffix }`; }

  assertOwnedName(name) {
    if (!name.startsWith(`${ this.prefix }-`)) throw new Error('Load harness refused a resource outside its name prefix');
  }

  containerNames() {
    return new Set(String(this.tool('ps', { all: true, format: '{{.Names}}' })).split(/\s+/).filter(Boolean));
  }

  prefixedContainerNames() {
    return [...this.containerNames()].filter(name => name.startsWith(`${ this.prefix }-`));
  }

  containerState(name) {
    return String(this.tool('ps', { all: true, format: '{{.Names}}|{{.State}}|{{.Status}}' }))
      .split(/\r?\n/).map(line => line.split('|')).find(([container]) => container === name) ?? null;
  }

  logs(name) {
    this.assertOwnedName(name);
    return String(this.tool('logs', { container: name }));
  }

  inspectHealth(name) {
    this.assertOwnedName(name);
    const value = this.tool('inspect_health', { container: [name] });
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  stats(name) {
    this.assertOwnedName(name);
    const value = this.tool('stats', { container: [name] });
    return typeof value === 'string' ? value : JSON.stringify(value);
  }

  stop(name) {
    this.assertOwnedName(name);
    this.tool('stop', { container: name });
  }

  remove(name) {
    this.assertOwnedName(name);
    this.tool('rm', { container: name, force: true });
  }
}
