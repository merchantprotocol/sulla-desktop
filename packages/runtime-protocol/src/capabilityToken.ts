// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

export interface CapabilityTokenClaims {
  v:                      1;
  iss:                    string;
  aud:                    'sulla-tools';
  sub:                    string;
  org_id?:                string;
  group_ids?:             string[];
  agent_id?:              string;
  pod_id?:                string;
  thread_id?:             string;
  job_id?:                string;
  tool_session_generation?: string;
  task_index?:            number;
  /**
   * Set only on agent-container launcher and process-lease tokens. Such a token
   * is valid only while its container lifecycle (`jti`) is live, so every
   * verifier must supply a `lifecycles` liveness check or it rejects the token.
   */
  lifecycle?:             'agent-container';
  /**
   * Per-run nonce of a lifecycle-bound token. A retained container keeps its
   * `jti` across runs; this claim binds the token to the run that signed it,
   * so a token from an earlier run stays dead when the container is reused.
   */
  lifecycle_run?:         string;
  workflow_execution_id?: string;
  device_id?:             string;
  credential_scope?:      {
    integration_id?: string;
    account_id?:     string;
    item_id?:        string;
    repository?:    string;
  };
  scopes:                 string[];
  iat:                    number;
  exp:                    number;
  jti:                    string;
}

export interface CapabilityTokenInput extends Omit<CapabilityTokenClaims, 'v' | 'iss' | 'aud' | 'iat' | 'exp' | 'jti'> {
  expiresInSeconds?:   number;
  /**
   * Opt-in upper bound for `expiresInSeconds` (default 3600). Only
   * lifecycle-bound tokens, whose liveness is checked online, raise it.
   */
  lifetimeCapSeconds?: number;
  jti?:                string;
}

/** Online liveness of container lifecycles; answers for the token's `jti` and the run (`lifecycle_run`) that signed it. */
export interface CapabilityLifecycleLiveness {
  isLive(jti: string, run: string): Promise<boolean> | boolean;
}

export interface CapabilityRevocationStore {
  isRevoked(jti: string): Promise<boolean>;
  revoke(jti: string, expiresAt: number): Promise<void>;
}

export class CapabilityTokenError extends Error {
  readonly code: 'missing' | 'malformed' | 'invalid' | 'expired' | 'not_yet_valid' | 'audience' | 'revoked' | 'scope';

  constructor(code: 'missing' | 'malformed' | 'invalid' | 'expired' | 'not_yet_valid' | 'audience' | 'revoked' | 'scope', message: string) {
    super(message);
    this.code = code;
    this.name = 'CapabilityTokenError';
  }
}

const encode = (value: Buffer | string) => Buffer.from(value).toString('base64url');
const decodeJson = (value: string) => JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));

export function deriveCapabilitySigningKey(installationSecret: string | Buffer): Buffer {
  return crypto.createHmac('sha256', installationSecret).update('sulla-tools-capability-v1').digest();
}

export function issueCapabilityToken(input: CapabilityTokenInput, signingKey: string | Buffer, issuer = 'sulla-desktop'): string {
  if (!signingKey || Buffer.byteLength(signingKey) < 32) throw new Error('Capability signing key must be at least 32 bytes');
  const now = Math.floor(Date.now() / 1000);
  const claims: CapabilityTokenClaims = {
    ...input,
    v:      1,
    iss:    issuer,
    aud:    'sulla-tools',
    // Desktop and the isolated runtime can briefly disagree while the runtime
    // clock is being stepped back into sync. Expiry remains anchored to now.
    iat:    now - 300,
    exp:    now + Math.max(1, Math.min(input.expiresInSeconds ?? 900, input.lifetimeCapSeconds ?? 3600)),
    jti:    input.jti ?? crypto.randomUUID(),
    scopes: [...new Set(input.scopes)],
  };
  delete (claims as any).expiresInSeconds;
  delete (claims as any).lifetimeCapSeconds;
  const header = encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = encode(JSON.stringify(claims));
  const signature = crypto.createHmac('sha256', signingKey).update(`${ header }.${ payload }`).digest('base64url');

  return `${ header }.${ payload }.${ signature }`;
}

