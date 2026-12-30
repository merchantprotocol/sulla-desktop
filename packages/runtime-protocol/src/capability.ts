// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type CapabilityAudience = 'sulla-tools' | 'sulla-cloud-plugin';

export interface CapabilityTokenClaims {
  v:                       1;
  iss:                     string;
  aud:                     CapabilityAudience;
  sub:                     string;
  org_id?:                 string;
  group_ids?:              string[];
  agent_id?:               string;
  pod_id?:                 string;
  thread_id?:              string;
  job_id?:                 string;
  tool_session_generation?: string;
  task_index?:             number;
  workflow_execution_id?:  string;
  device_id?:              string;
  grant_id?:               string;
  plugin_id?:              string;
  token_use?:              'access';
  credential_scope?:       {
    integration_id?: string;
    account_id?:     string;
    item_id?:        string;
    repository?:    string;
  };
  scopes:                  string[];
  iat:                     number;
  exp:                     number;
  jti:                     string;
}

export type CapabilityTokenInput = Omit<CapabilityTokenClaims, 'v' | 'iss' | 'iat' | 'exp' | 'jti' | 'aud'> & {
  aud?:              CapabilityAudience;
  expiresInSeconds?: number;
  jti?:              string;
};

export interface CapabilitySigningKeyProvider {
  getSigningKey(): Uint8Array | Promise<Uint8Array>;
}

export interface Clock {
  nowSeconds(): number;
}

export interface CapabilityTokenIdGenerator {
  generate(): string;
}

export interface CapabilityRevocationStore {
  isRevoked(jti: string): Promise<boolean>;
  revoke(jti: string, expiresAt: number): Promise<void>;
}

export class CapabilityTokenError extends Error {
  readonly code: 'missing' | 'malformed' | 'invalid' | 'expired' | 'not_yet_valid' | 'audience' | 'revoked' | 'scope';

  constructor(
    code: 'missing' | 'malformed' | 'invalid' | 'expired' | 'not_yet_valid' | 'audience' | 'revoked' | 'scope',
    message: string,
  ) {
    super(message);
    this.code = code;
    this.name = 'CapabilityTokenError';
  }
}

export interface CapabilityTokenServiceOptions {
  readonly issuer: string;
  readonly allowedAudiences: readonly CapabilityAudience[];
  readonly expectedAudience?: CapabilityAudience;
  readonly revocations?: CapabilityRevocationStore;
  readonly idGenerator?: CapabilityTokenIdGenerator;
  readonly maxLifetimeSeconds?: number;
  readonly clockToleranceSeconds?: number;
}

export interface CapabilityTokenVerificationOptions {
  readonly expectedAudience?: CapabilityAudience;
  readonly category?: string;
  readonly tool?: string;
  readonly requiredScopes?: readonly string[];
  readonly clockToleranceSeconds?: number;
}

class Base64UrlCodec {
  private readonly alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

  encodeBytes(bytes: Uint8Array): string {
    let encoded = '';
    for (let index = 0; index < bytes.length; index += 3) {
      const first = bytes[index];
      const second = bytes[index + 1];
      const third = bytes[index + 2];
      encoded += this.alphabet[first >> 2];
      encoded += this.alphabet[((first & 0x03) << 4) | (second === undefined ? 0 : second >> 4)];
      if (second !== undefined) encoded += this.alphabet[((second & 0x0f) << 2) | (third === undefined ? 0 : third >> 6)];
      if (third !== undefined) encoded += this.alphabet[third & 0x3f];
    }
    return encoded;
  }

  encodeText(value: string): string {
    return this.encodeBytes(new TextEncoder().encode(value));
  }

  decodeBytes(value: string): Uint8Array<ArrayBuffer> {
    if (!/^[A-Za-z0-9_-]*$/.test(value) || value.length % 4 === 1) throw new Error('Invalid base64url');

    const output = new Uint8Array(Math.floor(value.length * 6 / 8));
    let outputIndex = 0;
    let accumulator = 0;
    let bits = 0;
    for (const character of value) {
      const digit = this.alphabet.indexOf(character);
      if (digit < 0) throw new Error('Invalid base64url');
      accumulator = (accumulator << 6) | digit;
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        output[outputIndex++] = (accumulator >> bits) & 0xff;
      }
    }
    return output;
  }

  decodeText(value: string): string {
    return new TextDecoder('utf-8', { fatal: true }).decode(this.decodeBytes(value));
  }
}

class CryptoCapabilityTokenIdGenerator implements CapabilityTokenIdGenerator {
  generate(): string {
    return globalThis.crypto.randomUUID();
  }
}

