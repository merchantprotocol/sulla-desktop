// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Shared markdown rendering for chat message components.
 * marked + DOMPurify with the chat-safe allowlist (audio playback tags,
 * https/mailto/tel/file links, base64 image data URLs).
 */

import DOMPurify from 'dompurify';
import { marked } from 'marked';
import { ChatLinkTargetPolicy } from './ChatLinkTargetPolicy';

const chatLinkTargetPolicy = new ChatLinkTargetPolicy();

export function renderMarkdown(markdown: string): string {
  const raw = typeof markdown === 'string' ? markdown : String(markdown || '');
  return sanitizeMarkdownHtml((marked(raw) as string) || '');
}

export function sanitizeMarkdownHtml(html: string): string {
  const sanitized = DOMPurify.sanitize(html, {
    USE_PROFILES:       { html: true },
    ADD_TAGS:           ['audio', 'source'],
    ADD_ATTR:           ['controls', 'preload', 'src', 'type', 'target', 'rel'],
    ALLOWED_URI_REGEXP: /^(?:(?:https?|mailto|tel|file):|data:image\/(?:png|gif|jpe?g|webp);base64,|\/|\.|#)/i,
  });

  const container = document.createElement('template');

  container.innerHTML = sanitized;
  chatLinkTargetPolicy.apply(container.content);

  return container.innerHTML;
}
