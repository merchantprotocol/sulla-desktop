// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  TWILIO_ACCOUNT_ID_PATTERN,
  TWILIO_ALLOWED_HOSTS,
  TWILIO_DEFAULT_HOST,
  TWILIO_HTTP_METHODS,
  type TwilioAllowedHost,
  type TwilioHttpMethod,
} from './TwilioEndpoints';
import { TwilioError } from './TwilioError';

const MAX_PATH_LENGTH = 8192;
const ENCODED_TRAVERSAL_PATTERN = /%(?:2f|5c|2e|00)/i;
const SAFE_SEGMENT_PATTERN = /^(?:[A-Za-z0-9._~+@:()-]|%[0-9A-Fa-f]{2})+$/;
const METHOD_OVERRIDE_KEY_PATTERN = /^(?:_method|x[-_]http[-_]method(?:[-_]override)?|x[-_]method[-_]override)$/i;
const BUY_NUMBER_PATH_PATTERN = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers(?:\.json|\/(?:Local|TollFree|Mobile)(?:\.json)?)?$/i;
const ACCOUNT_RESOURCE_PATH_PATTERN = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}(?:\.json)?$/i;
const NUMBER_RESOURCE_PATH_PATTERN = /^\/2010-04-01\/Accounts\/AC[0-9a-fA-F]{32}\/IncomingPhoneNumbers\/PN[0-9a-fA-F]{32}(?:\.json)?$/i;
const SUBACCOUNT_COLLECTION_PATH_PATTERN = /^\/2010-04-01\/Accounts(?:\.json)?$/i;
const TOOL_FIELDS: readonly string[] = Object.freeze(['method', 'path', 'host', 'query', 'body', 'confirm', 'headers', 'accountId']);
const PROXY_FIELDS: readonly string[] = Object.freeze(['method', 'path', 'host', 'query', 'body', 'confirm', 'headers']);

export type TwilioScalar = string | number | boolean;
export type TwilioFlatRecord = Record<string, TwilioScalar | TwilioScalar[]>;

export interface ValidatedTwilioRawRequest {
  readonly method:    TwilioHttpMethod;
  readonly host:      TwilioAllowedHost;
  readonly path:      string;
  readonly url:       URL;
  readonly query?:    TwilioFlatRecord;
  readonly body?:     TwilioFlatRecord;
  readonly confirm:   boolean;
  readonly accountId?: string;
}

/** Validates raw Twilio request envelopes, canonical paths, flat records, and destructive-action gates. */
export class TwilioRawRequestEnvelope {
  accepts(input: unknown, source: 'tool' | 'proxy' = 'tool'): input is Record<string, unknown> {
    return this.refusal(input, source) === undefined;
  }

  /** Why the envelope is refused, naming unexpected fields; undefined when accepted. */
  refusal(input: unknown, source: 'tool' | 'proxy' = 'tool'): string | undefined {
    if (!this.isPlainObject(input)) return 'Twilio raw_request takes one flat JSON object.';
    const fields = this.fields(source);
    const unexpected = Object.keys(input).filter(key => !fields.includes(key));
    if (!unexpected.length) return undefined;
    const named = unexpected.slice(0, 3).map(key => `"${ this.safeName(key) }"`).join(', ');
    const more = unexpected.length > 3 ? ` and ${ unexpected.length - 3 } more` : '';
    return `Twilio raw_request does not accept the field${ unexpected.length > 1 ? 's' : '' } ${ named }${ more }. ` +
      `Allowed top-level fields: ${ fields.join(', ') }. Use path and host (never a full URL), and put Twilio parameters in query or body.`;
  }

  /** Validate and normalize a raw Twilio request, rejecting invalid paths, hosts, headers, and unconfirmed destructive calls. */
  validate(input: unknown, source: 'tool' | 'proxy' = 'tool'): ValidatedTwilioRawRequest {
    const refusal = this.refusal(input, source);
    if (refusal) throw new TwilioError(400, refusal);
    const record = input as Record<string, unknown>;

    if (record.headers !== undefined) {
      if (!this.isPlainObject(record.headers) || Object.keys(record.headers).length > 0) {
        throw new TwilioError(400, 'invalid_operation: Twilio does not accept caller-supplied headers.');
      }
    }

    let accountId: string | undefined;
    if (record.accountId !== undefined) {
      if (typeof record.accountId !== 'string' || !TWILIO_ACCOUNT_ID_PATTERN.test(record.accountId)) {
        throw new TwilioError(400, 'Twilio accountId must be 1–128 characters of letters, numbers, ".", "_", or "-".');
      }
      accountId = record.accountId;
    }

    const method = this.parseMethod(record.method);
    const host = this.parseHost(record.host);
    const path = this.validateCanonicalPath(record.path);
    const query = this.validateFlatRecord(record.query, 'query');
    const body = this.validateBody(method, record.body);
    const url = this.buildUrl(host, path, query);

    if (this.requiresConfirm(method, path, query, body) && record.confirm !== true) {
      throw new TwilioError(400, 'This destructive or chargeable Twilio raw_request requires raw JSON boolean confirm: true.');
    }

    return {
      method,
      host,
      path,
      url,
      query,
      body,
      confirm: record.confirm === true,
      accountId,
    };
  }