class CapabilityScopePolicy {
  allows(scopes: readonly string[], category: string, tool: string): boolean {
    const unprefixed = tool.startsWith(`${ category }_`) ? tool.slice(category.length + 1) : tool;
    const candidates = new Set([tool, unprefixed, `${ category }/${ tool }`, `${ category }/${ unprefixed }`, `${ category }/*`, '*']);
    return scopes.some(scope => candidates.has(scope));
  }
}

/** Portable equivalent of the desktop capability scope matcher. */
export function scopeAllows(scopes: string[], category: string, tool: string): boolean {
  return new CapabilityScopePolicy().allows(scopes, category, tool);
}

export class CapabilityTokenService {
  private readonly codec = new Base64UrlCodec();
  private readonly scopePolicy = new CapabilityScopePolicy();
  private readonly idGenerator: CapabilityTokenIdGenerator;
  private readonly allowedAudiences: ReadonlySet<CapabilityAudience>;
  private readonly expectedAudience?: CapabilityAudience;
  private readonly issuer: string;
  private readonly maxLifetimeSeconds: number;
  private readonly clockToleranceSeconds: number;
  private readonly revocations?: CapabilityRevocationStore;

  private readonly keyProvider: CapabilitySigningKeyProvider;
  private readonly clock: Clock;

  constructor(
    keyProvider: CapabilitySigningKeyProvider,
    clock: Clock,
    options: CapabilityTokenServiceOptions,
  ) {
    if (!options.issuer) throw new Error('Capability token issuer is required');
    if (!options.allowedAudiences.length) throw new Error('At least one capability token audience must be allowed');
    if (options.allowedAudiences.some(audience => !this.isAudience(audience))) {
      throw new Error('Unsupported capability token audience');
    }
    if (options.expectedAudience && !options.allowedAudiences.includes(options.expectedAudience)) {
      throw new Error('Expected capability token audience must be allowed');
    }

    this.issuer = options.issuer;
    this.keyProvider = keyProvider;
    this.clock = clock;
    this.allowedAudiences = new Set(options.allowedAudiences);
    this.expectedAudience = options.expectedAudience;
    this.revocations = options.revocations;
    this.idGenerator = options.idGenerator ?? new CryptoCapabilityTokenIdGenerator();
    this.maxLifetimeSeconds = options.maxLifetimeSeconds ?? 3600;
    this.clockToleranceSeconds = options.clockToleranceSeconds ?? 300;
    this.validateClockTolerance(this.clockToleranceSeconds);
    if (!Number.isFinite(this.maxLifetimeSeconds) || this.maxLifetimeSeconds < 1) {
      throw new RangeError('maxLifetimeSeconds must be a positive finite number');
    }
  }

