// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface ParsedSupportIpcError {
  code?:              string;
  message:            string;
  isGuestOrAuthError: boolean;
  isRateLimited:      boolean;
}

const KNOWN_CODES = [
  'guest_support_scope',
  'self_referral_not_allowed',
  'duplicate_referral',
  'rate_limit_exceeded',
  'rate_limited',
  'daily_referral_limit_reached',
  'email_delivery_failed',
  'unauthorized',
] as const;

const IPC_PREFIX_RE = /^Error invoking remote method '[^']+': (?:[A-Za-z0-9_]*Error: )?/;
const BRACKET_CODE_RE = /^\[([a-z0-9_]+)\]\s*/i;

/**
 * Parses Electron IPC errors returned from Support Center handlers, extracting
 * structured error codes while presenting clean human-readable copy.
 */
export class SupportIpcErrorParser {
  parse(error: unknown, fallback = 'Something went wrong. Please try again.'): ParsedSupportIpcError {
    const directCode = this.extractDirectCode(error);
    const raw = error instanceof Error ? error.message : String(error ?? '');
    const stripped = raw.replace(IPC_PREFIX_RE, '').trim();

    let code = directCode;
    let message = stripped;

    const bracketMatch = BRACKET_CODE_RE.exec(stripped);
    if (bracketMatch) {
      code = code ?? bracketMatch[1];
      message = stripped.slice(bracketMatch[0].length).trim();
    }

    if (!code) {
      const lowered = stripped.toLowerCase();
      code = KNOWN_CODES.find((candidate) => lowered.includes(candidate));
    }

    const isGuestOrAuthError = code === 'guest_support_scope' || code === 'unauthorized';
    const isRateLimited =
      code === 'rate_limit_exceeded' ||
      code === 'rate_limited' ||
      code === 'daily_referral_limit_reached';

    return {
      code,
      message:            this.friendlyMessage(code, message) || fallback,
      isGuestOrAuthError,
      isRateLimited,
    };
  }

  private extractDirectCode(error: unknown): string | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const candidate = (error as { code?: unknown }).code;
    return typeof candidate === 'string' && candidate.trim() ? candidate.trim() : undefined;
  }

  private friendlyMessage(code: string | undefined, message: string): string {
    switch (code) {
    case 'guest_support_scope':
    case 'unauthorized':
      return message || 'Sign in to Sulla Cloud to use this feature.';
    case 'self_referral_not_allowed':
      return 'You cannot send a referral to your own email address.';
    case 'duplicate_referral':
      return 'A referral has already been sent to this email address in the last 30 days.';
    case 'rate_limit_exceeded':
    case 'rate_limited':
    case 'daily_referral_limit_reached':
      return 'You have reached your daily referral limit. Please try again tomorrow.';
    case 'email_delivery_failed':
      return 'We could not deliver the referral email right now. Please try again later.';
    default:
      return message;
    }
  }
}