  /** Validate a canonical path (no scheme, host, query, fragment, traversal, encoded slash/dot, or empty segments). */
  validateCanonicalPath(pathInput: unknown): string {
    if (typeof pathInput !== 'string' || pathInput.length === 0 || pathInput.length > MAX_PATH_LENGTH) {
      throw new TwilioError(400, 'Provide a canonical Twilio API path starting with /.');
    }
    if (!pathInput.startsWith('/') || /^https?:\/\//i.test(pathInput) || /https?:\/\//i.test(pathInput)) {
      throw new TwilioError(400, 'Twilio path must be a relative canonical path starting with /, never a full URL.');
    }
    if (pathInput.includes('?') || pathInput.includes('#') || pathInput.includes(';') ||
        pathInput.includes('\\') || pathInput.includes('//') || /[\s\x00-\x1f\x7f]/.test(pathInput)) {
      throw new TwilioError(400, 'Twilio path contains forbidden characters, query string, or duplicate slashes.');
    }
    if (ENCODED_TRAVERSAL_PATTERN.test(pathInput)) {
      throw new TwilioError(400, 'Twilio path contains forbidden percent-encoded path traversal characters.');
    }

    const segments = pathInput.slice(1).split('/');
    if (segments.length === 0 || segments.some(segment => segment.length === 0)) {
      throw new TwilioError(400, 'Twilio path must contain non-empty canonical path segments.');
    }
    for (const segment of segments) {
      if (segment === '.' || segment === '..' || !SAFE_SEGMENT_PATTERN.test(segment)) {
        throw new TwilioError(400, 'Twilio path contains invalid or traversal path segments.');
      }
      let decoded: string;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        throw new TwilioError(400, 'Twilio path contains malformed percent-encoding.');
      }
      if (decoded === '.' || decoded === '..' || /[\/\\#;?\x00-\x1f\x7f]/.test(decoded)) {
        throw new TwilioError(400, 'Twilio path contains forbidden traversal or delimiter characters.');
      }
    }
    return pathInput;
  }

  /** Validate a v2010 pagination URI (canonical path on api.twilio.com with optional query string; never an absolute URL). */
  validateV2010PageUri(pageUriInput: unknown, requiredPathPrefix: string): URL {
    if (typeof pageUriInput !== 'string' || pageUriInput.length === 0 || pageUriInput.length > MAX_PATH_LENGTH) {
      throw new TwilioError(400, 'Twilio pageUri must be a non-empty canonical relative path.');
    }
    if (!pageUriInput.startsWith('/') || pageUriInput.startsWith('//') || /https?:\/\//i.test(pageUriInput) ||
        pageUriInput.includes('#') || pageUriInput.includes('\\') || /[\s\x00-\x1f\x7f]/.test(pageUriInput)) {
      throw new TwilioError(400, 'Twilio pageUri must be a relative path on api.twilio.com, never an absolute URL.');
    }
    const queryIndex = pageUriInput.indexOf('?');
    const rawPath = queryIndex === -1 ? pageUriInput : pageUriInput.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? '' : pageUriInput.slice(queryIndex + 1);
    const canonicalPath = this.validateCanonicalPath(rawPath);
    if (!canonicalPath.startsWith(requiredPathPrefix)) {
      throw new TwilioError(400, `Twilio pageUri path must stay within ${ requiredPathPrefix }.`);
    }
    const url = new URL(`https://${ TWILIO_DEFAULT_HOST }${ canonicalPath }`);
    this.appendValidatedRawQuery(url, rawQuery);
    return url;
  }