  async issue(input: CapabilityTokenInput): Promise<string> {
    const audience = input.aud ?? this.expectedAudience;
    if (!audience || !this.allowedAudiences.has(audience)) {
      throw new CapabilityTokenError('audience', 'Capability token audience is not allowed');
    }
    if (!input.sub || !Array.isArray(input.scopes) || !input.scopes.every(scope => typeof scope === 'string')) {
      throw new CapabilityTokenError('malformed', 'Capability token input is missing required claims');
    }

    const now = Math.floor(this.clock.nowSeconds());
    if (!Number.isFinite(now)) throw new RangeError('Clock must return a finite number of seconds');
    const { aud: _audience, expiresInSeconds, ...claimsInput } = input;
    const claims: CapabilityTokenClaims = {
      ...claimsInput,
      v:      1,
      iss:    this.issuer,
      aud:    audience,
      iat:    now - 300,
      exp:    now + Math.max(1, Math.min(expiresInSeconds ?? 900, this.maxLifetimeSeconds)),
      jti:    claimsInput.jti ?? this.idGenerator.generate(),
      scopes: [...new Set(claimsInput.scopes)],
    };

    const header = this.codec.encodeText(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
    const payload = this.codec.encodeText(JSON.stringify(claims));
    const signingInput = `${ header }.${ payload }`;
    const signature = await globalThis.crypto.subtle.sign('HMAC', await this.importSigningKey(), new TextEncoder().encode(signingInput));
    return `${ signingInput }.${ this.codec.encodeBytes(new Uint8Array(signature)) }`;
  }

  async verify(token: string | undefined, options: CapabilityTokenVerificationOptions = {}): Promise<CapabilityTokenClaims> {
    if (!token) throw new CapabilityTokenError('missing', 'Missing capability token');
    const parts = token.split('.');
    if (parts.length !== 3) throw new CapabilityTokenError('malformed', 'Malformed capability token');
    const [header, payload, signature] = parts;

    let signatureBytes: Uint8Array<ArrayBuffer>;
    let claims: CapabilityTokenClaims;
    try {
      signatureBytes = this.codec.decodeBytes(signature);
      const parsedHeader = JSON.parse(this.codec.decodeText(header)) as Record<string, unknown>;
      if (parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') throw new Error('Unsupported capability header');
      const parsedClaims = JSON.parse(this.codec.decodeText(payload)) as unknown;
      if (!parsedClaims || typeof parsedClaims !== 'object' || Array.isArray(parsedClaims)) throw new Error('Invalid capability claims');
      claims = parsedClaims as CapabilityTokenClaims;
    } catch {
      throw new CapabilityTokenError('malformed', 'Malformed capability token');
    }

    const validSignature = await globalThis.crypto.subtle.verify(
      'HMAC',
      await this.importSigningKey(),
      signatureBytes,
      new TextEncoder().encode(`${ header }.${ payload }`),
    );
    if (!validSignature) throw new CapabilityTokenError('invalid', 'Invalid capability signature');

    const expectedAudience = options.expectedAudience ?? this.expectedAudience;
    if (!expectedAudience) throw new CapabilityTokenError('audience', 'An expected capability token audience is required');
    if (!this.allowedAudiences.has(expectedAudience) || claims.v !== 1 || claims.aud !== expectedAudience) {
      throw new CapabilityTokenError('audience', 'Capability audience does not match the expected audience');
    }

    const now = Math.floor(this.clock.nowSeconds());
    if (!Number.isFinite(now)) throw new RangeError('Clock must return a finite number of seconds');
    const tolerance = options.clockToleranceSeconds ?? this.clockToleranceSeconds;
    this.validateClockTolerance(tolerance);
    if (!Number.isFinite(claims.exp)) throw new CapabilityTokenError('malformed', 'Capability token expiry is invalid');
    if (claims.exp + 60 < now) throw new CapabilityTokenError('expired', `Capability token expired ${ Math.ceil(now - claims.exp) }s ago (clock skew exceeds 60s tolerance)`);
    if (Number.isFinite(claims.iat) && claims.iat - tolerance > now) {
      throw new CapabilityTokenError('not_yet_valid', `Capability token issued ${ Math.ceil(claims.iat - now) }s in the future (clock skew exceeds ${ tolerance }s tolerance)`);
    }
    if (
      typeof claims.iss !== 'string' || claims.iss !== this.issuer ||
      typeof claims.sub !== 'string' || !claims.sub ||
      typeof claims.jti !== 'string' || !claims.jti ||
      !Number.isFinite(claims.iat) ||
      !Array.isArray(claims.scopes) || !claims.scopes.every(scope => typeof scope === 'string') ||
      (claims.grant_id !== undefined && typeof claims.grant_id !== 'string') ||
      (claims.plugin_id !== undefined && typeof claims.plugin_id !== 'string') ||
      (claims.token_use !== undefined && claims.token_use !== 'access')
    ) {
      throw new CapabilityTokenError('malformed', 'Capability token is missing required claims');
    }

    if (this.revocations && await this.revocations.isRevoked(claims.jti)) {
      throw new CapabilityTokenError('revoked', 'Capability token has been revoked');
    }
    if (options.category && options.tool && !this.scopePolicy.allows(claims.scopes, options.category, options.tool)) {
      throw new CapabilityTokenError('scope', `Capability does not allow ${ options.category }/${ options.tool }`);
    }
    if (options.requiredScopes?.some(scope => !claims.scopes.includes(scope))) {
      throw new CapabilityTokenError('scope', 'Capability token is missing one or more required scopes');
    }

    return claims;
  }

  private async importSigningKey() {
    const bytes = await this.keyProvider.getSigningKey();
    if (!(bytes instanceof Uint8Array) || bytes.byteLength < 32) {
      throw new Error('Capability signing key must be at least 32 bytes');
    }
    return globalThis.crypto.subtle.importKey('raw', new Uint8Array(bytes), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
  }

  private isAudience(audience: string): audience is CapabilityAudience {
    return audience === 'sulla-tools' || audience === 'sulla-cloud-plugin';
  }

  private validateClockTolerance(tolerance: number): void {
    if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 300) {
      throw new RangeError('clockToleranceSeconds must be between 0 and 300');
    }
  }
}
