// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { ChatHeartbeatInputValidator } from '../../../tools/chat/ChatHeartbeatInputValidator';

describe('ChatHeartbeatInputValidator', () => {
  const validator = new ChatHeartbeatInputValidator();

  // Story: Callers invoking chat/set_heartbeat with unknown parameter keys like "prompt" get an explicit error instead of silent stripping
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC5, BK1)
  // Catches: unknown keys such as "prompt" or "text" (top-level or nested under "input") passing validation silently
  it('rejects unknown keys top-level and under input, naming every key and guiding prompt callers to message', () => {
    const withPrompt = validator.validate({ intervalMinutes: 20, prompt: 'Check status' });
    expect(withPrompt.valid).toBe(false);
    if (!withPrompt.valid) {
      expect(withPrompt.error).toContain('prompt');
      expect(withPrompt.error).toContain('Use "message" instead of "prompt".');
    }

    const withText = validator.validate({ intervalMinutes: 10, text: 'Check status' });
    expect(withText.valid).toBe(false);
    if (!withText.valid) {
      expect(withText.error).toContain('text');
      expect(withText.error).not.toContain('Use "message" instead of "prompt".');
    }

    const withMultiple = validator.validate({ intervalMinutes: 10, prompt: 'Check', foo: 1, bar: 2 });
    expect(withMultiple.valid).toBe(false);
    if (!withMultiple.valid) {
      expect(withMultiple.error).toContain('prompt');
      expect(withMultiple.error).toContain('foo');
      expect(withMultiple.error).toContain('bar');
      expect(withMultiple.error).toContain('Use "message" instead of "prompt".');
    }

    const nestedPrompt = validator.validate({ input: { intervalMinutes: 10, prompt: 'Nested prompt' } });
    expect(nestedPrompt.valid).toBe(false);
    if (!nestedPrompt.valid) {
      expect(nestedPrompt.error).toContain('prompt');
      expect(nestedPrompt.error).toContain('Use "message" instead of "prompt".');
    }
  });

  // Story: Malformed JSON, non-object values, invalid input wrappers, bad types, and message without intervalMinutes are rejected cleanly
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC5, BK1)
  // Catches: malformed shapes or type coercions slipping past validation into heartbeat configuration
  it('rejects malformed JSON, non-plain objects, invalid input wrappers, invalid types, and message without intervalMinutes', () => {
    const invalidInputs: Array<[unknown, RegExp]> = [
      ['{not-valid-json', /Invalid JSON input/i],
      ['[]', /expected a JSON object/i],
      ['123', /expected a JSON object/i],
      ['"hello"', /expected a JSON object/i],
      ['null', /expected a JSON object/i],
      ['true', /expected a JSON object/i],
      [[], /expected a JSON object/i],
      [42, /expected a JSON object/i],
      [new Date(), /expected a JSON object/i],
      [{ input: null }, /Invalid "input" wrapper/i],
      [{ input: [] }, /Invalid "input" wrapper/i],
      [{ input: 'text' }, /Invalid "input" wrapper/i],
      [{ input: { intervalMinutes: 5 }, prompt: 'sibling' }, /sibling parameter\(s\): prompt.*Use "message" instead of "prompt"\./i],
      [{ input: { intervalMinutes: 5, prompt: 'nested' }, extra: 1 }, /sibling parameter\(s\): extra.*Use "message" instead of "prompt"\./i],
      [{ input: { input: { intervalMinutes: 5 } } }, /Unknown parameter\(s\).*input/i],
      [{ intervalMinutes: '5' }, /Invalid type for intervalMinutes/i],
      [{ intervalMinutes: false }, /Invalid type for intervalMinutes/i],
      [{ intervalMinutes: Number.NaN }, /finite nonnegative number/i],
      [{ intervalMinutes: Number.POSITIVE_INFINITY }, /finite nonnegative number/i],
      [{ intervalMinutes: -1 }, /finite nonnegative number/i],
      [{ intervalMinutes: 5, message: 123 }, /Invalid type for message/i],
      [{ intervalMinutes: 5, message: { text: 'nope' } }, /Invalid type for message/i],
      [{ message: 'missing interval' }, /Include "intervalMinutes"/i],
    ];

    for (const [raw, expectedPattern] of invalidInputs) {
      const result = validator.validate(raw);
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.error).toMatch(expectedPattern);
      }
    }
  });

  // Story: Valid read-only probes and schedule updates (including nested input wrappers and unicode/long messages) pass validation cleanly
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC5, BK1)
  // Catches: strict validation breaking legitimate read-only probes, disable calls, interval-only updates, or unicode/long/empty messages
  it('accepts valid read-only, disable, interval-only, nested input, and custom message payloads', () => {
    for (const empty of [undefined, null, '', '   ', {}, { input: {} }]) {
      expect(validator.validate(empty)).toEqual({ valid: true, input: {} });
    }

    // Enables carry a contract since the Dec 28, 2026 contracts epic; the validated input keeps it.
    const contract = { done: 'PR merged' };
    expect(validator.validate({ intervalMinutes: 0 })).toMatchObject({ valid: true, input: { intervalMinutes: 0 } });
    expect(validator.validate({ intervalMinutes: 5, contract })).toMatchObject({ valid: true, input: { intervalMinutes: 5, contract } });
    expect(validator.validate({ intervalMinutes: 1, message: 'hi', contract })).toMatchObject({
      valid: true,
      input: { intervalMinutes: 1, message: 'hi', contract },
    });
    expect(validator.validate({ input: { intervalMinutes: 5, message: 'nested hi', contract } })).toMatchObject({
      valid: true,
      input: { intervalMinutes: 5, message: 'nested hi', contract },
    });
    expect(validator.validate(JSON.stringify({ intervalMinutes: 5, message: 'from json', contract }))).toMatchObject({
      valid: true,
      input: { intervalMinutes: 5, message: 'from json', contract },
    });

    const longUnicode = `Check 🚀 進捗確認 ${ 'a'.repeat(2000) }`;
    for (const message of ['', '   ', longUnicode]) {
      expect(validator.validate({ intervalMinutes: 1, message, contract })).toMatchObject({
        valid: true,
        input: { intervalMinutes: 1, message },
      });
    }
  });
});
