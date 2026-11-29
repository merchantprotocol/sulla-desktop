// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type ChatPaneUrlVerdict = { ok: true; url: string } | { ok: false; message: string };

/**
 * Accepts only plain http(s) web pages for the pane. Messages never echo the
 * URL, and the log form keeps only the origin so query strings, fragments and
 * paths (which can carry tokens) never reach logs.
 */
export class ChatPaneUrlPolicy {
  constructor(private readonly maxLength = 4096) {}

  validate(raw: unknown): ChatPaneUrlVerdict {
    if (typeof raw !== 'string') return { ok: false, message: 'url must be a string.' };
    const value = raw.trim();
    if (!value) return { ok: false, message: 'url is empty.' };
    if (value.length > this.maxLength) return { ok: false, message: `url is longer than ${ this.maxLength } characters.` };
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f]/.test(value)) return { ok: false, message: 'url must not contain spaces or control characters.' };
    let parsed: URL;
    try {
      parsed = new URL(value);
    } catch {
      return { ok: false, message: 'url is not a valid absolute URL.' };
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return { ok: false, message: 'Only http and https URLs can be shown in the pane.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, message: 'URLs with a user name or password in them cannot be shown in the pane.' };
    }
    if (!parsed.hostname) return { ok: false, message: 'url has no host.' };
    return { ok: true, url: parsed.href };
  }

  /** Safe log form: origin only. */
  redact(url: string): string {
    try {
      return new URL(url).origin;
    } catch {
      return '(invalid url)';
    }
  }
}
