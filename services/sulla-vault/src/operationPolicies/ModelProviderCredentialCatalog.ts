// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  HttpsUrlPropertyAccountEndpoint, RegionalHostAccountEndpoint, type ModelProviderAccountEndpoint,
} from './ModelProviderAccountEndpoints.js';
import { TrustedIntegrationOrigins } from './TrustedIntegrationOrigins.js';

/** One fixed credential injection, compared field by field and in order. */
export interface ModelProviderInjection {
  readonly field: string;
  readonly target: 'header';
  readonly name: string;
  readonly scheme: string;
}

/**
 * One way an integration authenticates a model call. `hosts`, when present,
 * narrows the integration's trusted hosts to the ones this mode is sent to.
 */
export interface ModelProviderAuthProfile {
  readonly mode: string;
  readonly injections: readonly ModelProviderInjection[];
  readonly hosts?: readonly string[];
}

/**
 * A model-provider integration. `trusted` binds calls to the product-trusted
 * hosts for the integration; `account` binds them to the single origin derived
 * from the account's own stored endpoint properties (read after decrypt).
 */
export interface ModelProviderDefinition {
  readonly binding: 'trusted' | 'account';
  readonly profiles: readonly ModelProviderAuthProfile[];
  readonly accountEndpoint?: ModelProviderAccountEndpoint;
}

const BEARER_API_KEY: ModelProviderAuthProfile = Object.freeze({
  mode: 'api-key',
  injections: Object.freeze([Object.freeze({ field: 'api_key', target: 'header', name: 'authorization', scheme: 'Bearer' } as const)]),
});
const ANTHROPIC_API_KEY: ModelProviderAuthProfile = Object.freeze({
  mode: 'api-key',
  injections: Object.freeze([Object.freeze({ field: 'api_key', target: 'header', name: 'x-api-key', scheme: 'raw' } as const)]),
});
const GOOGLE_API_KEY: ModelProviderAuthProfile = Object.freeze({
  mode: 'api-key',
  injections: Object.freeze([Object.freeze({ field: 'api_key', target: 'header', name: 'x-goog-api-key', scheme: 'raw' } as const)]),
});

const TRUSTED_BEARER_API_KEY: ModelProviderDefinition = Object.freeze({ binding: 'trusted', profiles: Object.freeze([BEARER_API_KEY]) });

/**
 * Model-provider integrations whose inference/CLI calls go through the Vault
 * broker, with the exact injection tuples the Desktop callers send:
 * providerBroker.ts default, AnthropicService, GoogleService, GrokService,
 * OpenAICompatibleProviderService (azure api-key), and providerCliBridge.ts
 * PROVIDERS (claude-code, codex, openai, anthropic).
 *
 * Deliberately absent: enterprise_gateway (enterprise.http operation, not
 * inference), local ollama / lm-studio / local-server (never use the Vault),
 * and antigravity / cursor / opencode (their CLIs hold their own sessions).
 */