  /** Validate a v1/v2 pagination URL against one exact allowlisted host and canonical /v[12]/... path. */
  validateVersionedPageUrl(pageUrlInput: unknown, expectedHost: TwilioAllowedHost): URL {
    if (typeof pageUrlInput !== 'string' || pageUrlInput.length === 0 || pageUrlInput.length > MAX_PATH_LENGTH) {
      throw new TwilioError(400, 'Twilio pageUrl must be a valid HTTPS URL.');
    }
    if (pageUrlInput.includes('#') || pageUrlInput.includes('\\') || /[\s\x00-\x1f\x7f]/.test(pageUrlInput)) {
      throw new TwilioError(400, 'Twilio pageUrl contains forbidden characters or fragments.');
    }
    const expectedOrigin = `https://${ expectedHost }`;
    if (!pageUrlInput.startsWith(`${ expectedOrigin }/`)) {
      throw new TwilioError(400, `Twilio pageUrl must target https://${ expectedHost }.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(pageUrlInput);
    } catch {
      throw new TwilioError(400, 'Twilio pageUrl is not a valid URL.');
    }
    if (parsed.protocol !== 'https:' || parsed.hostname !== expectedHost || parsed.port !== '' ||
        parsed.username !== '' || parsed.password !== '') {
      throw new TwilioError(400, `Twilio pageUrl must target https://${ expectedHost } without credentials or custom ports.`);
    }
    const remainder = pageUrlInput.slice(expectedOrigin.length);
    const queryIndex = remainder.indexOf('?');
    const rawPath = queryIndex === -1 ? remainder : remainder.slice(0, queryIndex);
    const rawQuery = queryIndex === -1 ? '' : remainder.slice(queryIndex + 1);
    const canonicalPath = this.validateCanonicalPath(rawPath);
    if (!/^\/v[12]\//.test(canonicalPath)) {
      throw new TwilioError(400, 'Twilio pageUrl path must be a canonical /v1/ or /v2/ endpoint path.');
    }
    const url = new URL(`${ expectedOrigin }${ canonicalPath }`);
    this.appendValidatedRawQuery(url, rawQuery);
    return url;
  }

  /** Build a canonical HTTPS URL on an allowlisted Twilio host with query params appended via URLSearchParams.append. */
  buildUrl(host: TwilioAllowedHost, canonicalPath: string, query?: TwilioFlatRecord): URL {
    const url = new URL(`https://${ host }${ canonicalPath }`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        for (const part of Array.isArray(value) ? value : [value]) {
          url.searchParams.append(key, String(part));
        }
      }
    }
    return url;
  }

  /** Validate a flat query or body object (scalars or arrays of scalars, no method-override keys). */
  validateFlatRecord(input: unknown, kind: 'query' | 'body'): TwilioFlatRecord | undefined {
    if (input === undefined) return undefined;
    if (!this.isPlainObject(input)) {
      throw new TwilioError(400, `Twilio ${ kind } must be a flat JSON object.`);
    }
    const result: TwilioFlatRecord = {};
    for (const [key, value] of Object.entries(input)) {
      if (METHOD_OVERRIDE_KEY_PATTERN.test(key)) {
        throw new TwilioError(400, `Twilio ${ kind } does not allow HTTP method-override parameter "${ this.safeName(key) }".`);
      }
      if (value === undefined || value === null) continue;
      if (Array.isArray(value)) {
        const items: TwilioScalar[] = [];
        for (const item of value) {
          if (!this.isScalar(item)) {
            throw new TwilioError(400, `Twilio ${ kind } array values for "${ this.safeName(key) }" must be strings, numbers, or booleans.`);
          }
          items.push(item);
        }
        result[key] = items;
      } else if (this.isScalar(value)) {
        result[key] = value;
      } else {
        throw new TwilioError(400, `Twilio ${ kind } value for "${ this.safeName(key) }" must be a string, number, boolean, or array of primitives.`);
      }
    }
    return result;
  }

  /** Defense-in-depth destructive/chargeable check for raw_request (Vault remains authoritative). */
  requiresConfirm(
    method: TwilioHttpMethod,
    canonicalPath: string,
    query?: TwilioFlatRecord,
    body?: TwilioFlatRecord,
  ): boolean {
    if (method === 'DELETE') return true;
    if (method !== 'POST' && method !== 'PUT') return false;
    if (BUY_NUMBER_PATH_PATTERN.test(canonicalPath)) return true;
    if (ACCOUNT_RESOURCE_PATH_PATTERN.test(canonicalPath) && this.hasStatusClosed(body, query)) return true;
    if (NUMBER_RESOURCE_PATH_PATTERN.test(canonicalPath) && this.hasTransferAccountSid(body, query)) return true;
    return false;
  }

