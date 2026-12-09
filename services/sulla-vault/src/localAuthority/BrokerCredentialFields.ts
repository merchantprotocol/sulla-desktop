// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest } from '../contracts.js';
import {
  BROKER_IDENTIFIER_PATTERN, CHATGPT_ACCOUNT_ID_PATTERN, CHATGPT_AUTH_CLAIM, CREDENTIAL_PROPERTY_PATTERN, MAX_CREDENTIAL_BYTES,
  MAX_CREDENTIAL_JSON_DEPTH, MAX_CREDENTIAL_JSON_NODES, MAX_CREDENTIAL_RESPONSE_GUARD_BYTES,
  MAX_CREDENTIAL_RESPONSE_SECRETS, MAX_RESPONSE_BYTES,
} from './LocalAuthorityLimits.js';
import { LocalVaultError } from './LocalVaultError.js';

/**
 * Reads credential values out of a decrypted vault item, derives routing metadata from
 * tokens, redacts secrets from text and filters integration metadata down to safe fields.
 * Moved verbatim from localAuthority.ts (E9). Static methods never use `this`.
 */
export class BrokerCredentialFields {
  static readonly SAFE_INTEGRATION_METADATA_FIELDS: ReadonlySet<string> = new Set([
    'account_label', 'connection_status', 'connected_at', 'last_sync_at', 'base_url', 'server_url',
    'gateway_url', 'resource_url', 'project_id', 'provider', 'provider_id', 'model', 'workspace_id', 'region', 'plan', 'llm_access', 'client_id', 'oauth_client_id',
    'expires_at', 'token_type', 'scope', 'website_url', 'agents',
  ]);

