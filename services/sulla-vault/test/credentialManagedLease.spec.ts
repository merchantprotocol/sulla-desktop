// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { CredentialReadCache, type CredentialReadCacheManagedValueOwner } from '../src/localAuthority/CredentialReadCache.js';
import { ModelCredentialCacheMaterial } from '../src/localAuthority/ModelCredentialCacheMaterial.js';

const owner = (events: string[]): CredentialReadCacheManagedValueOwner<ModelCredentialCacheMaterial, Buffer> => ({
  copyForCaller(material) { events.push('copy'); return material.copyUtf8Payload(); },
  dispose(material) { events.push('dispose-material'); material.dispose(); },
  disposeCallerCopy(copy) { events.push('dispose-copy'); copy.fill(0); },
});

describe('managed model credential cache leases', () => {
  // Story: Agents can launch 50 model sessions together without multiplying the Vault read/decrypt
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md, acceptance C7
  // Catches: parallel managed reads loading or decrypting the same credential more than once
  it('shares one cold managed load across 50 parallel callers and gives each caller its own bytes', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    let loads = 0;
    let release!: (material: ModelCredentialCacheMaterial) => void;
    const pending = new Promise<ModelCredentialCacheMaterial>(resolve => { release = resolve; });
    const reads = Array.from({ length: 50 }, () => cache.getOrLoadManaged('synthetic-model', () => { loads++; return pending; }, owner(events)));
    await Promise.resolve();
    release(new ModelCredentialCacheMaterial(Buffer.from('synthetic-model-secret')));
    const results = await Promise.all(reads);
    expect(loads).toBe(1);
    expect(results.filter(result => result.status === 'loaded')).toHaveLength(50);
    const copies = results.flatMap(result => result.status === 'loaded' ? [result.value] : []);
    expect(new Set(copies).size).toBe(50);
    expect(copies.every(copy => copy.toString('utf8') === 'synthetic-model-secret')).toBe(true);
    for (const copy of copies) copy.fill(0);
    cache.invalidateAll();
    expect(events.filter(event => event === 'dispose-material')).toHaveLength(1);
  });

  // Story: Lock, relock, account/profile change, rotation, write, delete, and sync invalidation cannot let a retired credential lease escape
  // Asked: 2026-12-14 · Source: VAULT-CACHE-BRIEF.md break-it charter and acceptance C3-C6
  // Catches: invalidation during projection delivering stale bytes or wiping holder bytes before the active lease releases
  it('retires an active lease, wipes its undelivered copy, then disposes holder bytes exactly once', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    const callerCopies: Buffer[] = [];
    let loads = 0;
    const reentrantOwner: CredentialReadCacheManagedValueOwner<ModelCredentialCacheMaterial, Buffer> = {
      ...owner(events),
      copyForCaller(material) {
        events.push('copy-start');
        const callerCopy = material.copyUtf8Payload();
        callerCopies.push(callerCopy);
        cache.invalidateAll();
        events.push('copy-end');
        return callerCopy;
      },
    };
    const result = await cache.getOrLoadManaged('synthetic-retired-lease', async() => {
      loads++;
      if (loads > 10) throw new Error('synthetic unbounded managed reload');
      return new ModelCredentialCacheMaterial(Buffer.from('synthetic-retired-secret'));
    }, reentrantOwner);
    // Every bounded re-read was retired the same way, so the caller gets a value-free stale result.
    expect(result).toEqual({ status: 'stale', generation: loads - 1 });
    expect(loads).toBe(3);
    expect(callerCopies).toHaveLength(3);
    expect(callerCopies.every(copy => copy.every(byte => byte === 0))).toBe(true);
    const oneRetiredLease = ['copy-start', 'copy-end', 'dispose-copy', 'dispose-material'];
    expect(events).toEqual([...oneRetiredLease, ...oneRetiredLease, ...oneRetiredLease]);
    expect(cache.size).toBe(0);
  });
});

const syntheticMaterial = (label: string) => new ModelCredentialCacheMaterial(Buffer.from(label));

const deferred = <T>() => {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => { resolve = onResolve; reject = onReject; });
  return { promise, resolve, reject };
};

