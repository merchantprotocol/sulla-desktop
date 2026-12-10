// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem } from '@pkg/shared/chatPane';

import { ChatPaneAddress } from './ChatPaneAddress';

/** Decides whether two pane items are the same thing, and validates untrusted item shapes. */
export class ChatPaneItemIdentity {
  constructor(private readonly address: ChatPaneAddress = new ChatPaneAddress()) {}

  /** Stable identity: a file by Files id, an artifact by id, a web page by its normalized URL. */
  key(item: ChatPaneItem): string {
    if (item.kind === 'file') return `file:${ item.fileId }`;
    if (item.kind === 'artifact') return `artifact:${ item.artifactId }`;
    if (item.kind === 'inline-browser') return `inline-browser:${ item.sessionId }`;
    return `url:${ this.address.normalize(item.url) ?? item.url }`;
  }

  same(a: ChatPaneItem | null | undefined, b: ChatPaneItem | null | undefined): boolean {
    if (!a || !b) return false;
    return this.key(a) === this.key(b);
  }

  /** Returns a clean copy of a well-formed item, or null for anything else. */
  sanitize(value: unknown): ChatPaneItem | null {
    if (!value || typeof value !== 'object') return null;
    const raw = value as Record<string, unknown>;
    const text = (field: unknown, max = 4096): string | undefined => (typeof field === 'string' && field.length > 0 && field.length <= max ? field : undefined);
    const title = text(raw.title, 512);

    if (raw.kind === 'file') {
      const fileId = text(raw.fileId, 200);
      if (!fileId) return null;
      return { kind: 'file', fileId, path: text(raw.path) ?? '', name: text(raw.name, 512) ?? fileId };
    }
    if (raw.kind === 'artifact') {
      const artifactId = text(raw.artifactId, 200);
      if (!artifactId) return null;
      return { kind: 'artifact', artifactId, ...(title ? { title } : {}) };
    }
    if (raw.kind === 'inline-browser') {
      const sessionId = text(raw.sessionId, 200);
      if (!sessionId) return null;
      return { kind: 'inline-browser', sessionId, ...(title ? { title } : {}) };
    }
    if (raw.kind === 'url') {
      const url = this.address.normalize(text(raw.url) ?? '');
      if (!url) return null;
      return { kind: 'url', url, ...(title ? { title } : {}) };
    }
    return null;
  }
}