  static extractBoundedChatgptAccountId(...tokens: unknown[]): string | undefined {
    for (const token of tokens) {
      if (typeof token !== 'string' || token.length > MAX_CREDENTIAL_BYTES) continue;
      const parts = token.split('.');
      if (parts.length !== 3 || !parts[1]) continue;
      try {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) continue;
        const auth = (payload as Record<string, unknown>)[CHATGPT_AUTH_CLAIM];
        if (!auth || typeof auth !== 'object' || Array.isArray(auth)) continue;
        const accountId = (auth as Record<string, unknown>).chatgpt_account_id;
        if (typeof accountId === 'string' && accountId.trim() === accountId && CHATGPT_ACCOUNT_ID_PATTERN.test(accountId)) {
          return accountId;
        }
      } catch { /* malformed tokens do not produce routing metadata */ }
    }
    return undefined;
  }

  /** Full-access items skip value redaction and URL canonicalization after the field allowlist. */
  static safeIntegrationMetadata(
    source: Record<string, unknown>,
    integrationId = '',
    allowUnredacted = false,
  ): Record<string, string> {
    const secrets = Object.entries(source)
      .filter(([name, value]) => CREDENTIAL_PROPERTY_PATTERN.test(name) && typeof value === 'string' && value.length > 0)
      .map(([, value]) => value as string);
    const output: Record<string, string> = {};
    for (const [name, value] of Object.entries(source)) {
      const clerkMetadata = integrationId === 'clerk' && /^(staging|production)_(publishable_key|instance_id|warning)$/.test(name);
      if ((!clerkMetadata && !BrokerCredentialFields.SAFE_INTEGRATION_METADATA_FIELDS.has(name)) ||
          ((name === 'website_url' || name === 'agents') && integrationId !== 'website')) continue;
      if (allowUnredacted) {
        if (typeof value === 'string') output[name] = value;
        continue;
      }
      if (name === 'agents') {
        if (typeof value !== 'string') {
          // Preserve malformed-present as a value the Desktop policy parser rejects.
          output[name] = 'null';
          continue;
        }
        if (value.trim() === '') {
          output[name] = '';
          continue;
        }
        try {
          const parsed: unknown = JSON.parse(value);
          const validList = Array.isArray(parsed) && parsed.every(agentId =>
            typeof agentId === 'string' && BROKER_IDENTIFIER_PATTERN.test(agentId) && !secrets.includes(agentId),
          );
          output[name] = validList ? JSON.stringify(parsed) : 'null';
        } catch {
          output[name] = 'null';
        }
        continue;
      }
      if (typeof value !== 'string') continue;
      if (name === 'website_url') {
        try {
          const parsed = new URL(value);
          if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
          output[name] = parsed.origin;
        } catch { continue; }
        continue;
      }
      if (clerkMetadata && name.endsWith('_publishable_key') && !/^pk_(?:test|live)_[A-Za-z0-9+/_=-]+$/.test(value)) continue;
      if (name === 'base_url' || name === 'server_url' || name === 'gateway_url' || name === 'resource_url') {
        try {
          const parsed = new URL(value);
          if (parsed.username || parsed.password || parsed.search || parsed.hash || (parsed.protocol !== 'https:' && !(name === 'base_url' && ['ollama', 'lm-studio', 'local-server'].includes(integrationId) && parsed.protocol === 'http:'))) continue;
          if (name === 'gateway_url') {
            output[name] = parsed.origin;
            continue;
          }
        } catch { continue; }
      }
      output[name] = BrokerCredentialFields.redact(value, clerkMetadata && name.endsWith('_publishable_key') ? secrets.filter(secret => secret !== value || secret.startsWith('sk_')) : secrets);
    }
    return output;
  }

  static credentialField(item: VaultItemPlaintext, field: string): string | undefined {
    return item.integration?.properties?.[field] ??
      (field === 'username' ? item.username : undefined) ??
      (['password', 'api_key', 'bearer_token', 'api_token', 'access_token', 'auth_token', 'token'].includes(field)
        ? item.password
        : undefined) ??
      item.fields?.find(candidate => candidate.name === field)?.value ??
      // Custom fields are usable by label at the same autofill level as the password; lowest priority.
      item.customFields?.find(candidate => candidate.label === field && typeof candidate.value === 'string')?.value;
  }

  static proxySource(item: VaultItemPlaintext, source: string): string | undefined {
    if (source === 'password') return item.password;
    if (source === 'username') return item.username;
    if (!source.startsWith('custom:')) return undefined;
    const name = source.slice(7);
    return item.fields?.find(candidate => candidate.name === name)?.value ??
      item.customFields?.find(candidate => candidate.label === name)?.value;
  }

  static proxyHostMatches(host: string, allowed: string): boolean {
    const normalized = allowed.toLowerCase().replace(/^\*\./, '');
    return host === normalized || (allowed.startsWith('*.') && host.endsWith(`.${ normalized }`));
  }

  static deriveChatgptAccountRoutingForRequest(
    input: Pick<BrokerExecuteRequest, 'operation' | 'ref'>,
    plaintext: VaultItemPlaintext,
  ): void {
    if (!['provider.cli', 'provider.models'].includes(input.operation) || input.ref.integrationId !== 'codex') return;
    const properties = plaintext.integration?.properties;
    if (!properties || properties.chatgpt_account_id) return;
    const accountId = BrokerCredentialFields.extractBoundedChatgptAccountId(properties.id_token, properties.access_token);
    if (accountId) properties.chatgpt_account_id = accountId;
  }

  static responseCredentialVariants(secrets: readonly string[]): string[] {
    const variants = new Set<string>();
    const uniqueSecrets = [...new Set(secrets.filter(Boolean))];
    if (uniqueSecrets.length > MAX_CREDENTIAL_RESPONSE_SECRETS || uniqueSecrets.some(secret => Buffer.byteLength(secret) > MAX_CREDENTIAL_BYTES)) {
      throw new Error('Credential response inspection exceeded its input bound');
    }
    let guardBytes = 0;
    const add = (value: string) => {
      if (!value) return;
      if (!variants.has(value)) guardBytes += Buffer.byteLength(value, 'utf8');
      if (guardBytes > MAX_CREDENTIAL_RESPONSE_GUARD_BYTES) throw new Error('Credential response inspection exceeded its memory bound');
      variants.add(value);
    };
    for (const secret of uniqueSecrets) {
      add(secret);
      add(`Bearer ${ secret }`);
      add(`Bot ${ secret }`);
      add(`Token ${ secret }`);
      add(encodeURIComponent(secret));
      add(JSON.stringify(secret).slice(1, -1));
      add(new URLSearchParams({ value: secret }).toString().slice('value='.length));
      const encoded = Buffer.from(secret);
      add(encoded.toString('base64'));
      add(encoded.toString('base64url'));
    }
    return [...variants].filter(Boolean).sort((a, b) => b.length - a.length);

  }

  /** Clerk keys may be embedded in otherwise ordinary labels or returned text. */
  static redactClerkKeys(value: string, secrets: string[]): string {
    const masked = value.replace(/(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9+/_=-]+/gi, '[REDACTED]');
    return BrokerCredentialFields.redact(masked, secrets);
  }

  static redact(value: string, secrets: string[]): string {
    return BrokerCredentialFields.redactWithVariants(value, BrokerCredentialFields.responseCredentialVariants(secrets));
  }

  /** Scrub decoded JSON keys and values, then reserialize within bounded size/depth/node limits. */
  static scrubJsonResponse(value: string, secrets: readonly string[], maxBytes = MAX_RESPONSE_BYTES, rejectEcho = false): string {
    if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new Error('Credential-bearing JSON response exceeds the inspection limit');
    const variants = BrokerCredentialFields.responseCredentialVariants(secrets);
    if (rejectEcho && variants.some(variant => value.includes(variant))) {
      throw BrokerCredentialFields.credentialEcho();
    }
    const inspect = (text: string) => BrokerCredentialFields.scrubStructuredText(text, variants, rejectEcho);
    let remainingNodes = MAX_CREDENTIAL_JSON_NODES;
    const visit = (entry: unknown, depth: number): unknown => {
      if (depth > MAX_CREDENTIAL_JSON_DEPTH || --remainingNodes < 0) {
        throw new Error('Credential-bearing JSON response exceeds the inspection complexity limit');
      }
      if (typeof entry === 'string') return inspect(entry);
      if (typeof entry === 'number' || typeof entry === 'boolean') {
        const scalar = String(entry);
        const scrubbed = inspect(scalar);
        return scrubbed === scalar ? entry : scrubbed;
      }
      if (Array.isArray(entry)) return entry.map(child => visit(child, depth + 1));
      if (entry && typeof entry === 'object') {
        const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
        for (const [name, child] of Object.entries(entry)) {
          const safeName = inspect(name);
          output[safeName] = visit(child, depth + 1);
        }
        return output;
      }
      return entry;
    };
    const scrubbed = JSON.stringify(visit(JSON.parse(value) as unknown, 0));
    if (typeof scrubbed !== 'string' || Buffer.byteLength(scrubbed, 'utf8') > maxBytes) {
      throw new Error('Credential-bearing JSON response exceeds the output limit');
    }
    if (rejectEcho && variants.some(variant => scrubbed.includes(variant))) {
      throw BrokerCredentialFields.credentialEcho();
    }
    return scrubbed;
  }

  static looksLikeJsonResponse(value: string): boolean {
    return /^\s*(?:[\[{\"]|true\b|false\b|null\b|-?\d)/.test(value);
  }

  static hasUnsupportedTextEncoding(value: string): boolean {
    return /\\u(?:[0-9a-f]{4}|\{[0-9a-f]{1,6}\})|\\x[0-9a-f]{2}|%[0-9a-f]{2}|&#(?:x[0-9a-f]{1,6}|[0-9]{1,7});|&[a-z][a-z0-9]+;/i.test(value);
  }

  private static redactWithVariants(value: string, variants: readonly string[]): string {
    let next = value;
    for (const secret of variants) {
      next = next.split(secret).join('[REDACTED]');
    }
    return next;
  }

  private static credentialEcho(): LocalVaultError {
    return new LocalVaultError('invalid_upstream_response', 502, 'Upstream response echoed a credential', 'upstream_echoed_credential');
  }

  private static scrubStructuredText(value: string, variants: readonly string[], rejectEcho: boolean): string {
    if (rejectEcho && variants.some(variant => value.includes(variant))) throw BrokerCredentialFields.credentialEcho();
    const direct = rejectEcho ? value : BrokerCredentialFields.redactWithVariants(value, variants);
    let uriDecoded = direct;
    try { uriDecoded = decodeURIComponent(direct); } catch { /* malformed escapes remain unchanged */ }
    if (uriDecoded !== direct && (rejectEcho
      ? variants.some(variant => uriDecoded.includes(variant))
      : BrokerCredentialFields.redactWithVariants(uriDecoded, variants) !== uriDecoded)) {
      if (rejectEcho) throw BrokerCredentialFields.credentialEcho();
      return '[REDACTED]';
    }
    const entitiesDecoded = direct.replace(/&#(x[0-9a-f]{1,6}|[0-9]{1,7});/gi, (_match, code: string) => {
      const numeric = code[0].toLowerCase() === 'x' ? Number.parseInt(code.slice(1), 16) : Number.parseInt(code, 10);
      return Number.isFinite(numeric) && numeric <= 0x10ffff ? String.fromCodePoint(numeric) : _match;
    });
    if (entitiesDecoded !== direct && (rejectEcho
      ? variants.some(variant => entitiesDecoded.includes(variant))
      : BrokerCredentialFields.redactWithVariants(entitiesDecoded, variants) !== entitiesDecoded)) {
      if (rejectEcho) throw BrokerCredentialFields.credentialEcho();
      return '[REDACTED]';
    }
    // JSON.parse already decoded one JSON-string escape layer. Percent/entity or
    // literal backslash escapes remaining after one supported decode are outside
    // the bounded representation contract. Check after literal scrubbing too:
    // a value can contain both a direct credential and a nested encoded copy.
    if ([direct, uriDecoded, entitiesDecoded].some(text => BrokerCredentialFields.hasUnsupportedTextEncoding(text))) {
      throw new Error('Credential response uses an unsupported escaped representation');
    }
    return direct;

  }

  /** Defense in depth for Clerk responses: redact credential-like fields without hiding ordinary metadata. */
  static redactSensitiveResponse(value: unknown, secrets: string[]): unknown {
    if (typeof value === 'string') {
      return BrokerCredentialFields.redactClerkKeys(value, secrets)
        .replace(/Bearer\s+[^\s"',;]+/gi, 'Bearer [REDACTED]')
        .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[REDACTED]');
    }
    if (Array.isArray(value)) return value.map(child => BrokerCredentialFields.redactSensitiveResponse(child, secrets));
    if (!value || typeof value !== 'object') return value;

    const entries: [string, unknown][] = [];
    const outputKeys = new Set<string>();
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const safeKey = BrokerCredentialFields.redactSensitiveResponse(key, secrets) as string;
      const outputKey = outputKeys.has(safeKey) ? `${ safeKey }#${ outputKeys.size }` : safeKey;
      outputKeys.add(outputKey);
      entries.push([outputKey, BrokerCredentialFields.isCredentialResponseField(key)
        ? '[REDACTED]'
        : BrokerCredentialFields.redactSensitiveResponse(child, secrets)]);
    }
    return Object.fromEntries(entries);
  }

  private static isCredentialResponseField(name: string): boolean {
    const normalized = name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/-/g, '_')
      .toLowerCase();
    return [
      'secret', 'secret_key', 'client_secret', 'machine_secret_key', 'token', 'access_token', 'refresh_token',
      'id_token', 'session_token', 'oauth_access_token', 'oauth_refresh_token', 'm2m_token', 'machine_token',
      'api_key', 'private_key', 'jwt', 'password', 'bearer_token',
    ].includes(normalized);
  }
}
