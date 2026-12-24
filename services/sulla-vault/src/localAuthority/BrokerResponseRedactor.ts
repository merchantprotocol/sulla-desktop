// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { BrokerExecuteRequest, BrokerExecuteResponse, BrokerInjection } from '../contracts.js';
import { MAX_CREDENTIAL_BYTES, MAX_REDACTION_SECRETS, MAX_REDACTION_VARIANT_BYTES } from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';

export interface InjectedCredentialCollectionInput {
  readonly value:          string;
  readonly injected:       string;
  readonly scheme?:        BrokerInjection['scheme'];
  readonly basicClientId?: string;
}

/**
 * Single-pass, longest-first response and error redactor for authenticated generic
 * integration-proxy calls. Compiles one escaped alternation regex over deduped secret
 * variants so overlapping secrets cannot leak partially and `[REDACTED]` is never corrupted.
 */
export class BrokerResponseRedactor {
  static readonly REDACTED = '[REDACTED]';

  private static readonly MIN_CLIENT_ID_LENGTH = 8;
  private static readonly BARE_SCHEME_PATTERN = /^(?:Bearer|Bot|Token|Basic)\s*$/i;
  private static readonly SCHEME_PREFIX_PATTERN = /^(?:Bearer|Bot|Token|Basic)\s+/i;
  private static readonly REGEX_METACHAR_PATTERN = /[.*+?^${}()|[\]\\]/g;
  private static readonly GENERIC_CLIENT_ID_TOKENS: ReadonlySet<string> = new Set([
    'api', 'user', 'admin', 'client', 'token', 'key', 'username', 'password', 'default',
    'oauth', 'service', 'account', 'guest', 'root', 'test', 'demo', 'public', 'private',
    'secret', 'bearer', 'basic', 'auth', 'login', 'app', 'bot', 'system',
  ]);

  /**
   * Decides whether a `BasicClient` client_id should be collected for redaction.
   * Empty-secret credentials (e.g. Stripe username-as-key) always collect a non-empty client_id;
   * otherwise short or generic client IDs are excluded so they never corrupt normal JSON responses.
   */
  shouldCollectBasicClientId(basicClientId: string, secretValue: string): boolean {
    if (basicClientId.length === 0) return false;
    if (secretValue.length === 0) return true;
    if (basicClientId.length < BrokerResponseRedactor.MIN_CLIENT_ID_LENGTH) return false;
    return !BrokerResponseRedactor.GENERIC_CLIENT_ID_TOKENS.has(basicClientId.trim().toLowerCase());
  }

  /**
   * Collects the actual injected secret values for one broker injection.
   * Guards empty values so bare scheme prefixes (e.g. `"Bearer "`) are never collected.
   */
  collectInjectedValues(input: InjectedCredentialCollectionInput): string[] {
    const collected: string[] = [];
    const { value, injected, scheme, basicClientId } = input;

    if (scheme === 'GitHubBasic') {
      if (value.length > 0) {
        collected.push(value, injected);
        if (injected.startsWith('Basic ') && injected.length > 'Basic '.length) {
          collected.push(injected.slice('Basic '.length));
        }
      }
      return collected;
    }

    if (scheme === 'BasicClient') {
      if (value.length > 0) collected.push(value);
      if (typeof basicClientId === 'string' && this.shouldCollectBasicClientId(basicClientId, value)) {
        collected.push(basicClientId);
      }
      if (value.length > 0 || (typeof basicClientId === 'string' && basicClientId.length > 0)) {
        collected.push(injected);
        if (injected.startsWith('Basic ') && injected.length > 'Basic '.length) {
          collected.push(injected.slice('Basic '.length));
        }
      }
      return collected;
    }

    if (value.length > 0) {
      collected.push(value);
      if (injected.length > 0 && injected !== value) collected.push(injected);
      if (injected.startsWith('Basic ') && injected.length > 'Basic '.length) {
        collected.push(injected.slice('Basic '.length));
      }
    }
    return collected;
  }

