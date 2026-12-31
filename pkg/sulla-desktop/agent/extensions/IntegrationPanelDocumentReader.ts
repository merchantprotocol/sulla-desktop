// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import path from 'node:path';

import { isValidIntegrationPanelEntry } from './manifest';

import type { ExtensionUIContribution } from './ExtensionUIRegistry';

export type IntegrationPanelDocumentResult =
  | { ok: true; html: string }
  | { ok: false; error: string };

export interface IntegrationPanelDocumentReaderOptions {
  /** Directories holding `<slug>/function.yaml`. The first directory that has the slug wins. */
  functionsDirs: readonly string[];
  /** Registered UI contributions; only registered integration panels can be read. */
  listUi:        () => readonly ExtensionUIContribution[];
  maxBytes?:     number;
}

/**
 * Loads a plugin's integration panel HTML for the sandboxed iframe inside its isolated webview guest.
 *
 * Only a registered `integration_panel` contribution can be read, its file must resolve inside its
 * own function folder (symlinks included), and the returned document carries a Content Security
 * Policy that blocks network subresources. It runs with `sandbox="allow-scripts"` (opaque origin)
 * inside a dedicated webview guest with Node, IPC, preload and web-security escape hatches disabled.
 * The guest session blocks network requests and permissions; its main-process navigation guard
 * denies document escapes and popups. WebRTC uses `disable_non_proxied_udp`, which reduces egress
 * but is not a complete WebRTC disable. Panel messages still pass only through the constrained bridge.
 */
export class IntegrationPanelDocumentReader {
  static readonly CONTENT_SECURITY_POLICY = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";

  private readonly maxBytes: number;

  constructor(private readonly options: IntegrationPanelDocumentReaderOptions) {
    this.maxBytes = options.maxBytes ?? 512 * 1024;
  }

  async read(extensionId: string, panelId: string): Promise<IntegrationPanelDocumentResult> {
    const contribution = this.options.listUi().find(item => item.slot === 'integration_panel' && item.extensionId === extensionId && item.id === panelId);
    if (!contribution || !isValidIntegrationPanelEntry(contribution)) return { ok: false, error: 'This panel is not installed.' };
    const slug = extensionId.startsWith('function:') ? extensionId.slice('function:'.length) : '';
    if (!/^[a-z0-9][a-z0-9._-]*$/i.test(slug)) return { ok: false, error: 'This panel is not installed.' };

    for (const dir of this.options.functionsDirs) {
      const document = await this.readFromFunctionDir(path.join(dir, slug), contribution.component);
      if (document) return document;
    }
    return { ok: false, error: 'The panel file is missing from the plugin.' };
  }

  /** Inserts CSP before plugin HTML to block network subresources; WebRTC egress remains reduced, not blocked. */
  wrap(html: string): string {
    const meta = `<meta http-equiv="Content-Security-Policy" content="${ IntegrationPanelDocumentReader.CONTENT_SECURITY_POLICY }">`;
    return `<!doctype html>${ meta }${ html.replace(/<!doctype[^>]*>/i, '') }`;
  }

  private async readFromFunctionDir(functionDir: string, component: string): Promise<IntegrationPanelDocumentResult | null> {
    let root: string;
    let file: string;
    try {
      root = await fs.realpath(functionDir);
      file = await fs.realpath(path.join(root, component));
    } catch {
      return null;
    }
    if (!file.startsWith(root + path.sep)) return { ok: false, error: 'The panel file must stay inside the plugin folder.' };
    const stat = await fs.stat(file);
    if (!stat.isFile()) return null;
    if (stat.size > this.maxBytes) return { ok: false, error: 'The panel file is too large.' };
    return { ok: true, html: this.wrap(await fs.readFile(file, 'utf8')) };
  }
}
