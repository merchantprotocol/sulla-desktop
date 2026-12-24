// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { issueCapabilityToken, verifyCapabilityToken, CapabilityTokenError } from './capabilityToken.js';

const key = Buffer.alloc(32, 7);
const token = (expiresInSeconds: number) => issueCapabilityToken({ sub: 'test-user', scopes: ['files/*'], expiresInSeconds }, key);
const tokenIssuedAt = (iat: number) => {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'HS256', typ: 'JWT' });
  const payload = encode({ v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'test-user', scopes: ['files/*'], iat, exp: iat + 900, jti: 'future-clock-test' });
  return `${header}.${payload}.${crypto.createHmac('sha256', key).update(`${header}.${payload}`).digest('base64url')}`;
};

describe('capability token clock tolerance', () => {
  it('accepts a capability issued 73 seconds in the future', async () => {
    // risk: authentication availability during host/guest clock drift
    const issued = Math.floor(Date.now() / 1000);
    await expect(verifyCapabilityToken(tokenIssuedAt(issued + 73), key, { now: issued })).resolves.toMatchObject({ sub: 'test-user' });
  });

  it('rejects a capability issued 10 minutes in the future', async () => {
    // risk: authentication integrity; stale capabilities must still expire
    const issued = Math.floor(Date.now() / 1000);
    await expect(verifyCapabilityToken(tokenIssuedAt(issued + 600), key, { now: issued })).rejects.toMatchObject({
      code: 'not_yet_valid', message: expect.stringMatching(/issued .*s in the future.*skew/),
    } satisfies Partial<CapabilityTokenError>);
  });

  it('keeps the existing 60 second expiry grace despite the wider future-iat window', async () => {
    // risk: authentication integrity — clock-skew tolerance must not extend expiration.
    const issued = Math.floor(Date.now() / 1000);
    await expect(verifyCapabilityToken(token(1), key, { now: issued + 62 })).rejects.toMatchObject({
      code: 'expired', message: expect.stringMatching(/expired .*s ago.*60s tolerance/),
    } satisfies Partial<CapabilityTokenError>);
  });
});

// Story: A killed agent container's capability stops working everywhere, with no renewal timer
// Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus must-fix M2 and r3 S-A (manager direction 2026-12-24)
// Catches: a container-lifecycle token that still verifies after its lifecycle ended, verifies with no liveness source,
//          or an earlier run's token that verifies after a retained container reopened the same jti
describe('agent-container lifecycle capability', () => {
  const lifecycleToken = (run: string | false = 'run-2') => issueCapabilityToken(
    { sub: 'test-user', scopes: ['files/*'], lifecycle: 'agent-container', ...(run ? { lifecycle_run: run } : {}), jti: 'life-1', expiresInSeconds: 86_400, lifetimeCapSeconds: 86_400 }, key);

  it('verifies while its lifecycle run is live and is rejected once it is not', async () => {
    const live = new Map([['life-1', 'run-2']]);
    const lifecycles = { isLive: (jti: string, run: string) => live.get(jti) === run };
    await expect(verifyCapabilityToken(lifecycleToken(), key, { lifecycles })).resolves.toMatchObject({ jti: 'life-1' });
    live.delete('life-1');
    await expect(verifyCapabilityToken(lifecycleToken(), key, { lifecycles })).rejects.toMatchObject({ code: 'revoked' });
  });

  it('refuses a token signed by an earlier run of the same jti, and one with no run', async () => {
    const lifecycles = { isLive: (jti: string, run: string) => jti === 'life-1' && run === 'run-2' };
    await expect(verifyCapabilityToken(lifecycleToken('run-1'), key, { lifecycles })).rejects.toMatchObject({ code: 'revoked' });
    await expect(verifyCapabilityToken(lifecycleToken(false), key, { lifecycles: { isLive: () => true } })).rejects.toMatchObject({ code: 'revoked' });
  });

  it('is rejected when the verifier has no liveness source', async () => {
    await expect(verifyCapabilityToken(lifecycleToken(), key)).rejects.toMatchObject({ code: 'revoked' });
  });

  it('fails closed when the liveness check errors (Redis down)', async () => {
    const lifecycles = { isLive: async () => { throw new Error('redis unavailable') } };
    await expect(verifyCapabilityToken(lifecycleToken(), key, { lifecycles })).rejects.toThrow();
  });
});