  /**
   * Generates deduped, longest-first encoding variants for all collected secrets while enforcing
   * secret count and memory bounds and filtering out empty or trivial strings.
   */
  buildVariants(secrets: readonly string[]): string[] {
    const uniqueSecrets = [...new Set(secrets.filter(secret => typeof secret === 'string' && this.isSafeRedactionVariant(secret)))];
    if (uniqueSecrets.length > MAX_REDACTION_SECRETS || uniqueSecrets.some(secret => Buffer.byteLength(secret, 'utf8') > MAX_CREDENTIAL_BYTES)) {
      throw new Error('Credential redaction exceeded its input bound');
    }

    const variants = new Set<string>();
    let variantBytes = 0;
    const add = (candidate: string): void => {
      if (!this.isSafeRedactionVariant(candidate)) return;
      if (!variants.has(candidate)) {
        variantBytes += Buffer.byteLength(candidate, 'utf8');
        if (variantBytes > MAX_REDACTION_VARIANT_BYTES) {
          throw new Error('Credential redaction exceeded its memory bound');
        }
        variants.add(candidate);
      }
    };

    for (const secret of uniqueSecrets) {
      add(secret);
      add(encodeURIComponent(secret));
      add(JSON.stringify(secret).slice(1, -1));
      add(new URLSearchParams({ value: secret }).toString().slice('value='.length));
      if (!BrokerResponseRedactor.SCHEME_PREFIX_PATTERN.test(secret)) {
        add(`Bearer ${ secret }`);
        add(`Bot ${ secret }`);
        add(`Token ${ secret }`);
      }
      const encoded = Buffer.from(secret, 'utf8');
      add(encoded.toString('base64'));
      add(encoded.toString('base64url'));
    }

    return [...variants].sort((left, right) => right.length - left.length || left.localeCompare(right));
  }

  /** Compiles a single-pass, longest-first alternation regex across all secret variants. */
  compilePattern(secrets: readonly string[]): RegExp | null {
    const variants = this.buildVariants(secrets);
    if (variants.length === 0) return null;
    const alternation = variants
      .map(variant => variant.replace(BrokerResponseRedactor.REGEX_METACHAR_PATTERN, '\\$&'))
      .join('|');
    return new RegExp(alternation, 'g');
  }

  redactText(value: string, secrets: readonly string[]): string {
    const pattern = this.compilePattern(secrets);
    return this.redactStringWithPattern(value, pattern);
  }

  redactStructuredJson(value: unknown, secrets: readonly string[]): unknown {
    const pattern = this.compilePattern(secrets);
    return this.redactStructuredValue(value, pattern);
  }

  redactHeaders<T extends Record<string, string | string[]>>(headers: T, secrets: readonly string[]): T {
    const pattern = this.compilePattern(secrets);
    return this.redactHeadersWithPattern(headers, pattern);
  }

  /**
   * Redacts both response headers (string and string[]) and body (JSON or text, 2xx and non-2xx).
   * Throws when opaque binary responses (non-empty base64) or unsupported types cannot be redacted.
   */
  redactResponse(
    response: BrokerExecuteResponse,
    responseType: NonNullable<BrokerExecuteRequest['responseType']>,
    secrets: readonly string[],
  ): BrokerExecuteResponse {
    const pattern = this.compilePattern(secrets);
    const headers = this.redactHeadersWithPattern(response.headers as Record<string, string | string[]>, pattern) as Record<string, string>;
    const body = this.redactBodyWithPattern(response.body, responseType, pattern);
    return { ...response, headers, body };
  }

