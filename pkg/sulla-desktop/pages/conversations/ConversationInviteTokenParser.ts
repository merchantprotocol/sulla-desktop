// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Extracts a server invite token from a pasted invite link or bare code, using
 * the same rules as the Sulla Cloud web app: a bare 72-char token, or an https
 * link on a trusted origin whose path is exactly /i/<token>, with no
 * credentials, query or fragment. Anything else is rejected (null).
 */
export class ConversationInviteTokenParser {
  static readonly DEFAULT_ORIGINS: readonly string[] = ['https://sulla.chat', 'https://sulladesktop.com'];
  private static readonly TOKEN = /^[0-9a-f-]{72}$/;
  private static readonly PATH = /^\/i\/([^/]+)\/?$/;
  private static readonly MAX_INPUT = 512;

  constructor(private readonly trustedOrigins: readonly string[] = ConversationInviteTokenParser.DEFAULT_ORIGINS) {}

  parse(value: string): string | null {
    const input = value.trim();
    if (!input || input.length > ConversationInviteTokenParser.MAX_INPUT) return null;
    if (ConversationInviteTokenParser.TOKEN.test(input)) return input;
    let link: URL;
    try {
      link = new URL(input);
    } catch {
      return null;
    }
    if (link.protocol !== 'https:' || link.username || link.password || link.search || link.hash) return null;
    if (!this.trustedOrigins.includes(link.origin)) return null;
    const token = ConversationInviteTokenParser.PATH.exec(link.pathname)?.[1] ?? '';
    return ConversationInviteTokenParser.TOKEN.test(token) ? token : null;
  }
}
