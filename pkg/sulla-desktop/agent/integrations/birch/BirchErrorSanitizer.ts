// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// "Sulla" is a trademark. See TRADEMARK.md.

export interface BirchErrorOptions {
  status?: number;
  retryAfter?: string;
  reconnectRequired?: boolean;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export interface BirchErrorSanitizerOptions {
  maxBodyLength?: number;
  maxMessageLength?: number;
  maxDepth?: number;
}

export class BirchError extends Error {
  public readonly code: string;
  public readonly status?: number;
  public readonly retryAfter?: string;
  public readonly reconnectRequired: boolean;
  public readonly details?: Record<string, unknown>;

  constructor(code: string, message: string, options: BirchErrorOptions = {}) {
    super(message);
    this.name = 'BirchError';
    this.code = code;
    this.status = options.status;
    this.retryAfter = options.retryAfter;
    this.reconnectRequired = Boolean(options.reconnectRequired);
    this.details = options.details;
    if (options.cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = options.cause;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class BirchAuthError extends BirchError {
  constructor(code: string, message: string, options: BirchErrorOptions = {}) {
    super(code, message, options);
    this.name = 'BirchAuthError';
  }
}

export class BirchSessionExpiredError extends BirchError {
  constructor(code: string, message: string, options: BirchErrorOptions = {}) {
    super(code, message, { status: options.status ?? 404, ...options });
    this.name = 'BirchSessionExpiredError';
  }
}

export class BirchUpstreamError extends BirchError {
  constructor(code: string, message: string, options: BirchErrorOptions = {}) {
    super(code, message, options);
    this.name = 'BirchUpstreamError';
  }
}

export class BirchValidationError extends BirchError {
  constructor(code: string, message: string, options: BirchErrorOptions = {}) {
    super(code, message, { status: options.status ?? 400, reconnectRequired: false, ...options });
    this.name = 'BirchValidationError';
  }
}

/**
 * Scrubs Bearer tokens, JWTs, OAuth token fields, and Authorization headers from
 * error messages, upstream bodies, structured details, and log payloads.
 */
export class BirchErrorSanitizer {
  private static readonly DEFAULT_MAX_BODY_LENGTH = 500;
  private static readonly DEFAULT_MAX_MESSAGE_LENGTH = 1000;
  private static readonly DEFAULT_MAX_DEPTH = 8;
  private static readonly MAX_RETRY_AFTER_LENGTH = 64;
  private static readonly TRUNCATION_SUFFIX = '... [truncated]';

  private static readonly SENSITIVE_KEY_PATTERN = /^(?:authorization|proxy-authorization|access_token|refresh_token|registration_access_token|code_verifier|client_secret|id_token|oauth_token|cookie|set-cookie|x-api-key)$/i;

  private static readonly JSON_SECRET_PATTERN = /("(?:access_token|refresh_token|registration_access_token|code_verifier|client_secret|id_token|oauth_token|authorization|proxy-authorization|cookie|set-cookie|x-api-key)"\s*:\s*")([^"\\]*(?:\\.[^"\\]*)*)(")/gi;
  private static readonly HEADER_OR_COLON_SECRET_PATTERN = /(\b(?:authorization|proxy-authorization|access_token|refresh_token|registration_access_token|code_verifier|client_secret|id_token|oauth_token|cookie|set-cookie|x-api-key)\s*:\s*)([^\r\n,;}\]]+)/gi;
  private static readonly QUERY_OR_FORM_SECRET_PATTERN = /(\b(?:access_token|refresh_token|registration_access_token|code_verifier|client_secret|id_token|oauth_token|authorization)\s*=\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s&;,}"'\r\n]+)/gi;
  private static readonly AUTH_SCHEME_PATTERN = /\b(Bearer|Basic)(?:\s+|%20)([^\s"',;}\]\r\n]+)/gi;
  private static readonly JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]*)?/g;

  private readonly maxBodyLength: number;
  private readonly maxMessageLength: number;
  private readonly maxDepth: number;

  constructor(options: BirchErrorSanitizerOptions = {}) {
    this.maxBodyLength = this.normalizePositiveInt(
      options.maxBodyLength,
      BirchErrorSanitizer.DEFAULT_MAX_BODY_LENGTH,
    );
    this.maxMessageLength = this.normalizePositiveInt(
      options.maxMessageLength,
      BirchErrorSanitizer.DEFAULT_MAX_MESSAGE_LENGTH,
    );
    this.maxDepth = this.normalizePositiveInt(
      options.maxDepth,
      BirchErrorSanitizer.DEFAULT_MAX_DEPTH,
    );
  }

  /** Scrubs all credential patterns from text without truncating. */
  scrubText(input: string): string {
    if (!input) return '';
    return input
      .replace(BirchErrorSanitizer.JSON_SECRET_PATTERN, '$1[REDACTED]$3')
      .replace(BirchErrorSanitizer.HEADER_OR_COLON_SECRET_PATTERN, '$1[REDACTED]')
      .replace(BirchErrorSanitizer.QUERY_OR_FORM_SECRET_PATTERN, '$1[REDACTED]')
      .replace(BirchErrorSanitizer.AUTH_SCHEME_PATTERN, '$1 [REDACTED]')
      .replace(BirchErrorSanitizer.JWT_PATTERN, '[REDACTED_JWT]');
  }

  /** Scrubs and truncates an error message to a safe bounded length. */
  sanitizeMessage(input: string, maxLength = this.maxMessageLength): string {
    const scrubbed = this.scrubText(input).trim();
    return this.truncate(scrubbed, maxLength);
  }

  /** Scrubs and truncates an upstream HTTP response body for safe inclusion in errors. */
  sanitizeUpstreamBody(rawBody: string, maxLength = this.maxBodyLength): string {
    if (!rawBody) return '';
    const normalized = rawBody.replace(/\s+/g, ' ').trim();
    const scrubbed = this.scrubText(normalized);
    return this.truncate(scrubbed, maxLength);
  }

  /** Normalizes and sanitizes a Retry-After header value (seconds or HTTP-date). */
  sanitizeRetryAfter(value: string | null | undefined): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const scrubbed = this.scrubText(trimmed);
    if (scrubbed.includes('[REDACTED')) return undefined;
    if (/^\d{1,15}$/.test(scrubbed)) return scrubbed;
    if (/^[A-Za-z0-9, :GMTUTC+-]{4,64}$/.test(scrubbed)) {
      return scrubbed.slice(0, BirchErrorSanitizer.MAX_RETRY_AFTER_LENGTH);
    }
    return undefined;
  }

  /** Recursively scrubs secrets from arbitrary structured details or log values. */
  sanitizeValue(value: unknown, depth = 0, seen: WeakSet<object> = new WeakSet()): unknown {
    if (value === null || value === undefined) return value;
    if (typeof value === 'string') return this.sanitizeMessage(value, this.maxMessageLength);
    if (typeof value === 'number' || typeof value === 'boolean') return value;
    if (typeof value === 'bigint') return value.toString();
    if (value instanceof Error) {
      return {
        name:    this.sanitizeMessage(value.name || 'Error', 128),
        message: this.sanitizeMessage(value.message || 'Unknown error', this.maxMessageLength),
      };
    }
    if (typeof value !== 'object') return this.sanitizeMessage(String(value), this.maxMessageLength);
    if (seen.has(value)) return '[Circular]';
    if (depth >= this.maxDepth) return '[MaxDepth]';

    seen.add(value);
    if (Array.isArray(value)) {
      return value.map(item => this.sanitizeValue(item, depth + 1, seen));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (BirchErrorSanitizer.SENSITIVE_KEY_PATTERN.test(key)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = this.sanitizeValue(entry, depth + 1, seen);
      }
    }
    return sanitized;
  }

  /** Sanitizes a details record safely, returning undefined when absent. */
  sanitizeDetails(details: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
    if (!details) return undefined;
    return this.sanitizeValue(details) as Record<string, unknown>;
  }

  /** Converts any unknown error into a sanitized BirchError subclass instance. */
  sanitizeError(error: unknown, fallbackMessage = 'Birch MCP request failed'): BirchError {
    if (error instanceof BirchError) {
      const safeMessage = this.sanitizeMessage(error.message || fallbackMessage);
      const safeDetails = this.sanitizeDetails(error.details);
      const safeRetryAfter = this.sanitizeRetryAfter(error.retryAfter);
      const options: BirchErrorOptions = {
        status:            error.status,
        retryAfter:        safeRetryAfter,
        reconnectRequired: error.reconnectRequired,
        details:           safeDetails,
      };
      if (error instanceof BirchAuthError) return new BirchAuthError(error.code, safeMessage, options);
      if (error instanceof BirchSessionExpiredError) return new BirchSessionExpiredError(error.code, safeMessage, options);
      if (error instanceof BirchValidationError) return new BirchValidationError(error.code, safeMessage, options);
      if (error instanceof BirchUpstreamError) return new BirchUpstreamError(error.code, safeMessage, options);
      return new BirchError(error.code, safeMessage, options);
    }

    const rawMessage = error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : fallbackMessage;
    const safeMessage = this.sanitizeMessage(rawMessage || fallbackMessage) || fallbackMessage;
    return new BirchUpstreamError('upstream_error', safeMessage);
  }

  /** Returns a plain, secret-free object suitable for structured logging. */
  toSafeLogObject(error: BirchError): Record<string, unknown> {
    const safe = this.sanitizeError(error);
    return {
      name:              safe.name,
      code:              safe.code,
      message:           safe.message,
      ...(safe.status !== undefined ? { status: safe.status } : {}),
      ...(safe.retryAfter !== undefined ? { retryAfter: safe.retryAfter } : {}),
      reconnectRequired: safe.reconnectRequired,
      ...(safe.details !== undefined ? { details: safe.details } : {}),
    };
  }

  private truncate(text: string, maxLength: number): string {
    const limit = this.normalizePositiveInt(maxLength, this.maxMessageLength);
    if (text.length <= limit) return text;
    const suffix = BirchErrorSanitizer.TRUNCATION_SUFFIX;
    if (limit <= suffix.length) return text.slice(0, limit);
    return `${ text.slice(0, limit - suffix.length) }${ suffix }`;
  }

  private normalizePositiveInt(value: number | undefined, fallback: number): number {
    if (typeof value === 'number' && Number.isFinite(value) && value >= 1) {
      return Math.floor(value);
    }
    return fallback;
  }
}
