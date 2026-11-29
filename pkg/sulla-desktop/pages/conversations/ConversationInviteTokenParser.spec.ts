// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationInviteTokenParser } from './ConversationInviteTokenParser';

const TOKEN = `${'0123456789abcdef'.repeat(2)}-${'fedcba9876543210'.repeat(2)}-0123456`;

describe('ConversationInviteTokenParser', () => {
  it('accepts a bare code and trusted https invite links', () => {
    // risk: sign-in/join; a real invite pasted from Sulla must reach Cloud as the exact token
    expect(TOKEN).toHaveLength(72);
    const parser = new ConversationInviteTokenParser();
    expect(parser.parse(`  ${TOKEN}  `)).toBe(TOKEN);
    expect(parser.parse(`https://sulla.chat/i/${TOKEN}`)).toBe(TOKEN);
    expect(parser.parse(`https://sulla.chat/i/${TOKEN}/`)).toBe(TOKEN);
    expect(parser.parse(`https://sulladesktop.com/i/${TOKEN}`)).toBe(TOKEN);
  });

  it('rejects malformed or untrusted links so they are never sent to Cloud', () => {
    // risk: security; look-alike hosts, http, credentials, query/fragment smuggling and wrong paths must not redeem
    const parser = new ConversationInviteTokenParser();
    for (const input of [
      '',
      'not a link',
      TOKEN.slice(1),
      TOKEN.toUpperCase(),
      `${TOKEN}0`,
      `http://sulla.chat/i/${TOKEN}`,
      `https://evil.example/i/${TOKEN}`,
      `https://sulla.chat.evil.example/i/${TOKEN}`,
      `https://user:pw@sulla.chat/i/${TOKEN}`,
      `https://sulla.chat/i/${TOKEN}?next=1`,
      `https://sulla.chat/i/${TOKEN}#x`,
      `https://sulla.chat/invite/${TOKEN}`,
      `https://sulla.chat/i/${TOKEN}/extra`,
      `https://sulla.chat/i/not-a-token`,
      `https://sulla.chat/i/${'a'.repeat(600)}`,
    ]) expect(parser.parse(input)).toBeNull();
  });

  it('trusts only the origins it was given', () => {
    // risk: security; the trusted-origin list must be enforced, not just the default
    const parser = new ConversationInviteTokenParser(['https://cloud.test']);
    expect(parser.parse(`https://cloud.test/i/${TOKEN}`)).toBe(TOKEN);
    expect(parser.parse(`https://sulla.chat/i/${TOKEN}`)).toBeNull();
  });
});
