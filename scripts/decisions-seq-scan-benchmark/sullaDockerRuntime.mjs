// SPDX-License-Identifier: GPL-2.0-or-later
import { execFileSync } from 'node:child_process';
import { hostname } from 'node:os';

import { POSTGRES_IMAGE } from './constants.mjs';

/** Sulla Docker surface; the PostgreSQL container joins only this agent container's network namespace. */
export class SullaDockerRuntime {
  constructor({ anchor = hostname(), toolRunner = execFileSync } = {}) {
    this.anchor = anchor;
    this.toolRunner = toolRunner;
  }

  tool(name, input) {
    let raw;
    try {
      raw = this.toolRunner('sulla', [`docker/${ name }`, JSON.stringify(input)], {
        encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const firstLine = String(error?.stderr ?? '').split('\n')[0];
      throw new Error(`sulla docker/${ name } failed${ firstLine ? `: ${ firstLine }` : ''}`);
    }
    const result = JSON.parse(raw);
    if (!result.success) throw new Error(`sulla docker/${ name } failed: ${ String(result.error?.message ?? 'unknown').replace(/POSTGRES_PASSWORD=\S+/g, 'POSTGRES_PASSWORD=[redacted]').trim() }`);
    return String(result.result ?? '');
  }

  options(args) {
    if (args.some(argument => /\s/.test(argument))) throw new Error('Docker runtime options cannot contain whitespace.');
    return args.join(' ');
  }

  ensureImage(image) {
    const lines = this.tool('images', { all: true }).split('\n');
    const available = lines.some(line => {
      const [first, second] = line.trim().split(/\s+/);
      return first === image || (first === image.slice(0, image.lastIndexOf(':')) && second === image.slice(image.lastIndexOf(':') + 1));
    });
    if (!available) this.tool('pull', { image });
  }

  startPostgres({ name, user, password, database, port }) {
    const args = [
      '-d', '--network', `container:${ this.anchor }`,
      '--tmpfs', '/var/lib/postgresql/data:rw,noexec,nosuid,size=256m',
      '--label', 'sulla.synthetic-only=decisions-seq-scan-benchmark',
      '-e', `POSTGRES_USER=${ user }`, '-e', `POSTGRES_PASSWORD=${ password }`, '-e', `POSTGRES_DB=${ database }`,
    ];
    this.tool('run', {
      image: POSTGRES_IMAGE,
      name,
      options: this.options(args),
      command: `postgres -c listen_addresses=127.0.0.1 -c port=${ port } -c max_connections=80`,
    });
  }

  stop(name) { this.tool('stop', { container: name }); }
  remove(name) { this.tool('rm', { container: name, force: true }); }
}
