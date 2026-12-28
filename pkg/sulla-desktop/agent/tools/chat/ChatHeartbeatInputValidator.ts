// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatHeartbeatStopReason } from '@pkg/shared/chatHeartbeat';

import { ChatHeartbeatContractPolicy, type ChatHeartbeatContractDraft } from '../../services/ChatHeartbeatContractPolicy';

export interface ValidatedChatHeartbeatInput {
  intervalMinutes?: number;
  message?:         string;
  contract?:        ChatHeartbeatContractDraft;
  /** Set when the call turns the heartbeat off. */
  stopReason?:      Extract<ChatHeartbeatStopReason, 'contract_met' | 'turned_off'>;
  stopNote?:        string;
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
  private static readonly ALLOWED = 'intervalMinutes, message, contract, contractMet, reason';
  private readonly allowedKeys = new Set<string>(['intervalMinutes', 'message', 'contract', 'contractMet', 'reason']);
  private readonly contractKeys = new Set<string>(['done', 'maxMinutes', 'watchJobId']);

  constructor(private readonly policy: ChatHeartbeatContractPolicy = new ChatHeartbeatContractPolicy()) {}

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
        error: `Unknown parameter(s) for chat/set_heartbeat: ${ unknownKeys.join(', ') }. Allowed parameters: ${ ChatHeartbeatInputValidator.ALLOWED }.${ promptHint }`,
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

    const hasReason = this.hasValue(payload, 'reason');
    if (hasReason && typeof payload.reason !== 'string') {
      return { valid: false, error: 'Invalid type for reason: expected string' };
    }

    // Report the contract met: one key (plus nothing that would turn it back on).
    if (this.hasValue(payload, 'contractMet')) {
      const evidence = typeof payload.contractMet === 'string' ? payload.contractMet.trim() : '';
      if (!evidence) {
        return { valid: false, error: `contractMet must be a one-line string of evidence, e.g. sulla chat/set_heartbeat '{"contractMet":"PR #12 merged, CI green"}'.` };
      }
      const extra = Object.keys(payload).filter(key => key !== 'contractMet' && this.hasValue(payload, key));
      if (extra.length) {
        return { valid: false, error: `contractMet turns the heartbeat off and cannot be combined with: ${ extra.join(', ') }. Send only {"contractMet":"<evidence>"}.` };
      }
      return { valid: true, input: { intervalMinutes: 0, stopReason: 'contract_met', stopNote: evidence } };
    }

    if (hasMessage && !hasInterval) {
      return { valid: false, error: 'Include "intervalMinutes" when updating the heartbeat "message".' };
    }

    const hasContract = this.hasValue(payload, 'contract');
    const enabling = hasInterval && (payload.intervalMinutes as number) > 0;
    if (hasContract && !enabling) {
      return { valid: false, error: `"contract" only goes with an enable call (intervalMinutes > 0). Shape: ${ ChatHeartbeatContractPolicy.ENABLE_EXAMPLE }` };
    }
    if (hasReason && enabling) {
      return { valid: false, error: '"reason" is only for turning the heartbeat off: {"intervalMinutes":0,"reason":"<why>"}.' };
    }

    const input: ValidatedChatHeartbeatInput = {};
    if (hasInterval) input.intervalMinutes = payload.intervalMinutes as number;
    if (hasMessage) input.message = payload.message as string;
    if (enabling) {
      const contract = this.validateContract(payload.contract);
      if (!contract.valid) return contract;
      input.contract = contract.draft;
    } else if (hasInterval) {
      input.stopReason = 'turned_off';
      const reason = hasReason ? (payload.reason as string).trim() : '';
      if (reason) input.stopNote = reason;
    } else if (hasReason) {
      return { valid: false, error: 'Include "intervalMinutes":0 with "reason" to turn the heartbeat off.' };
    }
    return { valid: true, input };
  }

  /** Shape check plus the shared policy's defaults/ceiling, so errors name the exact fix. */
  private validateContract(raw: unknown): { valid: true; draft: ChatHeartbeatContractDraft } | { valid: false; error: string } {
    if (raw !== undefined && raw !== null && this.isPlainObject(raw)) {
      const unknown = Object.keys(raw).filter(key => !this.contractKeys.has(key));
      if (unknown.length) {
        return { valid: false, error: `Unknown contract key(s): ${ unknown.join(', ') }. Allowed: done, maxMinutes, watchJobId. Shape: ${ ChatHeartbeatContractPolicy.ENABLE_EXAMPLE }` };
      }
    } else if (raw !== undefined && raw !== null) {
      return { valid: false, error: `"contract" must be an object. Shape: ${ ChatHeartbeatContractPolicy.ENABLE_EXAMPLE }` };
    }
    try {
      const contract = this.policy.contractFrom(raw as ChatHeartbeatContractDraft | undefined);
      return { valid: true, draft: contract };
    } catch (error) {
      return { valid: false, error: error instanceof Error ? error.message : String(error) };
    }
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
        error: `Invalid parameter shape for chat/set_heartbeat: "input" wrapper cannot be combined with sibling parameter(s): ${ siblingKeys.join(', ') }. Allowed parameters: ${ ChatHeartbeatInputValidator.ALLOWED }.${ promptHint }`,
      };
    }

    if (!this.isPlainObject(record.input)) {
      return {
        valid: false,
        error: `Invalid "input" wrapper for chat/set_heartbeat: expected a plain object. Allowed parameters: ${ ChatHeartbeatInputValidator.ALLOWED }.`,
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