  /**
   * Scrubs injected secret echoes from thrown upstream errors (including any error-message body
   * snippets) while preserving `LocalVaultError` metadata and identity when nothing changed.
   */
  redactError(error: unknown, secrets: readonly string[]): unknown {
    if (!(error instanceof Error)) return error;
    const pattern = this.compilePattern(secrets);
    if (!pattern) return error;

    const redactedMessage = this.redactStringWithPattern(error.message, pattern);
    if (error instanceof LocalVaultError) {
      const redactedReason = typeof error.reason === 'string'
        ? this.redactStringWithPattern(error.reason, pattern)
        : error.reason;
      if (redactedMessage === error.message && redactedReason === error.reason) return error;
      return new LocalVaultError(
        error.code,
        error.status,
        redactedMessage,
        redactedReason,
        error.approvalContext,
        error.retryAfterSeconds,
      );
    }

    if (redactedMessage === error.message) return error;
    const scrubbed = new Error(redactedMessage);
    scrubbed.name = error.name;
    return scrubbed;
  }

  private isSafeRedactionVariant(candidate: string): boolean {
    if (!candidate || candidate.trim().length === 0) return false;
    if (candidate.length < 2) return false;
    if (!/[A-Za-z0-9]/.test(candidate)) return false;
    if (BrokerResponseRedactor.BARE_SCHEME_PATTERN.test(candidate)) return false;
    if (candidate.length < 4 && BrokerResponseRedactor.REDACTED.includes(candidate)) return false;
    return true;
  }

  private redactStringWithPattern(value: string, pattern: RegExp | null): string {
    if (!pattern || value.length === 0) return value;
    pattern.lastIndex = 0;
    return value.replace(pattern, BrokerResponseRedactor.REDACTED);
  }

  private redactHeadersWithPattern<T extends Record<string, string | string[]>>(headers: T, pattern: RegExp | null): T {
    const output: Record<string, string | string[]> = {};
    for (const [name, rawValue] of Object.entries(headers ?? {})) {
      const safeName = this.redactStringWithPattern(name, pattern);
      if (typeof rawValue === 'string') {
        output[safeName] = this.redactStringWithPattern(rawValue, pattern);
      } else if (Array.isArray(rawValue)) {
        output[safeName] = rawValue.map(entry => typeof entry === 'string'
          ? this.redactStringWithPattern(entry, pattern)
          : entry);
      }
    }
    return output as T;
  }

  private redactBodyWithPattern(
    body: unknown,
    responseType: NonNullable<BrokerExecuteRequest['responseType']>,
    pattern: RegExp | null,
  ): unknown {
    if (responseType === 'base64') {
      if (body === '') return body;
      // Opaque bytes cannot be safely rewritten. Unmarked binary routes never enter this guard.
      throw new Error('Opaque binary response cannot be safely redacted');
    }
    if (responseType === 'text') {
      if (typeof body !== 'string') throw new Error('Expected string body for text response redaction');
      return this.redactStringWithPattern(body, pattern);
    }
    if (responseType !== 'json') {
      throw new Error('Unsupported response type for redaction');
    }
    if (typeof body === 'string') return this.redactStringWithPattern(body, pattern);
    return this.redactStructuredValue(body, pattern);
  }

  private redactStructuredValue(value: unknown, pattern: RegExp | null): unknown {
    if (!pattern) return value;
    if (typeof value === 'string') return this.redactStringWithPattern(value, pattern);
    if (Array.isArray(value)) return value.map(entry => this.redactStructuredValue(entry, pattern));
    if (value === null || typeof value !== 'object') return value;

    const entries = new Map<string, unknown>();
    const collidedKeys = new Set<string>();
    for (const [key, entry] of Object.entries(value)) {
      const redactedKey = this.redactStringWithPattern(key, pattern);
      const redactedValue = this.redactStructuredValue(entry, pattern);
      // Preserve values when redacted keys collide without appending text that could recreate a secret.
      if (entries.has(redactedKey)) {
        const existing = entries.get(redactedKey);
        if (collidedKeys.has(redactedKey) && Array.isArray(existing)) {
          existing.push(redactedValue);
        } else {
          entries.set(redactedKey, [existing, redactedValue]);
          collidedKeys.add(redactedKey);
        }
      } else {
        entries.set(redactedKey, redactedValue);
      }
    }
    return Object.fromEntries(entries);
  }
}
