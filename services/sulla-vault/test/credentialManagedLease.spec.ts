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
    let callerCopy: Buffer | undefined;
    const reentrantOwner: CredentialReadCacheManagedValueOwner<ModelCredentialCacheMaterial, Buffer> = {
      ...owner(events),
      copyForCaller(material) {
        events.push('copy-start');
        callerCopy = material.copyUtf8Payload();
        cache.invalidateAll();
        events.push('copy-end');
        return callerCopy;
      },
    };
    const result = await cache.getOrLoadManaged('synthetic-retired-lease', async() => new ModelCredentialCacheMaterial(Buffer.from('synthetic-retired-secret')), reentrantOwner);
    expect(result).toEqual({ status: 'stale', generation: 0 });
    expect(callerCopy).toBeDefined();
    expect(callerCopy!.every(byte => byte === 0)).toBe(true);
    expect(events).toEqual(['copy-start', 'copy-end', 'dispose-copy', 'dispose-material']);
    expect(cache.size).toBe(0);
  });
});
