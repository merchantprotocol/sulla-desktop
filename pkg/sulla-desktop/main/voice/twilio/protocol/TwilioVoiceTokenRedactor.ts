// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TwilioVoiceLogger } from '../TwilioVoiceTypes';

/**
 * Redacts Twilio voice webhook tokens, outbound nonces, Media Streams tokens,
 * registered session secrets, and sensitive credential fields from URLs, log
 * metadata, and error strings before emission.
 */
export class TwilioVoiceTokenRedactor {
  static readonly REDACTED = '<REDACTED>';

  private static readonly OUTBOUND_TWO_SEGMENT_RE = /(\/twilio\/voice\/outbound\/)([^/?#\s"'<>()[\]{},;]+)\/([^/?#\s"'<>()[\]{},;]+)/g;
  private static readonly OUTBOUND_ONE_SEGMENT_RE = /(\/twilio\/voice\/outbound\/)(?!<REDACTED>)([^/?#\s"'<>()[\]{},;]+)/g;
  private static readonly INBOUND_PATH_RE = /(\/twilio\/voice\/inbound\/)([^/?#\s"'<>()[\]{},;]+)/g;
  private static readonly STREAM_PATH_RE = /(\/twilio\/voice\/stream\/)([^/?#\s"'<>()[\]{},;]+)/g;

  private static readonly JSON_SENSITIVE_FIELD_RE = /(["'])(voice_url|voiceUrl|stream_token|streamToken|webhook_token|webhookToken|outbound_nonce|outboundNonce|auth_token|authToken|authTokenForSignature|api_key_secret|apiKeySecret|authorization|x-twilio-signature|xTwilioSignature)\1(\s*:\s*)(["'])(?:\\.|(?!\4).)*\4/gi;
  private static readonly KV_SENSITIVE_FIELD_RE = /\b(voice_url|voiceUrl|stream_token|streamToken|webhook_token|webhookToken|outbound_nonce|outboundNonce|auth_token|authToken|authTokenForSignature|api_key_secret|apiKeySecret|authorization|x-twilio-signature|xTwilioSignature)(\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s&,;'"<>()[\]{}]+)/gi;
  private static readonly AUTH_HEADER_RE = /\b(authorization\s*[=:]\s*)(?:basic|bearer)\s+[^\s&,;'"<>()[\]{}]+/gi;

  private readonly secrets = new Set<string>();
  private readonly sensitiveKeys = new Set<string>([
    'voiceurl',
    'streamtoken',
    'webhooktoken',
    'outboundnonce',
    'authtoken',
    'authtokenforsignature',
    'apikeysecret',
    'authorization',
    'xtwiliosignature',
  ]);

  constructor(initialSecrets?: Iterable<string>) {
    if (initialSecrets) {
      for (const secret of initialSecrets) {
        this.registerSecret(secret);
      }
    }
  }

  registerSecret(secret: string | undefined | null): void {
    if (typeof secret !== 'string') {
      return;
    }
    const trimmed = secret.trim();
    if (trimmed.length === 0) {
      return;
    }
    this.secrets.add(trimmed);
  }

  unregisterSecret(secret: string): void {
    if (typeof secret !== 'string') {
      return;
    }
    this.secrets.delete(secret.trim());
  }

  clearSecrets(): void {
    this.secrets.clear();
  }

  redactUrl(url: string): string {
    return this.redactString(url);
  }

  redactString(input: string): string {
    if (typeof input !== 'string' || input.length === 0) {
      return '';
    }

    let output = input;

    output = output.replace(
      TwilioVoiceTokenRedactor.JSON_SENSITIVE_FIELD_RE,
      `$1$2$1$3$4${ TwilioVoiceTokenRedactor.REDACTED }$4`,
    );
    output = output.replace(
      TwilioVoiceTokenRedactor.AUTH_HEADER_RE,
      `$1${ TwilioVoiceTokenRedactor.REDACTED }`,
    );
    output = output.replace(
      TwilioVoiceTokenRedactor.KV_SENSITIVE_FIELD_RE,
      `$1$2${ TwilioVoiceTokenRedactor.REDACTED }`,
    );

    output = output.replace(
      TwilioVoiceTokenRedactor.OUTBOUND_TWO_SEGMENT_RE,
      `$1${ TwilioVoiceTokenRedactor.REDACTED }/${ TwilioVoiceTokenRedactor.REDACTED }`,
    );
    output = output.replace(
      TwilioVoiceTokenRedactor.OUTBOUND_ONE_SEGMENT_RE,
      `$1${ TwilioVoiceTokenRedactor.REDACTED }`,
    );
    output = output.replace(
      TwilioVoiceTokenRedactor.INBOUND_PATH_RE,
      `$1${ TwilioVoiceTokenRedactor.REDACTED }`,
    );
    output = output.replace(
      TwilioVoiceTokenRedactor.STREAM_PATH_RE,
      `$1${ TwilioVoiceTokenRedactor.REDACTED }`,
    );

    if (this.secrets.size > 0) {
      const sortedSecrets = Array.from(this.secrets).sort((a, b) => b.length - a.length);
      for (const secret of sortedSecrets) {
        if (output.includes(secret)) {
          output = output.split(secret).join(TwilioVoiceTokenRedactor.REDACTED);
        }
        const encoded = encodeURIComponent(secret);
        if (encoded !== secret && output.includes(encoded)) {
          output = output.split(encoded).join(TwilioVoiceTokenRedactor.REDACTED);
        }
      }
    }

    return output;
  }

  redactError(error: unknown): string {
    if (error instanceof Error) {
      const name = error.name || 'Error';
      const message = this.redactString(error.message || '');
      return message ? `${ name }: ${ message }` : name;
    }
    if (typeof error === 'string') {
      return this.redactString(error);
    }
    try {
      return this.redactString(String(error));
    } catch {
      return TwilioVoiceTokenRedactor.REDACTED;
    }
  }

  redactMetadata(meta: Record<string, unknown>): Record<string, unknown> {
    const seen = new WeakSet<object>();
    return this.redactRecordInternal(meta, seen);
  }

  redactValue(value: unknown): unknown {
    const seen = new WeakSet<object>();
    return this.redactValueInternal(value, seen);
  }

  wrapLogger(logger?: TwilioVoiceLogger): TwilioVoiceLogger {
    return {
      debug: (message: string, meta?: Record<string, unknown>) => {
        logger?.debug?.(this.redactString(message), meta ? this.redactMetadata(meta) : undefined);
      },
      info: (message: string, meta?: Record<string, unknown>) => {
        logger?.info?.(this.redactString(message), meta ? this.redactMetadata(meta) : undefined);
      },
      warn: (message: string, meta?: Record<string, unknown>) => {
        logger?.warn?.(this.redactString(message), meta ? this.redactMetadata(meta) : undefined);
      },
      error: (message: string, meta?: Record<string, unknown>) => {
        logger?.error?.(this.redactString(message), meta ? this.redactMetadata(meta) : undefined);
      },
    };
  }

  private isSensitiveKey(key: string): boolean {
    const normalized = key.replace(/[-_]/g, '').toLowerCase();
    return this.sensitiveKeys.has(normalized);
  }

  private redactRecordInternal(record: Record<string, unknown>, seen: WeakSet<object>): Record<string, unknown> {
    if (seen.has(record)) {
      return { circular: true };
    }
    seen.add(record);

    const sanitized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (this.isSensitiveKey(key)) {
        sanitized[key] = TwilioVoiceTokenRedactor.REDACTED;
        continue;
      }
      sanitized[key] = this.redactValueInternal(value, seen);
    }
    return sanitized;
  }

  private redactValueInternal(value: unknown, seen: WeakSet<object>): unknown {
    if (typeof value === 'string') {
      return this.redactString(value);
    }
    if (value === null || value === undefined || typeof value !== 'object') {
      return value;
    }
    if (value instanceof Error) {
      return {
        name: value.name || 'Error',
        message: this.redactString(value.message || ''),
      };
    }
    if (Array.isArray(value)) {
      if (seen.has(value)) {
        return ['[Circular]'];
      }
      seen.add(value);
      return value.map(item => this.redactValueInternal(item, seen));
    }
    if (value instanceof URL) {
      return this.redactString(value.toString());
    }
    if (value instanceof Date) {
      return value.toISOString();
    }
    return this.redactRecordInternal(value as Record<string, unknown>, seen);
  }
}
