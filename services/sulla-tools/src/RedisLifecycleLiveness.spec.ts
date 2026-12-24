// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';

vi.mock('ioredis', () => ({ default: class {} }));
vi.mock('pg', () => ({ Pool: class {} }));

import { issueCapabilityToken, verifyCapabilityToken } from '../../../packages/runtime-protocol/src/capabilityToken.js';
import { RedisLifecycleLiveness } from './stores';

const signingKey = Buffer.alloc(32, 9);
const liveKey = (jti: string) => `sulla:capability:live:${ jti }`;

function liveness(values: Record<string, string>, failWith?: Error) {
  const redis = { get: vi.fn(async(key: string) => { if (failWith) throw failWith; return values[key] ?? null }) };
  return new RedisLifecycleLiveness(redis as never);
}

const token = (run: string) => issueCapabilityToken({
  sub: 'user', scopes: ['files/*'], lifecycle: 'agent-container', lifecycle_run: run, jti: 'life-1',
  expiresInSeconds: 3_600, lifetimeCapSeconds: 3_600,
}, signingKey);

// Story: A killed agent container's capability stops working in sulla-tools, and an earlier run of a retained container never revives
// Asked: 2026-12-24 · Source: remove-the-band-aids brief B4 + Opus r3 S-A (manager direction 2026-12-24)
// Catches: sulla-tools accepting a token whose Redis live key is gone, belongs to an earlier run, or whose Redis read failed
describe('sulla-tools lifecycle liveness (Redis allowlist)', () => {
  it('accepts only the run stored in the live key', async() => {
    const lifecycles = liveness({ [liveKey('life-1')]: 'run-2' });
    await expect(verifyCapabilityToken(token('run-2'), signingKey, { lifecycles })).resolves.toMatchObject({ jti: 'life-1' });
    await expect(verifyCapabilityToken(token('run-1'), signingKey, { lifecycles })).rejects.toMatchObject({ code: 'revoked' });
  });

  it('refuses a token once the live key is deleted (container closed or gone)', async() => {
    await expect(verifyCapabilityToken(token('run-2'), signingKey, { lifecycles: liveness({}) })).rejects.toMatchObject({ code: 'revoked' });
  });

  it('fails closed when Redis errors', async() => {
    const lifecycles = liveness({ [liveKey('life-1')]: 'run-2' }, new Error('redis unavailable'));
    // Never a success, and never the 'scope' code (the only one the HTTP layer answers other than 401).
    const failure = await verifyCapabilityToken(token('run-2'), signingKey, { lifecycles }).then(() => null, (e: unknown) => e);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as { code?: string }).code).not.toBe('scope');
  });

  it('never treats an empty run as live', async() => {
    expect(await liveness({ [liveKey('life-1')]: '' }).isLive('life-1', '')).toBe(false);
  });
});
