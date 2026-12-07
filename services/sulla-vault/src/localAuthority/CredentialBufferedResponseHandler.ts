// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import { TextDecoder } from 'node:util';

import type { BrokerExecuteResponse } from '../contracts.js';
import { LocalVaultError } from './LocalVaultError.js';
import { BrokerCredentialFields } from './BrokerCredentialFields.js';

const MAX_GITHUB_JSON_RESPONSE_BYTES = 5 * 1024 * 1024;

export type BufferedResponseType = 'json' | 'text' | 'base64';

export interface CredentialSafeBufferedBody {
  headers: Record<string, string>;
  body: BrokerExecuteResponse['body'];
}

/** Validates and sanitizes bounded response bodies before the broker can return them. */
export class CredentialBufferedResponseHandler {
  private guardFailure(message: string, reason?: string): LocalVaultError {
    return new LocalVaultError('invalid_upstream_response', 502, message, reason, undefined, undefined, undefined, true);
  }

  /** Only verified GitHub REST/GraphQL JSON gets the larger buffered allowance. */
  githubJsonLimit(operation: string, responseType: BufferedResponseType, response: IncomingMessage): number | undefined {
    if ((operation === 'github.api' || operation === 'github.graphql') &&
        responseType === 'json' && this.declaresJson(String(response.headers['content-type'] ?? ''))) {
      return MAX_GITHUB_JSON_RESPONSE_BYTES;
    }
    return undefined;
  }

  private declaresJson(contentType: string): boolean {
    return /^application\/(?:[a-z0-9!#$&^_.+-]+\+)?json$/.test(contentType.split(';', 1)[0].trim().toLowerCase());
  }

  process(
    bytes: Buffer,
    response: IncomingMessage,
    responseType: BufferedResponseType,
    secrets: readonly string[],
    redactResponseBody: boolean,
    maxResponseBytes: number,
    rejectJsonEcho = false,
  ): CredentialSafeBufferedBody {
    if (responseType === 'base64') {
      if (redactResponseBody && secrets.length > 0) {
        throw this.guardFailure('Credential-bearing binary response cannot be inspected safely', 'response_uninspectable');
      }
      if (secrets.some(secret => secret && bytes.includes(Buffer.from(secret)))) {
        throw this.guardFailure('Upstream response echoed a credential', 'upstream_echoed_credential');
      }
      const headers: Record<string, string> = {};
      for (const name of ['content-type', 'content-length', 'x-content-sha256']) {
        const value = response.headers[name];
        if (typeof value === 'string') headers[name] = value;
      }
      return { headers, body: bytes.toString('base64') };
    }

    const contentType = String(response.headers['content-type'] ?? '');
    const mediaType = contentType.split(';', 1)[0].trim().toLowerCase();
    const declaredJson = this.declaresJson(contentType);
    const charset = /(?:^|;)\s*charset\s*=\s*["']?([^;"']+)/i.exec(contentType)?.[1]?.trim().toLowerCase();
    if (redactResponseBody && secrets.length > 0 && charset && !['utf-8', 'utf8'].includes(charset)) {
      throw this.guardFailure('Credential-bearing response charset cannot be inspected safely', 'upstream_charset_unsupported');
    }
    let upstream: string;
    try { upstream = redactResponseBody && secrets.length > 0 ? new TextDecoder('utf-8', { fatal: true }).decode(bytes) : bytes.toString('utf8'); }
    catch { throw this.guardFailure('Credential-bearing response is not valid UTF-8', 'response_uninspectable'); }

    const responseSucceeded = (response.statusCode ?? 502) >= 200 && (response.statusCode ?? 502) < 300;
    // An empty body (204, or an empty 200/401) carries nothing to echo; inspecting it as JSON only fails.
    const inspectBody = redactResponseBody && secrets.length > 0 && upstream.length > 0;
    const looksLikeJson = BrokerCredentialFields.looksLikeJsonResponse(upstream);
    const shouldInspectJson = inspectBody &&
      (declaredJson || looksLikeJson || responseType === 'json' && responseSucceeded);
    let raw: string;
    let scrubbedJson = false;
    try {
      raw = shouldInspectJson
        ? BrokerCredentialFields.scrubJsonResponse(upstream, secrets, maxResponseBytes, rejectJsonEcho)
        : redactResponseBody ? BrokerCredentialFields.redact(upstream, [...secrets]) : upstream;
      scrubbedJson = shouldInspectJson;
    } catch (error) {
      if (error instanceof LocalVaultError && error.reason === 'upstream_echoed_credential') throw LocalVaultError.asGuardRejection(error);
      throw this.guardFailure('Credential-bearing JSON response could not be inspected safely', 'response_uninspectable');
    }
    if (inspectBody && !scrubbedJson && !['text/plain', ''].includes(mediaType)) {
      throw this.guardFailure('Credential-bearing response representation is unsupported', 'upstream_media_type_unsupported');
    }
    if (inspectBody && !scrubbedJson && BrokerCredentialFields.hasUnsupportedTextEncoding(upstream)) {
      throw this.guardFailure('Credential-bearing text uses an unsupported escape representation', 'response_uninspectable');
    }

    const blockedResponseHeaders = /^(set-cookie|cookie|authorization|proxy-authenticate|www-authenticate|x-api-key|x-sulla-vault-error|x-sulla-vault-error-reason|x-sulla-call-id|x-sulla-bridge-call-id|x-sulla-git-request-id|x-should-retry)$/i;
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(response.headers)) {
      if (rejectJsonEcho && (name === 'transfer-encoding' || name === 'trailer')) continue;
      if (blockedResponseHeaders.test(name) || typeof value !== 'string' || BrokerCredentialFields.redact(name, [...secrets]) !== name) continue;
      if (redactResponseBody && secrets.length > 0 && BrokerCredentialFields.hasUnsupportedTextEncoding(value)) continue;
      headers[name] = BrokerCredentialFields.redact(value, [...secrets]);
    }
    if (redactResponseBody && secrets.length > 0 && typeof response.headers['content-length'] === 'string') {
      headers['content-length'] = String(Buffer.byteLength(raw, 'utf8'));
    }

    let body: unknown = raw;
    if (responseType === 'json' && raw) {
      try { body = JSON.parse(raw); } catch {
        if (responseSucceeded || declaredJson) {
          if (inspectBody) throw this.guardFailure('Expected a JSON response', 'upstream_not_json');
          throw new LocalVaultError('invalid_upstream_response', 502, 'Expected a JSON response', 'upstream_not_json');
        }
      }
    }
    return { headers, body };
  }
}
