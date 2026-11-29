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
    // Check the raw authority: URL parsing drops empty userinfo, so
    // https://@host and https://:@host would otherwise look clean.
    if (this.rawAuthority(value).includes('@')) {
      return { ok: false, message: 'URLs with a user name or password in them cannot be shown in the pane.' };
    }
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

  /** Text between the scheme and the first path, query or fragment delimiter, as typed. */
  private rawAuthority(value: string): string {
    const afterScheme = value.replace(/^[a-z][a-z0-9+.-]*:/i, '').replace(/^[/\\]+/, '');
    const end = afterScheme.search(/[/\\?#]/);
    return end === -1 ? afterScheme : afterScheme.slice(0, end);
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