export const MODEL_PROVIDER_DEFINITIONS: Readonly<Record<string, ModelProviderDefinition>> = Object.freeze({
  anthropic: Object.freeze({ binding: 'trusted', profiles: Object.freeze([ANTHROPIC_API_KEY]) }),
  'claude-code': Object.freeze({
    binding: 'trusted',
    profiles: Object.freeze([
      ANTHROPIC_API_KEY,
      Object.freeze({
        mode: 'oauth',
        injections: Object.freeze([Object.freeze({ field: 'oauth_token', target: 'header', name: 'authorization', scheme: 'Bearer' } as const)]),
      }),
    ]),
  }),
  codex: Object.freeze({
    binding: 'trusted',
    profiles: Object.freeze([Object.freeze({
      mode: 'chatgpt',
      injections: Object.freeze([
        Object.freeze({ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' } as const),
        Object.freeze({ field: 'chatgpt_account_id', target: 'header', name: 'chatgpt-account-id', scheme: 'raw' } as const),
      ]),
    })]),
  }),
  openai: TRUSTED_BEARER_API_KEY,
  grok: Object.freeze({
    binding: 'trusted',
    profiles: Object.freeze([
      Object.freeze({ ...BEARER_API_KEY, hosts: Object.freeze(['api.x.ai']) }),
      Object.freeze({
        mode: 'oauth',
        injections: Object.freeze([Object.freeze({ field: 'access_token', target: 'header', name: 'authorization', scheme: 'Bearer' } as const)]),
        hosts: Object.freeze(['cli-chat-proxy.grok.com']),
      }),
    ]),
  }),
  google: Object.freeze({ binding: 'trusted', profiles: Object.freeze([GOOGLE_API_KEY]) }),
  'vertex-ai': Object.freeze({
    binding: 'account',
    profiles: Object.freeze([GOOGLE_API_KEY]),
    accountEndpoint: new RegionalHostAccountEndpoint('', '-aiplatform.googleapis.com', /^[a-z]+-[a-z]+\d$/, null),
  }),
  'azure-openai': Object.freeze({
    binding: 'account',
    profiles: Object.freeze([Object.freeze({
      mode: 'api-key',
      injections: Object.freeze([Object.freeze({ field: 'api_key', target: 'header', name: 'api-key', scheme: 'raw' } as const)]),
    })]),
    accountEndpoint: new HttpsUrlPropertyAccountEndpoint('resource_url', ['.openai.azure.com', '.services.ai.azure.com', '.cognitiveservices.azure.com']),
  }),
  'aws-bedrock': Object.freeze({
    binding: 'account',
    profiles: Object.freeze([BEARER_API_KEY]),
    accountEndpoint: new RegionalHostAccountEndpoint('bedrock-runtime.', '.amazonaws.com', /^[a-z]{2}(?:-[a-z]+)+-\d$/, 'us-east-1'),
  }),
  custom: Object.freeze({
    binding: 'account',
    profiles: Object.freeze([BEARER_API_KEY]),
    accountEndpoint: new HttpsUrlPropertyAccountEndpoint('base_url'),
  }),
  alibaba: TRUSTED_BEARER_API_KEY,
  arcee: TRUSTED_BEARER_API_KEY,
  cerebras: TRUSTED_BEARER_API_KEY,
  cohere: TRUSTED_BEARER_API_KEY,
  deepinfra: TRUSTED_BEARER_API_KEY,
  deepseek: TRUSTED_BEARER_API_KEY,
  fireworks: TRUSTED_BEARER_API_KEY,
  'github-models': TRUSTED_BEARER_API_KEY,
  groq: TRUSTED_BEARER_API_KEY,
  huggingface: TRUSTED_BEARER_API_KEY,
  kimi: TRUSTED_BEARER_API_KEY,
  minimax: TRUSTED_BEARER_API_KEY,
  mistral: TRUSTED_BEARER_API_KEY,
  nvidia: TRUSTED_BEARER_API_KEY,
  'ollama-cloud': TRUSTED_BEARER_API_KEY,
  openrouter: TRUSTED_BEARER_API_KEY,
  perplexity: TRUSTED_BEARER_API_KEY,
  sambanova: TRUSTED_BEARER_API_KEY,
  together: TRUSTED_BEARER_API_KEY,
  zai: TRUSTED_BEARER_API_KEY,
});

/** The resolved route a model call matched: integration, auth mode and destination binding. */
export interface ModelProviderRoute {
  readonly integrationId: string;
  readonly authMode: string;
  readonly binding: 'trusted' | 'account';
  readonly injections: readonly ModelProviderInjection[];
}

/**
 * Answers which model-provider integration, auth mode and destination a broker
 * call is bound to. Fixed-host providers are bound to TrustedIntegrationOrigins
 * (never to item sites, which may be empty); account-configured providers are
 * bound to the origin derived from the account's stored endpoint.
 */
export class ModelProviderCredentialCatalog {
  constructor(
    private readonly trustedOrigins: TrustedIntegrationOrigins = new TrustedIntegrationOrigins(),
    private readonly definitions: Readonly<Record<string, ModelProviderDefinition>> = MODEL_PROVIDER_DEFINITIONS,
  ) {}

  isModelProvider(integrationId: string): boolean {
    return Object.prototype.hasOwnProperty.call(this.definitions, integrationId);
  }

  /**
   * Match the request's injections exactly (same length, order and tuples) to
   * one auth profile, and the target host to that profile's trusted hosts.
   * Account-bound integrations only match the profile here; their origin is
   * checked by accountOriginMatches() after the account is decrypted.
   */
  routeFor(integrationId: string, injections: readonly unknown[], hostname: string): ModelProviderRoute | null {
    if (!this.isModelProvider(integrationId)) return null;
    const definition = this.definitions[integrationId];
    const profile = definition.profiles.find(candidate => this.injectionsEqual(candidate.injections, injections));
    if (!profile) return null;
    if (definition.binding === 'trusted') {
      const host = hostname.toLowerCase();
      const allowed = profile.hosts ?? this.trustedOrigins.originsFor(integrationId);
      if (!allowed.some(candidate => candidate.toLowerCase() === host)) return null;
    } else if (!definition.accountEndpoint) {
      return null;
    }
    return {
      integrationId,
      authMode: profile.mode,
      binding: definition.binding,
      injections: profile.injections,
    };
  }

  /** The bound origin for an account-configured integration, or null when the account has none. */
  accountOriginFor(integrationId: string, properties: Readonly<Record<string, unknown>> | undefined): string | null {
    if (!this.isModelProvider(integrationId)) return null;
    const definition = this.definitions[integrationId];
    if (definition.binding !== 'account' || !definition.accountEndpoint) return null;
    return definition.accountEndpoint.originFor(properties);
  }

  private injectionsEqual(expected: readonly ModelProviderInjection[], actual: readonly unknown[]): boolean {
    if (actual.length !== expected.length) return false;
    return expected.every((want, index) => {
      const got = actual[index];
      if (!got || typeof got !== 'object' || Array.isArray(got)) return false;
      const keys = Reflect.ownKeys(got);
      if (keys.length !== 4 || !['field', 'target', 'name', 'scheme'].every(key => keys.includes(key))) return false;
      const record = got as Record<string, unknown>;
      return record.field === want.field && record.target === want.target &&
        record.name === want.name && record.scheme === want.scheme;
    });
  }
}
