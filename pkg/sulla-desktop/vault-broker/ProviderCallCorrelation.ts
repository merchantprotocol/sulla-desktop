// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VaultBrokerError } from './VaultBrokerError';

export class ProviderCallCorrelation {
  private static readonly CALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

  static isValid(callId: string): boolean {
    return this.CALL_ID_PATTERN.test(callId);
  }

  static fromHeader(value: string | string[] | undefined): string | undefined {
    if (typeof value !== 'string' || !this.isValid(value)) return undefined;
    return value.toLowerCase();
  }

  static assertValid(callId: string | undefined): void {
    if (callId === undefined || this.isValid(callId)) return;
    throw new VaultBrokerError('invalid_operation', 'Vault correlation id is invalid', 400);
  }

  static headersWithCallId(headers: Record<string, string>, callId?: string): Record<string, string> {
    return callId ? { ...headers, 'x-sulla-call-id': callId } : headers;
  }
}
