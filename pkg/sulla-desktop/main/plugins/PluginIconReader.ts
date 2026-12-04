// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import type { PluginManifest } from '@pkg/shared/plugins/PluginManifest';

/**
 * Reads a plugin's icon from its installed version folder as a `data:` URL (contract Amendment 3).
 * Only a regular `.svg` or `.png` file inside that folder, at most 64 KB; a PNG must carry the PNG
 * signature. Anything else (symlink, traversal, other type, too big, unreadable) yields null.
 */
export class PluginIconReader {
  static readonly MAX_BYTES = 64 * 1024;
  private static readonly PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  private static readonly TYPES: Readonly<Record<string, string>> = { '.svg': 'image/svg+xml', '.png': 'image/png' };

  /** The icon the plugin list shows: the manifest icon, else a contribution icon. */
  iconPath(manifest: PluginManifest): string | null {
    const candidates = [manifest.icon, manifest.contributions?.sidebar_entry?.icon, manifest.contributions?.chat_header_action?.icon];
    return candidates.find((value): value is string => typeof value === 'string' && !!value) ?? null;
  }

  async read(versionDir: string, relative: string | null): Promise<string | null> {
    if (!relative || relative.includes('\\') || relative.startsWith('/') || relative.split('/').some(part => !part || part === '.' || part === '..')) return null;
    const type = PluginIconReader.TYPES[path.posix.extname(relative).toLowerCase()];
    if (!type) return null;
    const root = path.resolve(versionDir);
    const file = path.resolve(root, ...relative.split('/'));
    if (!file.startsWith(`${ root }${ path.sep }`)) return null;
    try {
      const stat = await fs.promises.lstat(file);
      if (!stat.isFile() || stat.size > PluginIconReader.MAX_BYTES) return null;
      const real = await fs.promises.realpath(file);
      if (!real.startsWith(`${ await fs.promises.realpath(root) }${ path.sep }`)) return null;
      const data = await fs.promises.readFile(file);
      if (data.length > PluginIconReader.MAX_BYTES) return null;
      if (type === 'image/png' && !data.subarray(0, 8).equals(PluginIconReader.PNG_SIGNATURE)) return null;
      return `data:${ type };base64,${ data.toString('base64') }`;
    } catch { return null }
  }
}
