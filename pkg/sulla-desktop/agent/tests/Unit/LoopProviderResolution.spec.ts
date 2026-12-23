// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';

import { LoopProviderResolution, LoopProviderResolutionError } from '../../nodes/LoopProviderResolution';

describe('LoopProviderResolution', () => {
  it('bounds a hung provider stage, retries it, and fails with its stage but no dependency message', async() => {
    const resolution = new LoopProviderResolution({ timeoutMs: 150, attemptTimeoutMs: 30, maxAttempts: 3, retryBackoffMs: [5, 5] });
    let attempts = 0;
    const startedAt = performance.now();
    let failure: unknown;

    try {
      await resolution.run(async({ stage }) => {
        attempts++;
        return stage('providerRegistry.getServiceByProvider', () => new Promise<never>(() => {}));
      });
    } catch (error) {
      failure = error;
    }

    const elapsedMs = performance.now() - startedAt;
    expect(failure).toBeInstanceOf(LoopProviderResolutionError);
    expect(failure).toMatchObject({ stage: 'providerRegistry.getServiceByProvider', attempts: 3, timedOut: true });
    expect(attempts).toBe(3);
    expect(elapsedMs).toBeLessThan(200);
  });

  // Story: Jonathon's chat rides out a transient backend failure and answers on its own
  // Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A3
  // Catches: a transient provider-resolution error escaping instead of retrying
  it('retries a transient provider failure and returns the recovered service', async() => {
    const resolution = new LoopProviderResolution({ timeoutMs: 300, attemptTimeoutMs: 100, maxAttempts: 3, retryBackoffMs: [0, 0] });
    const service = { provider: 'fixture' };
    let attempts = 0;

    const result = await resolution.run(async({ stage }) => {
      attempts++;
      return stage('turnProviderResolver.resolve', async() => {
        if (attempts === 1) throw new Error('transient dependency failure');
        return service;
      });
    });

    expect(result).toBe(service);
    expect(attempts).toBe(2);
  });

  it('names the last underlying failure, redacted, and keeps it as the cause', async() => {
    // risk: an undiagnosable provider failure ("failed at turnProviderResolver.resolve" and nothing else)
    const resolution = new LoopProviderResolution({ timeoutMs: 300, attemptTimeoutMs: 100, maxAttempts: 3, retryBackoffMs: [0, 0] });
    const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123';
    const underlying = new Error(`claude-code client is not installed (worker image check failed; token=${ secret })`);
    let attempts = 0;
    let failure: unknown;

    try {
      await resolution.run(({ stage }) => stage('turnProviderResolver.resolve', async() => { attempts++; throw underlying }));
    } catch (error) {
      failure = error;
    }

    expect(attempts).toBe(3);
    expect(failure).toBeInstanceOf(LoopProviderResolutionError);
    expect(failure).toMatchObject({ stage: 'turnProviderResolver.resolve', attempts: 3, timedOut: false });
    expect((failure as Error).message).toMatch(
      /failed at turnProviderResolver\.resolve(?: \(slowest step: .+? \d+(?:\.\d+)? ms\))? after 3 attempt\(s\)/,
    );
    expect((failure as Error).message).toContain('claude-code client is not installed');
    expect((failure as Error).cause).toBe(underlying);
    // risk: credential leak through error text
    expect((failure as Error).message).not.toContain(secret);
    expect((failure as LoopProviderResolutionError).reason).not.toContain(secret);
  });

  // Story: Stop aborts provider-resolution waiting immediately instead of trapping the next chat turn
  // Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A4
  // Catches: a stopped wait continuing until its timeout budget expires
  it('aborts a pending attempt as soon as Stop fires', async() => {
    const resolution = new LoopProviderResolution({ timeoutMs: 300_000, attemptTimeoutMs: 300_000, maxAttempts: 1 });
    const stop = new AbortController();
    const pending = resolution.run(({ stage }) => stage('turnProviderResolver.resolve', () => new Promise<never>(() => {})), stop.signal);
    stop.abort(new DOMException('stopped', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  // Story: Provider-resolution deadlines name the slowest inner step so Jonathon can diagnose the stall
  // Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A1 and A2
  // Catches: deadline errors reverting to only the outer turnProviderResolver.resolve label
  it('names the slowest measured inner step in a deadline error', async() => {
    vi.useFakeTimers();
    try {
      let activeMs = 0;
      const resolution = new LoopProviderResolution({ timeoutMs: 50, attemptTimeoutMs: 50, maxAttempts: 1 }, () => activeMs);
      const pending = resolution.run(async({ stage, timer, signal }) => stage('turnProviderResolver.resolve', async() => {
        const stop = timer.start('agentDefinition.findBySlug', signal, 2);
        await new Promise(resolve => setTimeout(resolve, 25));
        stop?.();
        return new Promise<never>(() => {});
      }));
      const caught = pending.catch(error => error);
      await vi.advanceTimersByTimeAsync(0);
      activeMs = 25;
      await vi.advanceTimersByTimeAsync(25);
      activeMs = 60;
      await vi.advanceTimersByTimeAsync(35);
      const error = await caught;
      expect(error).toBeInstanceOf(LoopProviderResolutionError);
      expect(error.message).toMatch(/slowest step: agentDefinition\.findBySlug \d+ ms/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a suspended wall-clock timer as an active timeout after resume', async() => {
    vi.useFakeTimers();
    let activeMs = 0;
    const resolution = new LoopProviderResolution({ timeoutMs: 40, attemptTimeoutMs: 40, maxAttempts: 1 }, () => activeMs);
    const pending = resolution.run(({ stage }) => stage('workerModelRouting.resolveRoute', () => new Promise<never>(() => {})));
    let settled = false;
    pending.catch(() => { settled = true });

    try {
      await vi.advanceTimersByTimeAsync(0);
      // A wake callback can run after suspend while the monotonic budget did not advance.
      await vi.advanceTimersByTimeAsync(100);
      expect(settled).toBe(false);

      activeMs = 40;
      await vi.advanceTimersByTimeAsync(40);
      await expect(pending).rejects.toMatchObject({ stage: 'workerModelRouting.resolveRoute', timedOut: true });
    } finally {
      vi.useRealTimers();
    }
  });
});
