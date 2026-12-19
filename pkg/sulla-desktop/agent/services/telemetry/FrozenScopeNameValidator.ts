// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TelemetryResult, TelemetryValidationError, TelemetryValidationErrorCode } from './TelemetryTypes';
import { TelemetryWalletGuard } from './TelemetryWalletGuard';

/**
 * Strictly validates immutable frozen analysis scope names:
 * - Non-empty trimmed string of length 1..128 characters
 * - Pattern `/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/` (no slashes, whitespace,
 *   control characters, `..` traversal, or leading punctuation)
 * - Crypto-wallet seal check via `TelemetryWalletGuard` (rejects with
 *   `INVALID_INPUT` without echoing the name)
 */
export class FrozenScopeNameValidator {
  static readonly MAX_LENGTH = 128;

  private static readonly SCOPE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

  constructor(private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard()) {}

  /** Validates a raw scope name and returns the normalized trimmed name or a structured error. */
  validate(raw: unknown, field = 'scope'): TelemetryResult<string> {
    if (typeof raw !== 'string') {
      return this.fail('INVALID_SCOPE', `"${ field }" must be a non-empty string.`, field);
    }

    // Check wallet origin before echoing or further classifying any text.
    if (this.walletGuard.touchesWalletText(raw)) {
      return this.fail('INVALID_INPUT', `"${ field }" is not a valid scope name.`, field);
    }

    const trimmed = raw.trim();
    if (trimmed.length === 0) {
      return this.fail('INVALID_SCOPE', `"${ field }" must not be empty or whitespace-only.`, field);
    }

    if (trimmed.length > FrozenScopeNameValidator.MAX_LENGTH) {
      return this.fail(
        'INVALID_SCOPE',
        `"${ field }" exceeds maximum length of ${ FrozenScopeNameValidator.MAX_LENGTH } characters.`,
        field,
      );
    }

    if (FrozenScopeNameValidator.CONTROL_CHAR_RE.test(trimmed)) {
      return this.fail('INVALID_SCOPE', `"${ field }" must not contain control characters.`, field);
    }

    if (trimmed.includes('..')) {
      return this.fail('INVALID_SCOPE', `"${ field }" must not contain ".." path traversal segments.`, field);
    }

    if (!FrozenScopeNameValidator.SCOPE_NAME_RE.test(trimmed)) {
      return this.fail(
        'INVALID_SCOPE',
        `"${ field }" must start with an alphanumeric character and contain only letters, digits, ".", "_", ":", or "-".`,
        field,
      );
    }

    if (this.walletGuard.touchesWalletText(trimmed)) {
      return this.fail('INVALID_INPUT', `"${ field }" is not a valid scope name.`, field);
    }

    return { ok: true, value: trimmed };
  }

  /** Convenience predicate returning true when `raw` is a valid, non-wallet scope name. */
  isValid(raw: unknown): boolean {
    return this.validate(raw).ok;
  }

  private fail(code: TelemetryValidationErrorCode, message: string, field: string | null): TelemetryResult<never> {
    const error: TelemetryValidationError = { code, message, field };
    return { ok: false, error };
  }
}
