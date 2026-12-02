// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import type { PluginNetworkGrants } from './PluginNetworkPolicy';
import { PLUGIN_SCHEME } from './PluginPartition';

/**
 * Where a plugin's active, integrity-checked version lives on disk. Returns
 * null when the plugin isn't installed, is disabled, or failed its integrity
 * check, so nothing is served. Synchronous because will-attach-webview must
 * decide synchronously: the plugins provider keeps it current from
 * `PluginStore.load()` (which re-hashes) and `plugins:changed`.
 */
export interface PluginVersionDirectory {
  activeVersionDir(pluginId: string): string | null;
}

export interface VerifiedPluginVersion { version: string; dir: string }

/** Re-hashes the active package before each view starts; the store disables mismatches. */
export interface PluginVersionIntegrity {
  verifyActive(pluginId: string): Promise<VerifiedPluginVersion | null>;
  reportIntegrityFailure(pluginId: string): void;
}

const CONTENT_TYPES: Readonly<Record<string, string>> = Object.freeze({
  '.html':  'text/html; charset=utf-8',
  '.htm':   'text/html; charset=utf-8',
  '.js':    'text/javascript; charset=utf-8',
  '.mjs':   'text/javascript; charset=utf-8',
  '.css':   'text/css; charset=utf-8',
  '.json':  'application/json; charset=utf-8',
  '.svg':   'image/svg+xml',
  '.png':   'image/png',
  '.jpg':   'image/jpeg',
  '.jpeg':  'image/jpeg',
  '.gif':   'image/gif',
  '.webp':  'image/webp',
  '.ico':   'image/x-icon',
  '.woff':  'font/woff',
  '.woff2': 'font/woff2',
  '.ttf':   'font/ttf',
  '.txt':   'text/plain; charset=utf-8',
  '.map':   'application/json; charset=utf-8',
  '.wasm':  'application/wasm',
});

/**
 * Serves `sulla-plugin://<id>/<path>` for exactly one plugin: only files inside
 * that plugin's active version directory, never another plugin's, never
 * anything reached through `..`, encoded separators or a symlink. Every
 * response carries a strict CSP (no inline script, no eval, no forms, no
 * frames, network only to granted origins).
 */
export class PluginProtocolHandler {
  private verification: Promise<VerifiedPluginVersion | null> | null = null;

  constructor(
    private readonly pluginId: string,
    private readonly versions: PluginVersionDirectory,
    private readonly grants: PluginNetworkGrants,
    private readonly integrity: PluginVersionIntegrity,
  ) {}

  /** Called for every guest attachment so tamper checks are never cached across view starts. */
  beginViewStart(): void {
    this.verification = null;
  }

  async handle(request: { url: string; method?: string }): Promise<Response> {
    const method = (request.method || 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return this.refuse(405);

    const segments = this.pathSegments(request.url);
    if (!segments) return this.refuse(404);

    const verified = await this.verifiedVersion();
    if (!verified) return this.refuse(404);
    const root = verified.dir;

    const file = await this.resolveInside(root, segments);
    if (!file) return this.refuse(404);

    const body = method === 'HEAD' ? null : await fs.readFile(file).catch(() => null);
    if (method !== 'HEAD' && !body) return this.refuse(404);

    return new Response(body ? new Uint8Array(body) : null, { status: 200, headers: this.headers(this.contentType(file)) });
  }

  /** The decoded path segments of a request for this plugin, or null when the URL isn't acceptable. */
  private pathSegments(candidate: string): string[] | null {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return null;
    }
    if (url.protocol !== `${ PLUGIN_SCHEME }:` || url.hostname !== this.pluginId || url.username || url.password || url.port) return null;

    const raw = url.pathname.split('/').filter(segment => segment.length > 0);
    if (raw.length === 0) return null;
    const segments: string[] = [];
    for (const encoded of raw) {
      let segment: string;
      try {
        segment = decodeURIComponent(encoded);
      } catch {
        return null;
      }
      if (segment === '.' || segment === '..' || /[\\/\0:]/.test(segment)) return null;
      segments.push(segment);
    }

    return segments;
  }

  /** Real path of a regular file under `root`, or null when it escapes `root` (symlinks included) or doesn't exist. */
  private async resolveInside(root: string, segments: string[]): Promise<string | null> {
    try {
      const realRoot = await fs.realpath(root);
      const realFile = await fs.realpath(path.join(realRoot, ...segments));
      if (!realFile.startsWith(realRoot + path.sep)) return null;
      const stat = await fs.stat(realFile);

      return stat.isFile() ? realFile : null;
    } catch {
      return null;
    }
  }

  private verifiedVersion(): Promise<VerifiedPluginVersion | null> {
    if (!this.verification) {
      this.verification = Promise.resolve().then(() => this.integrity.verifyActive(this.pluginId)).then((verified) => {
        if (!verified?.version || !verified.dir || this.versions.activeVersionDir(this.pluginId) !== verified.dir) return this.integrityFailure();
        return verified;
      }).catch(() => this.integrityFailure());
    }
    return this.verification;
  }

  private integrityFailure(): null {
    try { this.integrity.reportIntegrityFailure(this.pluginId) } catch { /* fail closed even if reporting fails */ }
    return null;
  }

  private contentType(file: string): string {
    return CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  }

  private headers(contentType: string): Record<string, string> {
    return {
      'Content-Type':            contentType,
      'Content-Security-Policy': this.contentSecurityPolicy(),
      'X-Content-Type-Options':  'nosniff',
      'Cache-Control':           'no-store',
      'Referrer-Policy':         'no-referrer',
    };
  }

  private refuse(status: number): Response {
    return new Response(null, { status, headers: { 'Content-Security-Policy': this.contentSecurityPolicy(), 'Cache-Control': 'no-store' } });
  }

  /** Strict CSP for plugin documents. `connect-src`/`img-src` include only granted https origins. */
  contentSecurityPolicy(): string {
    const self = `${ PLUGIN_SCHEME }://${ this.pluginId }`;
    const granted = this.grantedOrigins();
    const network = granted.length ? ` ${ granted.join(' ') }` : '';

    return [
      `default-src 'none'`,
      `script-src ${ self }`,
      `style-src ${ self } 'unsafe-inline'`,
      `img-src ${ self } data: blob:${ network }`,
      `font-src ${ self } data:`,
      `media-src ${ self } data: blob:`,
      `connect-src ${ self }${ network }`,
      `worker-src 'none'`,
      `child-src 'none'`,
      `frame-src 'none'`,
      `object-src 'none'`,
      `manifest-src 'none'`,
      `base-uri 'none'`,
      `form-action 'none'`,
    ].join('; ');
  }

  private grantedOrigins(): string[] {
    let entries: readonly string[];
    try {
      entries = this.grants.allowedOrigins(this.pluginId);
    } catch {
      return [];
    }
    const origins: string[] = [];
    for (const entry of entries) {
      try {
        const url = new URL(entry);
        if (url.protocol === 'https:' && !url.username && !url.password && !origins.includes(url.origin)) origins.push(url.origin);
      } catch { /* skip malformed */ }
    }

    return origins;
  }
}
