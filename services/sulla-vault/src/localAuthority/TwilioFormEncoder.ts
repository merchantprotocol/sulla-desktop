// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LocalVaultError } from './LocalVaultError.js';

const QUERY_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9.]*(?:[<>]=?)?$/;
const BODY_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9.]{0,127}$/;
const METHOD_OVERRIDE_PATTERN = /^(?:_?method|x[-_]http[-_]method(?:[-_]override)?|x[-_]method[-_]override)$/i;
const MAX_ARRAY_ITEMS = 10;
const MAX_BODY_BYTES = 256 * 1024;

/**
 * Validates Twilio query parameters and encodes POST/PUT/PATCH bodies as either
 * application/x-www-form-urlencoded URLSearchParams (default, preserving repeated array keys)
 * or plain JSON objects (`bodyEncoding: 'json'`) within the 256 KiB payload cap.
 */
export class TwilioFormEncoder {
  validateQuery(searchParams: URLSearchParams): void {
    for (const key of searchParams.keys()) {
      if (METHOD_OVERRIDE_PATTERN.test(key)) {
        throw new LocalVaultError('invalid_operation', 400, 'HTTP method override is not supported.');
      }
      if (key.length > 128 || !QUERY_KEY_PATTERN.test(key)) {
        throw new LocalVaultError('invalid_operation', 400, 'Twilio query parameter name is invalid.');
      }
    }
  }

  encodeBody(
    method: string,
    body: unknown,
    bodyEncoding?: 'json',
  ): URLSearchParams | Record<string, unknown> | undefined {
    if (method === 'GET' || method === 'DELETE') {
      if (body !== undefined) {
        throw new LocalVaultError('invalid_operation', 400, `Twilio ${ method } requests must not include a request body.`);
      }
      return undefined;
    }

    if (body === undefined) return undefined;
    if (bodyEncoding === 'json') {
      return this.encodeJsonBody(body);
    }
    if (!this.isPlainObject(body)) {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio request body must be a flat JSON object.');
    }

    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(body)) {
      if (METHOD_OVERRIDE_PATTERN.test(key)) {
        throw new LocalVaultError('invalid_operation', 400, 'HTTP method override is not supported.');
      }
      if (!BODY_KEY_PATTERN.test(key)) {
        throw new LocalVaultError('invalid_operation', 400, 'Twilio form field name is invalid.');
      }
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        if (value.length > MAX_ARRAY_ITEMS) {
          throw new LocalVaultError('invalid_operation', 400, `Twilio form array fields may contain at most ${ MAX_ARRAY_ITEMS } items.`);
        }
        for (const entry of value) {
          params.append(key, this.stringifyPrimitive(entry));
        }
        continue;
      }
      params.append(key, this.stringifyPrimitive(value));
    }

    if (Buffer.byteLength(params.toString(), 'utf8') > MAX_BODY_BYTES) {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio form body exceeds the 256 KiB limit.');
    }

    return params;
  }

  private encodeJsonBody(body: unknown): Record<string, unknown> {
    if (!this.isPlainObject(body)) {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio JSON request body must be a JSON object.');
    }
    for (const key of Object.keys(body)) {
      if (METHOD_OVERRIDE_PATTERN.test(key)) {
        throw new LocalVaultError('invalid_operation', 400, 'HTTP method override is not supported.');
      }
    }
    let serialized: string;
    try {
      serialized = JSON.stringify(body);
    } catch {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio JSON request body is not serializable.');
    }
    if (typeof serialized !== 'string') {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio JSON request body is not serializable.');
    }
    if (Buffer.byteLength(serialized, 'utf8') > MAX_BODY_BYTES) {
      throw new LocalVaultError('invalid_operation', 400, 'Twilio JSON body exceeds the 256 KiB limit.');
    }
    return JSON.parse(serialized) as Record<string, unknown>;
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value) as unknown;
    return proto === Object.prototype || proto === null;
  }

  private stringifyPrimitive(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    throw new LocalVaultError(
      'invalid_operation',
      400,
      'Twilio form field values must be strings, finite numbers, booleans, or arrays of those primitives.',
    );
  }
}
