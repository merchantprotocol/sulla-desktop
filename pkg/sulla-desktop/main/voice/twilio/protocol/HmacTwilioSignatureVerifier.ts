// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type {
  TwilioWebhookSignatureVerifier,
  TwilioWebhookSignatureVerifyInput,
} from '../TwilioVoiceTypes';

/**
 * Verifies Twilio webhook `X-Twilio-Signature` headers using HMAC-SHA1 over
 * the canonical HTTPS URL concatenated with lexicographically sorted form
 * parameter key/value pairs.
 *
 * When constructed without an Auth Token, `isConfigured()` returns `false` and
 * `verify()` returns `true` so API-key-only Twilio accounts rely on the
 * high-entropy path token plus pinned SID/E.164 guards. Whenever an Auth Token
 * is configured, missing or mismatched signatures fail closed (`false`).
 */
export class HmacTwilioSignatureVerifier implements TwilioWebhookSignatureVerifier {
  private readonly authToken: string | null;

  constructor(authToken?: string | null) {
    const normalized = typeof authToken === 'string' ? authToken.trim() : '';
    this.authToken = normalized.length > 0 ? normalized : null;
  }

  isConfigured(): boolean {
    return this.authToken !== null;
  }

  verify(input: TwilioWebhookSignatureVerifyInput): boolean {
    if (this.authToken === null) {
      return true;
    }

    const signatureHeader = input.signatureHeader;
    if (typeof signatureHeader !== 'string' || signatureHeader.length === 0) {
      return false;
    }

    const sortedKeys = Object.keys(input.params).sort();
    let payload = input.url;
    for (const key of sortedKeys) {
      payload += key + (input.params[key] ?? '');
    }

    const expected = crypto
      .createHmac('sha1', this.authToken)
      .update(payload, 'utf8')
      .digest('base64');

    const expectedBuffer = Buffer.from(expected, 'utf8');
    const providedBuffer = Buffer.from(signatureHeader, 'utf8');
    if (expectedBuffer.length !== providedBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, providedBuffer);
  }

  toString(): string {
    return `HmacTwilioSignatureVerifier(configured=${ this.isConfigured() })`;
  }

  toJSON(): { configured: boolean } {
    return { configured: this.isConfigured() };
  }
}