describe('managed model credential cache under unrelated Vault invalidation', () => {
  // Story: Model launches keep working when an unrelated Vault write invalidates the cache mid-read,
  // and never receive or cache the bytes loaded before that write.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3, C4, C6
  // Catches: joined waiters failing with stale errors, or pre-invalidation bytes being delivered or cached
  it('reloads fresh material for the first caller and a joined waiter when invalidated during the cold fill', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    const firstLoad = deferred<ModelCredentialCacheMaterial>();
    let loads = 0;
    const loader = () => {
      loads++;
      return loads === 1 ? firstLoad.promise : Promise.resolve(syntheticMaterial('synthetic-fresh-secret'));
    };
    const first = cache.getOrLoadManaged('synthetic-model', loader, owner(events));
    const joined = cache.getOrLoadManaged('synthetic-model', loader, owner(events));
    await Promise.resolve();
    cache.invalidateAll();
    firstLoad.resolve(syntheticMaterial('synthetic-pre-write-secret'));

    const results = await Promise.all([first, joined]);
    const values = results.map(result => result.status === 'loaded' ? result.value.toString('utf8') : result.status);
    expect(values).toEqual(['synthetic-fresh-secret', 'synthetic-fresh-secret']);
    expect(loads).toBe(2);
    // The pre-write material was disposed and only the fresh one remains cached.
    expect(events.filter(event => event === 'dispose-material')).toHaveLength(1);
    expect(cache.size).toBe(1);
    const warm = await cache.getOrLoadManaged('synthetic-model', loader, owner(events));
    expect(warm.status === 'loaded' && warm.value.toString('utf8')).toBe('synthetic-fresh-secret');
    expect(loads).toBe(2);
  });

  // Story: Model launches keep working under unrelated Vault writes without letting a credential that
  // never stops changing be retried forever.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C3
  // Catches: an unbounded reload loop, or an always-stale read caching or delivering bytes
  it('bounds managed reloads to three when every load is invalidated and returns value-free stale', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    let loads = 0;
    const result = await cache.getOrLoadManaged('synthetic-model', async() => {
      loads++;
      // Stop a regression to unbounded reloads here instead of spinning forever.
      if (loads > 10) throw new Error('synthetic unbounded managed reload');
      const material = syntheticMaterial(`synthetic-churn-${ loads }`);
      cache.invalidateAll();
      return material;
    }, owner(events));
    expect(result.status).toBe('stale');
    expect(result).not.toHaveProperty('value');
    expect(loads).toBe(3);
    expect(events.filter(event => event === 'copy')).toHaveLength(0);
    expect(events.filter(event => event === 'dispose-material')).toHaveLength(3);
    expect(cache.size).toBe(0);
  });

  // Story: When AI Access is revoked or the credential deleted during a cold fill, no waiter gets the credential.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C4, C6
  // Catches: a joined waiter outliving a denied fill, or a denied fill leaving anything cached
  it('rejects the first caller and every joined waiter when the fill is denied, and caches nothing', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    const fill = deferred<ModelCredentialCacheMaterial>();
    let loads = 0;
    const loader = () => { loads++; return fill.promise; };
    const reads = [0, 1, 2].map(() => cache.getOrLoadManaged('synthetic-model', loader, owner(events)));
    await Promise.resolve();
    fill.reject(Object.assign(new Error('synthetic policy denial'), { code: 'policy_denied', status: 403 }));
    const settled = await Promise.allSettled(reads);
    expect(settled.map(outcome => outcome.status)).toEqual(['rejected', 'rejected', 'rejected']);
    expect(settled.every(outcome => outcome.status === 'rejected' && (outcome.reason as { code?: string }).code === 'policy_denied')).toBe(true);
    expect(loads).toBe(1);
    expect(events.filter(event => event === 'copy')).toHaveLength(0);
    expect(cache.size).toBe(0);
  });

  // Story: Launch telemetry reports a caller that waited on another caller's cold fill honestly, not as a warm hit.
  // Asked: 2026-12-15 · Source: Vault cache review finding M1; acceptance C1 and C7 counters
  // Catches: joined cold-fill waiters inflating the warm-hit count used to prove C1/C7
  it('marks a joined cold-fill waiter as joined, not as a warm hit', async() => {
    const cache = new CredentialReadCache();
    const events: string[] = [];
    const fill = deferred<ModelCredentialCacheMaterial>();
    const first = cache.getOrLoadManaged('synthetic-model', () => fill.promise, owner(events));
    const joined = cache.getOrLoadManaged('synthetic-model', () => fill.promise, owner(events));
    await Promise.resolve();
    fill.resolve(syntheticMaterial('synthetic-model-secret'));
    const [firstResult, joinedResult] = await Promise.all([first, joined]);
    expect(firstResult).toMatchObject({ status: 'loaded', cacheHit: false });
    expect(firstResult).not.toMatchObject({ joinedFill: true });
    expect(joinedResult).toMatchObject({ status: 'loaded', cacheHit: false, joinedFill: true });
    const warm = await cache.getOrLoadManaged('synthetic-model', () => fill.promise, owner(events));
    expect(warm).toMatchObject({ status: 'loaded', cacheHit: true });
    expect(warm).not.toMatchObject({ joinedFill: true });
  });
});
