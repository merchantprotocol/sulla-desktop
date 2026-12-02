// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';

/** Owns only job-prefixed disposable Docker resources through the injected Sulla and Docker adapters. */
export class LoadContainerRuntime {
  constructor(
    prefix,
    runTool = (name, input) => execFileSync('sulla', [`docker/${ name }`, JSON.stringify(input)], {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }),
    anchor = hostname(),
    runDocker = args => execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30_000 }),
  ) {
    if (!/^[a-z0-9][a-z0-9_.-]{2,100}$/i.test(prefix)) throw new Error('Load harness requires a safe --name-prefix');
    this.prefix = prefix;
    this.runTool = runTool;
    this.anchor = anchor;
    this.runDocker = runDocker;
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

  hasImage(image) {
    const listing = String(this.tool('images', { all: true }));
    return listing.split(/\r?\n/).some(line => line.trim().split(/\s+/).includes(image));
  }

  assertNoImageCollision(image) {
    this.assertOwnedImageTag(image);
    if (this.hasImage(image)) throw new Error('Load harness refused to reuse an existing derived test image');
  }

  assertNoPrefixedResourceCollision() {
    if (this.prefixedContainerNames().length) throw new Error('Load harness refused to reuse a job-prefixed Docker container');
    if (this.dockerCliNames(['network', 'ls', '--format', '{{.Name}}']).some(name => name.startsWith(`${ this.prefix }-`))) {
      throw new Error('Load harness refused to reuse a job-prefixed Docker network');
    }
    if (this.dockerCliNames(['volume', 'ls', '--format', '{{.Name}}']).some(name => name.startsWith(`${ this.prefix }-`))) {
      throw new Error('Load harness refused to reuse a job-prefixed Docker volume');
    }
  }

  buildImage(path, image) {
    this.assertOwnedImageTag(image);
    this.tool('build', { path, tag: image });
  }

  cleanupCommandList(image) {
    this.assertOwnedImageTag(image);
    return [
      `sulla docker/ps --all --format {{.Names}}; sulla docker/rm --force <only ${ this.prefix }-* containers>`,
      `docker network ls --format {{.Name}}; docker network rm <only ${ this.prefix }-* networks>`,
      `docker volume ls --format {{.Name}}; docker volume rm <only ${ this.prefix }-* volumes>`,
      `docker rmi -f ${ image }`,
    ];
  }

  cleanupOwnedResources(image) {
    this.assertOwnedImageTag(image);
    const errors = [];
    let containers = [];
    try { containers = this.prefixedContainerNames(); } catch { errors.push('container-list'); }
    for (const name of containers) {
      try { this.remove(name); } catch { errors.push('container'); }
    }
    let networks = [];
    try { networks = this.dockerCliNames(['network', 'ls', '--format', '{{.Name}}']); } catch { errors.push('network-list'); }
    for (const name of networks) {
      if (!name.startsWith(`${ this.prefix }-`)) continue;
      try { this.runDockerCli(['network', 'rm', name]); } catch { errors.push('network'); }
    }
    let volumes = [];
    try { volumes = this.dockerCliNames(['volume', 'ls', '--format', '{{.Name}}']); } catch { errors.push('volume-list'); }
    for (const name of volumes) {
      if (!name.startsWith(`${ this.prefix }-`)) continue;
      try { this.runDockerCli(['volume', 'rm', name]); } catch { errors.push('volume'); }
    }
    let imageExists = false;
    try { imageExists = this.dockerCliNames(['images', '--format', '{{.Repository}}:{{.Tag}}']).includes(image); }
    catch { errors.push('image-list'); }
    if (imageExists) {
      try { this.runDockerCli(['rmi', '-f', image]); } catch { errors.push('image'); }
    }
    let remainingContainers = [];
    try { remainingContainers = this.prefixedContainerNames(); } catch { errors.push('container-verify'); }
    let remainingNetworks = [];
    try { remainingNetworks = this.dockerCliNames(['network', 'ls', '--format', '{{.Name}}']).filter(name => name.startsWith(`${ this.prefix }-`)); }
    catch { errors.push('network-verify'); }
    let remainingVolumes = [];
    try { remainingVolumes = this.dockerCliNames(['volume', 'ls', '--format', '{{.Name}}']).filter(name => name.startsWith(`${ this.prefix }-`)); }
    catch { errors.push('volume-verify'); }
    let remainingImage = false;
    try { remainingImage = this.dockerCliNames(['images', '--format', '{{.Repository}}:{{.Tag}}']).includes(image); }
    catch { errors.push('image-verify'); }
    if (remainingContainers.length) errors.push('container-remains');
    if (remainingNetworks.length) errors.push('network-remains');
    if (remainingVolumes.length) errors.push('volume-remains');
    if (remainingImage) errors.push('image-remains');
    if (errors.length) throw new Error(`Load harness cleanup left ${ errors.length } owned Docker resource(s)`);
    return { containersRemoved: true, networksRemoved: true, volumesRemoved: true, imageRemoved: true };
  }

  assertOwnedImageTag(image) {
    if (!/^sulla-vault-loadtest:[0-9a-f]{12}-[a-z0-9][a-z0-9_.-]{2,100}$/i.test(image) ||
      !image.endsWith(`-${ this.prefix }`)) {
      throw new Error('Load harness refused to manage an image outside this run name prefix');
    }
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

  dockerCliNames(args) {
    const output = this.runDockerCli(args);
    return output.split(/\r?\n/).map(name => name.trim()).filter(Boolean);
  }

  runDockerCli(args) {
    try {
      return this.runDocker(args);
    } catch (error) {
      const detail = String(error?.stderr ?? '').split('\n')[0];
      throw new Error(`Docker ${ args[0] } cleanup command failed${ detail ? `: ${ detail }` : '' }`);
    }
  }
}
