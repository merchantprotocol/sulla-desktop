// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as yazl from 'yazl';

import { marketplaceArtifactHash } from '@pkg/main/marketplace/signature';
import type { TrustedPluginKeySource, TrustedPluginPublisherKey } from '@pkg/main/plugins/TrustedPluginPublisherKeys';

/** Test-only builders for plugin manifests, package dirs, zips and signed listings. */
export class PluginTestFixtures {
  readonly dirs: string[] = [];

  manifest(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      apiVersion:    'sulla-plugin/v1',
      id:            'com.sulla.chat-drawer',
      name:          'Chat Drawer',
      version:       '1.0.0',
      author:        { name: 'Sulla', url: 'https://sulladesktop.com' },
      description:   'Drawer',
      icon:          'icon.svg',
      sullaApi:      '^1.0.0',
      permissions:   ['chat.agents.read', 'chat.results.read', 'chat.navigate'],
      network:       { origins: [] },
      contributions: {
        chat_header_action: { title: 'Chat drawer', icon: 'icon.svg', opens: 'chat_side_panel' },
        chat_side_panel:    { title: 'Chat drawer', entry: 'panel.html', defaultWidth: 360 },
        settings_page:      { title: 'Chat Drawer', entry: 'settings.html' },
      },
      ...overrides,
    };
  }

  files(manifest: Record<string, unknown> = this.manifest()): Record<string, string> {
    return {
      'sulla-plugin.json': JSON.stringify(manifest),
      'icon.svg':          '<svg/>',
      'panel.html':        '<html>panel</html>',
      'settings.html':     '<html>settings</html>',
      'js/app.js':         'console.log(1)',
    };
  }

  tempDir(prefix = 'plugin-spec-'): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    this.dirs.push(dir);
    return dir;
  }

  writeDir(files: Record<string, string>): string {
    const dir = this.tempDir();
    for (const [name, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    }
    return dir;
  }

  /** Zip with raw entry names (so unsafe names can be tested). `symlinks` become symlink-mode entries. */
  async zip(files: Record<string, string>, symlinks: Record<string, string> = {}): Promise<Buffer> {
    const zip = new yazl.ZipFile();
    for (const [name, content] of Object.entries(files)) zip.addBuffer(Buffer.from(content), name, { mode: 0o100644 });
    for (const [name, target] of Object.entries(symlinks)) zip.addBuffer(Buffer.from(target), name, { mode: 0o120777 });
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks);
  }

  /** yazl refuses `..` names, so rename an entry in place (same length keeps the zip valid). */
  renameEntry(zip: Buffer, from: string, to: string): Buffer {
    if (from.length !== to.length) throw new Error('renameEntry needs equal-length names');
    return Buffer.from(zip.toString('latin1').split(from).join(to), 'latin1');
  }

  cleanup(): void {
    for (const dir of this.dirs.splice(0)) {
      this.makeWritable(dir);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  makeWritable(dir: string): void {
    if (!fs.existsSync(dir)) return;
    fs.chmodSync(dir, 0o755);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) this.makeWritable(target);
      else if (entry.isFile()) fs.chmodSync(target, 0o644);
    }
  }
}

/** An Ed25519 publisher that signs listings the way Cloud does (sha256 integrity of bundle.zip). */
export class FakePluginPublisher {
  private readonly keys = generateKeyPairSync('ed25519');

  constructor(readonly keyId = 'sulla-marketplace-2026') {}

  publicKeyPem(): string {
    return this.keys.publicKey.export({ format: 'pem', type: 'spki' }).toString();
  }

  publicKeyRawBase64(): string {
    const der = this.keys.publicKey.export({ format: 'der', type: 'spki' });
    return der.subarray(der.length - 32).toString('base64');
  }

  pinned(env: 'production' | 'staging' = 'production'): TrustedPluginPublisherKey {
    return { keyId: this.keyId, publicKey: this.publicKeyPem(), env };
  }

  signedListing(bundle: Buffer, listing: Record<string, unknown> = { slug: 'chat-drawer', version: '1.0.0' }): Record<string, unknown> {
    const integrity = marketplaceArtifactHash(listing, bundle);
    const value = sign(null, Buffer.from(integrity, 'utf8'), this.keys.privateKey).toString('base64');
    return { ...listing, integrity, signature: { algorithm: 'ed25519', keyId: this.keyId, value } };
  }
}

export class StaticPluginKeys implements TrustedPluginKeySource {
  constructor(private readonly list: TrustedPluginPublisherKey[]) {}
  keys(): TrustedPluginPublisherKey[] { return this.list }
}
