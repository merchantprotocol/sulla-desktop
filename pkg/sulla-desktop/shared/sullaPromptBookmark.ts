// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// sullaPromptBookmark.ts — `sulla-prompt://<encodedPrompt>` bookmarks for saved start-page prompt pills.
// Pure: no Electron, no database, so main process, agent tools and renderer share one validation rule.

export interface SullaPromptBookmarkTarget {
  prompt: string;
}

export type SullaPromptValidationResult =
  | { ok: true; prompt: string }
  | { ok: false; error: string };

/** Encodes, validates, normalizes and decodes `sulla-prompt://` bookmark URLs. */
export class SullaPromptBookmarkLink {
  static readonly SCHEME = 'sulla-prompt://';
  static readonly MAX_PROMPT_CHARS = 2000;
  static readonly MAX_URL_CHARS = 4096;

  private static readonly SCHEME_PREFIX = /^sulla-prompt:\/\//i;
  private static readonly DEFAULT_TITLE_MAX_CHARS = 80;

  static isPromptUrl(raw: unknown): raw is string {
    return typeof raw === 'string' && SullaPromptBookmarkLink.SCHEME_PREFIX.test(raw.trim());
  }

  static validatePrompt(prompt: unknown): SullaPromptValidationResult {
    if (typeof prompt !== 'string') {
      return { ok: false, error: 'Prompt bookmark text must be a string.' };
    }
    const trimmed = prompt.trim();
    if (trimmed.length === 0) {
      return { ok: false, error: 'Prompt bookmark text cannot be empty.' };
    }
    if (trimmed.length > SullaPromptBookmarkLink.MAX_PROMPT_CHARS) {
      return { ok: false, error: `Prompt bookmark text exceeds maximum length of ${ SullaPromptBookmarkLink.MAX_PROMPT_CHARS } characters.` };
    }
    if (SullaPromptBookmarkLink.hasDisallowedControlChar(trimmed)) {
      return { ok: false, error: 'Prompt bookmark text contains disallowed control characters.' };
    }

    let encoded: string;
    try {
      encoded = encodeURIComponent(trimmed);
    } catch {
      return { ok: false, error: 'Prompt bookmark text contains invalid Unicode surrogate characters.' };
    }

    if (SullaPromptBookmarkLink.SCHEME.length + encoded.length > SullaPromptBookmarkLink.MAX_URL_CHARS) {
      return { ok: false, error: `Encoded prompt bookmark URL exceeds maximum length of ${ SullaPromptBookmarkLink.MAX_URL_CHARS } characters.` };
    }

    return { ok: true, prompt: trimmed };
  }

  static encode(prompt: string): string {
    const validated = SullaPromptBookmarkLink.validatePrompt(prompt);
    if (!validated.ok) throw new Error(validated.error);

    return `${ SullaPromptBookmarkLink.SCHEME }${ encodeURIComponent(validated.prompt) }`;
  }

  static decode(raw: string): string {
    if (typeof raw !== 'string') {
      throw new Error('Prompt bookmark URL must be a string.');
    }
    if (raw.length > SullaPromptBookmarkLink.MAX_URL_CHARS) {
      throw new Error(`Prompt bookmark URL exceeds maximum length of ${ SullaPromptBookmarkLink.MAX_URL_CHARS } characters.`);
    }

    const trimmedRaw = raw.trim();
    if (!SullaPromptBookmarkLink.SCHEME_PREFIX.test(trimmedRaw)) {
      throw new Error('Prompt bookmark URL must start with sulla-prompt://.');
    }

    const payload = trimmedRaw.slice(SullaPromptBookmarkLink.SCHEME.length);
    let decoded: string;
    try {
      decoded = decodeURIComponent(payload);
    } catch {
      throw new Error('Prompt bookmark URL contains malformed percent-encoding.');
    }

    const validated = SullaPromptBookmarkLink.validatePrompt(decoded);
    if (!validated.ok) throw new Error(validated.error);

    return validated.prompt;
  }

  static normalize(raw: string): string {
    const prompt = SullaPromptBookmarkLink.decode(raw);

    return SullaPromptBookmarkLink.encode(prompt);
  }

  static parse(raw: string): SullaPromptBookmarkTarget | null {
    try {
      return { prompt: SullaPromptBookmarkLink.decode(raw) };
    } catch {
      return null;
    }
  }

  static isValid(raw: unknown): boolean {
    return typeof raw === 'string' && SullaPromptBookmarkLink.parse(raw) !== null;
  }

  static defaultTitle(raw: string): string {
    const parsed = SullaPromptBookmarkLink.parse(raw);
    const source = parsed
      ? parsed.prompt
      : (typeof raw === 'string' ? raw.trim().replace(SullaPromptBookmarkLink.SCHEME_PREFIX, '') : '');
    const collapsed = source.replace(/\s+/g, ' ').trim();
    if (!collapsed) return 'Prompt';
    if (collapsed.length <= SullaPromptBookmarkLink.DEFAULT_TITLE_MAX_CHARS) return collapsed;

    return `${ collapsed.slice(0, SullaPromptBookmarkLink.DEFAULT_TITLE_MAX_CHARS - 1).trimEnd() }…`;
  }

  private static hasDisallowedControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
      const code = value.charCodeAt(i);
      // Allow \t (0x09), \n (0x0A), \r (0x0D); reject all other C0 controls and DEL (0x7F).
      if (code <= 0x08 || code === 0x0b || code === 0x0c || (code >= 0x0e && code <= 0x1f) || code === 0x7f) {
        return true;
      }
    }

    return false;
  }
}
