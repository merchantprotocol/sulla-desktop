// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ValidatedChatHeartbeatInput {
  intervalMinutes?: number;
  message?:         string;
}

export type ChatHeartbeatInputValidationResult =
  | { valid: true; input: ValidatedChatHeartbeatInput }
  | { valid: false; error: string };

type UnwrapResult =
  | { valid: true; payload: Record<string, unknown> }
  | { valid: false; error: string };

/**
 * Strictly validates raw `chat/set_heartbeat` input before `BaseTool.parseInput`
 * can strip unknown keys (like `"prompt"`) or coerce malformed values.
 */
export class ChatHeartbeatInputValidator {
  private readonly allowedKeys = new Set<string>(['intervalMinutes', 'message']);

  validate(rawInput: unknown): ChatHeartbeatInputValidationResult {
    if (rawInput === undefined || rawInput === null) {
      return { valid: true, input: {} };
    }

    let source: unknown = rawInput;
    if (typeof source === 'string') {
      if (source.trim() === '') {
        return { valid: true, input: {} };
      }
      try {
        source = JSON.parse(source);
      } catch {
        return {
          valid: false,
          error: 'Invalid JSON input for chat/set_heartbeat: expected a JSON object.',
        };
      }
    }

    if (!this.isPlainObject(source)) {
      return {
        valid: false,
        error: 'Invalid input for chat/set_heartbeat: expected a JSON object.',
      };
    }

    const unwrapped = this.unwrapInput(source);
    if (!unwrapped.valid) {
      return unwrapped;
    }

    const payload = unwrapped.payload;
    const unknownKeys = Object.keys(payload).filter(key => !this.allowedKeys.has(key));
    if (unknownKeys.length > 0) {
      const promptHint = unknownKeys.includes('prompt') ? ' Use "message" instead of "prompt".' : '';
      return {
        valid: false,
        error: `Unknown parameter(s) for chat/set_heartbeat: ${ unknownKeys.join(', ') }. Allowed parameters: intervalMinutes, message.${ promptHint }`,
      };
    }

    const hasInterval = this.hasValue(payload, 'intervalMinutes');
    if (hasInterval) {
      if (typeof payload.intervalMinutes !== 'number') {
        return { valid: false, error: 'Invalid type for intervalMinutes: expected number' };
      }
      if (!Number.isFinite(payload.intervalMinutes) || payload.intervalMinutes < 0) {
        return { valid: false, error: 'Heartbeat interval must be a finite nonnegative number.' };
      }
    }

    const hasMessage = this.hasValue(payload, 'message');
    if (hasMessage && typeof payload.message !== 'string') {
      return { valid: false, error: 'Invalid type for message: expected string' };
    }

    if (hasMessage && !hasInterval) {
      return { valid: false, error: 'Include "intervalMinutes" when updating the heartbeat "message".' };
    }

    const input: ValidatedChatHeartbeatInput = {};
    if (hasInterval) input.intervalMinutes = payload.intervalMinutes as number;
    if (hasMessage) input.message = payload.message as string;
    return { valid: true, input };
  }

  private unwrapInput(record: Record<string, unknown>): UnwrapResult {
    if (!Object.prototype.hasOwnProperty.call(record, 'input')) {
      return { valid: true, payload: record };
    }

    const topKeys = Object.keys(record);
    if (topKeys.length !== 1) {
      const siblingKeys = topKeys.filter(key => key !== 'input');
      const hasPrompt = siblingKeys.includes('prompt')
        || (this.isPlainObject(record.input) && Object.prototype.hasOwnProperty.call(record.input, 'prompt'));
      const promptHint = hasPrompt ? ' Use "message" instead of "prompt".' : '';
      return {
        valid: false,
        error: `Invalid parameter shape for chat/set_heartbeat: "input" wrapper cannot be combined with sibling parameter(s): ${ siblingKeys.join(', ') }. Allowed parameters: intervalMinutes, message.${ promptHint }`,
      };
    }

    if (!this.isPlainObject(record.input)) {
      return {
        valid: false,
        error: 'Invalid "input" wrapper for chat/set_heartbeat: expected a plain object. Allowed parameters: intervalMinutes, message.',
      };
    }

    return { valid: true, payload: record.input };
  }

  private hasValue(record: Record<string, unknown>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key)
      && record[key] !== undefined
      && record[key] !== null;
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return false;
    }
    if (Object.prototype.toString.call(value) !== '[object Object]') {
      return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null || proto?.constructor?.name === 'Object';
  }
}
