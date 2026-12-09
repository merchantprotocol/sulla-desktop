// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export class BrowserUrlPolicy {
  async validate(raw: string, allowedOrigins: readonly string[] = []): Promise<URL> {
    let url: URL;
    try { url = new URL(raw) } catch { throw new Error('invalid-url') }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid-url');

    const allowed = allowedOrigins.map(origin => this.canonicalOrigin(origin));
    if (allowed.length > 0 && !allowed.includes(url.origin)) throw new Error('origin-not-allowed');
    return url;
  }

  private canonicalOrigin(raw: string): string {
    try {
      const url = new URL(raw);
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error();
      return url.origin;
    } catch { throw new Error('invalid-url') }
  }

}
