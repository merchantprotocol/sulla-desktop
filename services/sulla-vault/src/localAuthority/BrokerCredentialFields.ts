// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { VaultItemPlaintext } from '@sulla/vault-crypto';

import type { BrokerExecuteRequest } from '../contracts.js';
import {
  BROKER_IDENTIFIER_PATTERN, CHATGPT_ACCOUNT_ID_PATTERN, CHATGPT_AUTH_CLAIM, CREDENTIAL_PROPERTY_PATTERN, MAX_CREDENTIAL_BYTES,
  MAX_REDACTION_SECRETS, MAX_REDACTION_VARIANT_BYTES,
} from './LocalAuthorityLimits.js';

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
      output[name] = BrokerCredentialFields.redactText(value, clerkMetadata && name.endsWith('_publishable_key') ? secrets.filter(secret => secret !== value || secret.startsWith('sk_')) : secrets);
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

  static credentialVariants(secrets: readonly string[]): string[] {
    const variants = new Set<string>();
    const uniqueSecrets = [...new Set(secrets.filter(Boolean))];
    if (uniqueSecrets.length > MAX_REDACTION_SECRETS || uniqueSecrets.some(secret => Buffer.byteLength(secret) > MAX_CREDENTIAL_BYTES)) {
      throw new Error('Credential redaction exceeded its input bound');
    }
    let variantBytes = 0;
    const add = (value: string) => {
      if (!value) return;
      if (!variants.has(value)) variantBytes += Buffer.byteLength(value, 'utf8');
      if (variantBytes > MAX_REDACTION_VARIANT_BYTES) throw new Error('Credential redaction exceeded its memory bound');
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

  static redactText(value: string, secrets: string[]): string {
    return BrokerCredentialFields.redactWithVariants(value, BrokerCredentialFields.credentialVariants(secrets));
  }

  static redactStructuredJson(value: unknown, secrets: readonly string[]): unknown {
    const variants = BrokerCredentialFields.credentialVariants(secrets);
    return BrokerCredentialFields.redactStructuredValue(value, variants);
  }

  private static redactStructuredValue(value: unknown, variants: readonly string[]): unknown {
    if (typeof value === 'string') return BrokerCredentialFields.redactWithVariants(value, variants);
    if (Array.isArray(value)) return value.map(entry => BrokerCredentialFields.redactStructuredValue(entry, variants));
    if (value === null || typeof value !== 'object') return value;

    const entries = new Map<string, unknown>();
    for (const [key, entry] of Object.entries(value)) {
      const redactedKey = BrokerCredentialFields.redactWithVariants(key, variants);
      const redactedValue = BrokerCredentialFields.redactStructuredValue(entry, variants);
      // Preserve values when redacted keys collide without appending text that could recreate a secret.
      if (entries.has(redactedKey)) entries.set(redactedKey, [entries.get(redactedKey), redactedValue]);
      else entries.set(redactedKey, redactedValue);
    }
    return Object.fromEntries(entries);
  }

  private static redactWithVariants(value: string, variants: readonly string[]): string {
    let next = value;
    for (const secret of variants) {
      next = next.split(secret).join('[REDACTED]');
    }
    return next;
  }

}
