// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationChannelMessage } from '../../shared/conversationChannelContract';
import { ConversationChannelMessagePresentation } from './ConversationChannelMessagePresentation';

const message = (
  id: string,
  seq: number,
  authorUserId: string,
  createdAt: string,
  body: string,
): ConversationChannelMessage => ({
  id,
  seq,
  authorUserId,
  kind: 'text',
  body,
  createdAt,
} as ConversationChannelMessage);

describe('ConversationChannelMessagePresentation', () => {
  it('orders server sequence, inserts one divider per local day, and groups adjacent authors', () => {
    // risk: data accuracy; out-of-order API fixtures must display the same chronology and grouping as Cloud
    const presenter = new ConversationChannelMessagePresentation({ locale: 'en-US' });
    const entries = presenter.timeline([
      message('m3', 3, 'u1', '2026-11-28T10:06:00.000Z', 'third'),
      message('m1', 1, 'u1', '2026-11-28T10:00:00.000Z', 'first'),
      message('m2', 2, 'u1', '2026-11-28T10:03:00.000Z', 'second'),
      message('m4', 4, 'u2', '2026-11-29T10:00:00.000Z', 'next day'),
    ]);

    expect(entries.map((entry) => entry.kind === 'message' ? entry.message.id : entry.kind)).toEqual([
      'day', 'm1', 'm2', 'm3', 'day', 'm4',
    ]);
    expect(entries.filter((entry) => entry.kind === 'message').map((entry) => entry.groupPosition)).toEqual([
      'first', 'middle', 'last', 'single',
    ]);
    expect(entries.filter((entry) => entry.kind === 'day')).toHaveLength(2);
  });

  it('projects mentions, links, code, emoji and hostile markup as text-only segments', () => {
    // risk: XSS/privacy; untrusted message text must never become executable HTML or an unsafe link
    const presenter = new ConversationChannelMessagePresentation();
    const tick = String.fromCharCode(96);
    const body = 'Hi <@user-1> 😀 ' + tick + 'a < b' + tick + ' https://example.test/path. <script>alert(1)</script> javascript:alert(2)';
    const segments = presenter.messageBody(body, new Map([['user-1', 'Ada']]));

    expect(segments).toContainEqual({ kind: 'mention', userId: 'user-1', label: '@Ada' });
    expect(segments).toContainEqual({ kind: 'inline-code', text: 'a < b' });
    expect(segments).toContainEqual({ kind: 'link', text: 'https://example.test/path', href: 'https://example.test/path' });
    expect(segments.some((segment) => segment.kind === 'link' && segment.href.startsWith('javascript:'))).toBe(false);
    expect(segments.some((segment) => segment.kind === 'text' && segment.text.includes('<script>alert(1)</script>'))).toBe(true);
    expect(segments.some((segment) => segment.kind === 'emoji' && segment.text === '😀')).toBe(true);
  });

  it('keeps fenced code as a literal code segment and leaves invalid timestamps visible without dividers', () => {
    // risk: data integrity/security; malformed dates cannot hide a message and fenced markup stays inert
    const presenter = new ConversationChannelMessagePresentation();
    const fence = String.fromCharCode(96).repeat(3);
    const entries = presenter.timeline([
      message('bad-date', 1, 'u1', 'not-a-date', fence + 'ts\nconst x = "<img>";\n' + fence),
    ]);
    const row = entries.find((entry) => entry.kind === 'message');

    expect(entries).toHaveLength(1);
    expect(row?.kind === 'message' ? row.segments : []).toContainEqual({
      kind: 'code-block',
      text: 'const x = "<img>";\n',
    });
  });
});
