// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import {
  UseCasePackageActivationLockUnavailableError,
  UseCasePackageActivationRetrier,
  UseCasePackageIdentity,
} from './UseCasePackageActivationRetrier';

const flush = async() => { await Promise.resolve(); await Promise.resolve() };

// Story: One malformed package cannot keep startup open or retry forever; a fresh Files event may try again
// Asked: 2026-12-23 · Source: PR #4411 A12 scenario 3
// Catches: ordinary package retries exceeding six or an exhausted package being rearmed by a later scan
it('bounds ordinary retries at six and only a fresh activation event resets exhaustion', async() => {
  const scheduled:{ callback:()=>void; delay:number }[] = [];
  const logs:string[] = [];
  const operation = vi.fn(async() => { throw new Error('malformed package') });
  const identity = new UseCasePackageIdentity('agents', 'broken');
  const retrier = new UseCasePackageActivationRetrier({
    random:() => 0.5,
    schedule:(callback, delay) => { scheduled.push({ callback, delay }); return {} as NodeJS.Timeout },
    cancel:() => undefined,
    log:message => logs.push(message),
  });

  await expect(retrier.activate(identity, operation)).rejects.toThrow('malformed package');
  for (let retry = 0; retry < 6; retry++) {
    const next = scheduled.shift();
    expect(next).toBeDefined();
    next!.callback();
    await flush();
  }
  expect(operation).toHaveBeenCalledTimes(7);
  expect(logs.some(message => message.includes('exhausted 6 retries'))).toBe(true);
  retrier.retryAfterFailure(identity, operation);
  expect(scheduled).toHaveLength(0);

  await expect(retrier.activate(identity, operation)).rejects.toThrow('malformed package');
  expect(operation).toHaveBeenCalledTimes(8);
  expect(scheduled).toHaveLength(1);
  retrier.stop();
});

// Story: Projection-lock contention stays on its one-second lane and does not spend the package retry budget
// Asked: 2026-12-23 · Source: PR #4411 A12 scenario 4
// Catches: lock contention exhausting the six ordinary retries or backing off beyond the five-second activation budget
it('retries lock contention flat at one second without exhausting ordinary retries', async() => {
  const scheduled:{ callback:()=>void; delay:number }[] = [];
  const logs:string[] = [];
  const operation = vi.fn(async() => { throw new UseCasePackageActivationLockUnavailableError() });
  const retrier = new UseCasePackageActivationRetrier({
    random:() => 0.5,
    schedule:(callback, delay) => { scheduled.push({ callback, delay }); return {} as NodeJS.Timeout },
    cancel:() => undefined,
    log:message => logs.push(message),
  });

  await expect(retrier.activate(new UseCasePackageIdentity('agents', 'locked'), operation)).rejects.toBeInstanceOf(UseCasePackageActivationLockUnavailableError);
  for (let attempt = 0; attempt < 7; attempt++) {
    const next = scheduled.shift();
    expect(next?.delay).toBe(1_000);
    next!.callback();
    await flush();
  }
  expect(operation).toHaveBeenCalledTimes(8);
  expect(logs.some(message => message.includes('exhausted'))).toBe(false);
  retrier.stop();
});
