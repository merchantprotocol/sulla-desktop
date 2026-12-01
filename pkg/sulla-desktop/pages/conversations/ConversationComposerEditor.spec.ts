// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { ConversationComposerEditor, type ConversationMentionCandidate } from './ConversationComposerEditor';

const key = (overrides: Partial<{ key: string; shiftKey: boolean; isComposing: boolean; keyCode: number }> = {}) => ({
  key: 'Enter', shiftKey: false, isComposing: false, keyCode: 13, ...overrides,
});
const candidates: ConversationMentionCandidate[] = [
  { id: 'agent-qa', name: 'QA Manager', kind: 'agent' },
  { id: 'user-maya', name: 'Maya Chen', kind: 'human' },
  { id: 'agent-rm', name: 'Release Manager', kind: 'agent' },
];

describe('ConversationComposerEditor', () => {
  const editor = new ConversationComposerEditor();

  it('sends only non-blank drafts within the limit while enabled and idle', () => {
    // risk: duplicate or empty sends; a message must go out once and never blank
    expect(editor.canSend('  hello ', { disabled: false, sending: false })).toBe(true);
    expect(editor.canSend('   \n ', { disabled: false, sending: false })).toBe(false);
    expect(editor.canSend('hello', { disabled: false, sending: true })).toBe(false);
    expect(editor.canSend('hello', { disabled: true, sending: false })).toBe(false);
    expect(editor.canSend('x'.repeat(4001), { disabled: false, sending: false })).toBe(false);
    expect(editor.canSend('x'.repeat(4000), { disabled: false, sending: false })).toBe(true);
  });

  it('clamps pasted text to the 4,000-character limit', () => {
    // risk: data integrity; Cloud rejects longer bodies
    expect(editor.clamp('x'.repeat(4100))).toHaveLength(4000);
    expect(editor.clamp('short')).toBe('short');
  });

  it('never splits an emoji or combined character at the 4,000-unit boundary', () => {
    // risk: data integrity; a lone surrogate half would be sent as a broken character
    const thumbs = '👍🏽'; // four UTF-16 units: one grapheme
    const clipped = editor.clamp(`${ 'x'.repeat(3998) }${ thumbs }tail`);
    expect(clipped).toBe('x'.repeat(3998));
    expect(clipped.length).toBeLessThanOrEqual(4000);
    const family = '👩‍👩‍👧';
    const fits = editor.clamp(`${ 'x'.repeat(4000 - family.length) }${ family }more`);
    expect(fits.endsWith(family)).toBe(true);
    expect(fits).toHaveLength(4000);
    const pair = editor.clamp(`${ 'x'.repeat(3999) }😀`);
    expect(pair).toBe('x'.repeat(3999));
    expect(/[\uD800-\uDBFF]$/u.test(pair)).toBe(false);
  });

  it('treats Enter as send but never Shift+Enter or an IME confirmation', () => {
    // risk: irreversible side effect; confirming Japanese/Chinese input must not send a half-typed message
    expect(editor.isSubmitKey(key())).toBe(true);
    expect(editor.isSubmitKey(key({ shiftKey: true }))).toBe(false);
    expect(editor.isSubmitKey(key({ isComposing: true }))).toBe(false);
    expect(editor.isSubmitKey(key({ keyCode: 229 }))).toBe(false);
    expect(editor.isSubmitKey(key({ key: 'a' }))).toBe(false);
  });

  it('opens the mention list only for an @word at the start or after whitespace', () => {
    // risk: data accuracy; email addresses must not trigger mentions
    expect(editor.trigger('hi @Qa', 6)).toEqual({ start: 3, end: 6, query: 'qa' });
    expect(editor.trigger('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(editor.trigger('mail me@example', 15)).toBeNull();
    expect(editor.trigger('hi @Qa later', 12)).toBeNull();
  });

  it('filters candidates by name and kind', () => {
    // risk: wrong recipient; the "@ Agent" control lists agents only
    expect(editor.filter(candidates, 'man', 'agent').map((c) => c.id)).toEqual(['agent-qa', 'agent-rm']);
    expect(editor.filter(candidates, 'maya').map((c) => c.id)).toEqual(['user-maya']);
    expect(editor.filter(candidates, '', 'human').map((c) => c.id)).toEqual(['user-maya']);
  });

  it('replaces the trigger with a <@id> token and places the cursor after it', () => {
    // risk: wrong recipient; the sent token must carry the picked id, not the typed text
    const trigger = editor.trigger('ping @qa now', 8)!;
    expect(editor.insert('ping @qa now', trigger, candidates[0])).toEqual({ value: 'ping <@agent-qa>  now', cursor: 17 });
  });

  it('refuses a mention that would push the draft over the limit', () => {
    // risk: data integrity; a too-long draft would be rejected after the user pressed send
    const value = 'x'.repeat(3995);
    expect(editor.insert(value, { start: 3995, end: 3995 }, candidates[0])).toBeNull();
  });
});