export function scopeAllows(scopes: string[], category: string, tool: string): boolean {
  const unprefixed = tool.startsWith(`${ category }_`) ? tool.slice(category.length + 1) : tool;
  // `<category>/<category>_<tool>` and `<category>/<tool>` name the same tool:
  // ToolRegistry registers colliding names as `<category>_<tool>` while the
  // instance keeps `<tool>`. Only the SAME category is normalized; another
  // category or a wider wildcard never matches.
  const candidates = new Set([
    tool, unprefixed,
    `${ category }/${ tool }`, `${ category }/${ unprefixed }`, `${ category }/${ category }_${ unprefixed }`,
    `${ category }/*`, '*',
  ]);

  return scopes.some(scope => candidates.has(scope));
}

export async function verifyCapabilityToken(
  token: string | undefined,
  signingKey: string | Buffer,
  options: {
    category?: string; tool?: string; revocations?: CapabilityRevocationStore;
    /** Required to accept a lifecycle-bound token; without it such a token is rejected. */
    lifecycles?: CapabilityLifecycleLiveness;
    now?: number; clockToleranceSeconds?: number;
  } = {},
): Promise<CapabilityTokenClaims> {
  if (!token) throw new CapabilityTokenError('missing', 'Missing capability token');
  const parts = token.split('.');
  if (parts.length !== 3) throw new CapabilityTokenError('malformed', 'Malformed capability token');
  const [header, payload, signature] = parts;
  const expected = crypto.createHmac('sha256', signingKey).update(`${ header }.${ payload }`).digest();
  let provided: Buffer;
  try { provided = Buffer.from(signature, 'base64url') } catch { throw new CapabilityTokenError('malformed', 'Malformed capability signature') }
  if (provided.length !== expected.length || !crypto.timingSafeEqual(provided, expected)) {
    throw new CapabilityTokenError('invalid', 'Invalid capability signature');
  }
  let claims: CapabilityTokenClaims;
  try {
    const parsedHeader = decodeJson(header);
    if (parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') throw new Error('Unsupported capability header');
    claims = decodeJson(payload);
  } catch { throw new CapabilityTokenError('malformed', 'Malformed capability token') }
  if (claims.v !== 1 || claims.aud !== 'sulla-tools') throw new CapabilityTokenError('audience', 'Capability audience is not sulla-tools');
  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.clockToleranceSeconds ?? 300;
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 300) throw new RangeError('clockToleranceSeconds must be between 0 and 300');
  if (!Number.isFinite(claims.exp)) throw new CapabilityTokenError('malformed', 'Capability token expiry is invalid');
  // Keep expiry grace at the original 60 seconds; the wider tolerance only
  // addresses future iat values while clocks converge.
  if (claims.exp + 60 < now) {
    const skew = Math.ceil(now - claims.exp);
    const reason = `Capability token expired ${skew}s ago (clock skew exceeds 60s tolerance)`;
    console.warn(`[auth] capability token rejected: ${reason}`);
    throw new CapabilityTokenError('expired', reason);
  }
  if (Number.isFinite(claims.iat) && claims.iat - tolerance > now) {
    const skew = Math.ceil(claims.iat - now);
    const reason = `Capability token issued ${skew}s in the future (clock skew exceeds ${tolerance}s tolerance)`;
    console.warn(`[auth] capability token rejected: ${reason}`);
    throw new CapabilityTokenError('not_yet_valid', reason);
  }
  if (!claims.iss || !claims.sub || !claims.jti || !Number.isFinite(claims.iat) || !Array.isArray(claims.scopes) || !claims.scopes.every(scope => typeof scope === 'string')) {
    throw new CapabilityTokenError('malformed', 'Capability token is missing required claims');
  }
  if (options.revocations && await options.revocations.isRevoked(claims.jti)) throw new CapabilityTokenError('revoked', 'Capability token has been revoked');
  // A container-lifecycle token dies with its container: no liveness source, or not live, is a rejection.
  // The token must also name the current run of that lifecycle; a token signed by an earlier run is refused.
  if (claims.lifecycle !== undefined && (claims.lifecycle !== 'agent-container' || !options.lifecycles ||
      typeof claims.lifecycle_run !== 'string' || !claims.lifecycle_run || !await options.lifecycles.isLive(claims.jti, claims.lifecycle_run))) {
    throw new CapabilityTokenError('revoked', 'Capability token belongs to an agent container lifecycle that is no longer live');
  }
  if (options.category && options.tool && !scopeAllows(claims.scopes, options.category, options.tool)) {
    throw new CapabilityTokenError('scope', `Capability does not allow ${ options.category }/${ options.tool }`);
  }

  return claims;
}