  /** True when a raw_request targets /2010-04-01/Accounts subaccount management endpoints. */
  isSubaccountManagementPath(method: TwilioHttpMethod, canonicalPath: string): boolean {
    if (SUBACCOUNT_COLLECTION_PATH_PATTERN.test(canonicalPath)) return true;
    return (method === 'POST' || method === 'PUT') && ACCOUNT_RESOURCE_PATH_PATTERN.test(canonicalPath);
  }

  private parseMethod(input: unknown): TwilioHttpMethod {
    if (input === undefined) return 'GET';
    if (typeof input !== 'string') throw new TwilioError(400, 'Twilio HTTP method must be GET, POST, PUT, or DELETE.');
    const upper = input.toUpperCase();
    if (!(TWILIO_HTTP_METHODS as readonly string[]).includes(upper)) {
      throw new TwilioError(400, 'Unsupported Twilio HTTP method. Allowed: GET, POST, PUT, DELETE.');
    }
    return upper as TwilioHttpMethod;
  }

  private parseHost(input: unknown): TwilioAllowedHost {
    if (input === undefined) return TWILIO_DEFAULT_HOST;
    if (typeof input !== 'string') throw new TwilioError(400, 'Twilio host must be an allowlisted Twilio API hostname.');
    const normalized = input.toLowerCase();
    if (!(TWILIO_ALLOWED_HOSTS as readonly string[]).includes(normalized)) {
      throw new TwilioError(400, `Twilio host "${ this.safeName(input) }" is not allowed. Allowed hosts: ${ TWILIO_ALLOWED_HOSTS.join(', ') }.`);
    }
    return normalized as TwilioAllowedHost;
  }

  private validateBody(method: TwilioHttpMethod, input: unknown): TwilioFlatRecord | undefined {
    if (input === undefined) return undefined;
    if (method !== 'POST' && method !== 'PUT') {
      throw new TwilioError(400, `Twilio ${ method } requests do not accept a request body.`);
    }
    return this.validateFlatRecord(input, 'body');
  }

  private appendValidatedRawQuery(url: URL, rawQuery: string): void {
    if (!rawQuery) return;
    const params = new URLSearchParams(rawQuery);
    for (const [key, value] of params.entries()) {
      if (METHOD_OVERRIDE_KEY_PATTERN.test(key)) {
        throw new TwilioError(400, `Twilio pagination query does not allow HTTP method-override parameter "${ this.safeName(key) }".`);
      }
      url.searchParams.append(key, value);
    }
  }

  private hasStatusClosed(body?: TwilioFlatRecord, query?: TwilioFlatRecord): boolean {
    for (const record of [body, query]) {
      if (!record) continue;
      for (const [key, value] of Object.entries(record)) {
        if (key.toLowerCase() !== 'status') continue;
        const values = Array.isArray(value) ? value : [value];
        if (values.some(item => typeof item === 'string' && /^closed$/i.test(item.trim()))) return true;
      }
    }
    return false;
  }

  private hasTransferAccountSid(body?: TwilioFlatRecord, query?: TwilioFlatRecord): boolean {
    for (const record of [body, query]) {
      if (!record) continue;
      for (const [key, value] of Object.entries(record)) {
        if (key.toLowerCase() !== 'accountsid') continue;
        const values = Array.isArray(value) ? value : [value];
        if (values.some(item => String(item).trim().length > 0)) return true;
      }
    }
    return false;
  }

  private fields(source: 'tool' | 'proxy'): readonly string[] {
    return source === 'tool' ? TOOL_FIELDS : PROXY_FIELDS;
  }

  private isPlainObject(input: unknown): input is Record<string, unknown> {
    return Boolean(input) && typeof input === 'object' && !Array.isArray(input);
  }

  private isScalar(input: unknown): input is TwilioScalar {
    if (typeof input === 'string' || typeof input === 'boolean') return true;
    return typeof input === 'number' && Number.isFinite(input);
  }

  private safeName(key: string): string {
    if (/^SK[0-9a-fA-F]{32}$/i.test(key)) return '[REDACTED]';
    const printable = key.replace(/[^\x20-\x7e]/g, '?');
    return printable.length > 40 ? `${ printable.slice(0, 40) }…` : printable;
  }
}
