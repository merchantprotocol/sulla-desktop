// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { A2aErrorCode } from '../shared/conversationServerA2a';

/** Carries the Cloud HTTP status without echoing request input (invite tokens) into the message. */
export class ConversationServerMembershipError extends Error {
  constructor(public readonly status?: number) {
    super('Conversation server membership request failed');
    this.name = 'ConversationServerMembershipError';
  }
}

export class A2aCloudError extends Error {
  readonly diagnosticCause?: Readonly<{ name: string; message: string }>;

  constructor(
    public readonly code: A2aErrorCode,
    public readonly httpStatus?: number,
    public readonly maxHops?: number,
    public readonly retriable = false,
    cause?: unknown,
  ) {
    super(code);
    this.name = 'A2aCloudError';
    if (cause !== undefined) this.diagnosticCause = A2aCloudError.describeCause(cause);
  }

  /** Only safe error metadata is retained; request/response bodies and credentials never enter logs. */
  static describeCause(error: unknown): Readonly<{ name: string; message: string }> {
    const name = error instanceof Error && error.name ? error.name : 'NonError';
    const message = error instanceof Error ? error.message : 'Non-error rejection';
    return {
      name: A2aCloudError.sanitizeDiagnosticValue(name),
      message: A2aCloudError.sanitizeDiagnosticValue(message),
    };
  }

  private static sanitizeDiagnosticValue(value: string): string {
    const sanitized = value
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
      .replace(/((?:access|refresh|id)[_-]?token\s*[:=]\s*)[^\s,;&]+/gi, '$1[redacted]')
      .replace(/((?:authorization|cookie|set-cookie)\s*[:=]\s*)[^\s,;]+/gi, '$1[redacted]')
      .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted value]');
    if (/^\s*[\[{<]/.test(sanitized) || /\b(?:request|response)\s+body\b/i.test(sanitized) || /\b(?:body|payload)\s*[:=]/i.test(sanitized)) {
      return '[message omitted: may contain body data]';
    }
    if (/\b(?:token|secret|credential|authorization|cookie|bearer)\b/i.test(sanitized)) {
      return '[message omitted: may contain credentials]';
    }
    return sanitized.slice(0, 300);
  }
}
