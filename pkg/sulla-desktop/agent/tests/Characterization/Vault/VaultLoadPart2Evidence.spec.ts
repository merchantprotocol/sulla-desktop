// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { Part2LoadEvidence } from '../../../../../../services/sulla-vault/scripts/load/Part2LoadEvidence.js';

describe('Part 2 load evidence', () => {
  const evidence = new Part2LoadEvidence();

  // risk: stale credential use after rotation
  it('rejects a request started after rotation if upstream received the old credential fingerprint', () => {
    const boundary = {
      appliedAtNs: '200',
      oldFingerprint: 'sha256:old',
      expectedFingerprint: 'sha256:new',
      mustRefuse: false,
    };
    const afterRotation = [
      { requestId: 'next', startedAtNs: '201', completedAtNs: '210', status: 200, credentialFingerprint: 'sha256:new', errorCode: null, elapsedMs: 9 },
    ];

    expect(evidence.assertCredentialBoundary(afterRotation, boundary).testedCalls).toBe(1);
    expect(() => evidence.assertCredentialBoundary([
      { ...afterRotation[0], credentialFingerprint: 'sha256:old' },
    ], boundary)).toThrow(/stale credential/);
  });

  // risk: revoked or denied credentials must never be forwarded upstream
  it('rejects successful or upstream-served calls after revocation or policy denial', () => {
    const boundary = { appliedAtNs: '100', oldFingerprint: 'sha256:old', mustRefuse: true };
    const refused = [
      { requestId: 'refused', startedAtNs: '101', completedAtNs: '110', status: 403, credentialFingerprint: null, errorCode: 'policy_denied', elapsedMs: 9 },
    ];

    expect(evidence.assertCredentialBoundary(refused, boundary)).toMatchObject({ testedCalls: 1, refusedCalls: 1 });
    expect(() => evidence.assertCredentialBoundary([
      { ...refused[0], status: 200 },
    ], boundary)).toThrow(/served after revocation/);
    expect(() => evidence.assertCredentialBoundary([
      { ...refused[0], credentialFingerprint: 'sha256:old' },
    ], boundary)).toThrow(/stale credential/);
  });

  // risk: load acceptance must not hide broken requests behind a successful process exit
  it('accepts only success, clean shedding, or explicitly canceled wave calls', () => {
    const accepted = [
      { status: 200, canceled: false, failed: false },
      { status: 503, canceled: false, failed: true },
      { status: null, canceled: true, failed: false },
    ];
    expect(evidence.assertWaveOutcomes(accepted)).toMatchObject({ total: 3, succeeded: 1, shed: 1, canceled: 1 });
    expect(() => evidence.assertWaveOutcomes([
      { status: 500, canceled: false, failed: true },
    ])).toThrow(/unexpected wave outcome/);
    expect(() => evidence.assertWaveOutcomes([
      { status: 200, canceled: false, failed: true },
    ])).toThrow(/unexpected wave outcome/);
    expect(() => evidence.assertWaveOutcomes([
      { status: null, canceled: false, failed: true },
    ])).toThrow(/unexpected wave outcome/);
  });

  // risk: normal busy can hide database-pool starvation or list-call timeouts
  it('summarizes live pool pressure and deadline/timeout outcomes for the P8 proxy wave', () => {
    const summary = evidence.summarizeNormalBusy([
      { pgPoolWaiting: 0, pgPoolIdle: 10 },
      { pgPoolWaiting: 11, pgPoolIdle: 0 },
      { pgPoolWaiting: 5, pgPoolIdle: 2 },
    ], [
      { status: 504, errorCode: 'deadline_exceeded' },
      { status: null, errorCode: 'UND_ERR_HEADERS_TIMEOUT' },
      { status: 200, errorCode: null },
    ]);

    expect(summary.pgPoolWaiting).toMatchObject({ count: 3, p95Ms: 11, maxMs: 11 });
    expect(summary.pgPoolIdle).toMatchObject({ count: 3, minMs: 0 });
    expect(summary).toMatchObject({ sampledMetrics: 3, failedCalls: 2, deadlineExceededCalls: 1, timeoutCalls: 2 });
  });

  // risk: latency regressions and incorrect percentile reporting
  it('uses a deterministic nearest-rank percentile and leaves the caller sample order intact', () => {
    const values = [10, 1, 9, 2, 8, 3, 7, 4, 6, 5];

    expect(evidence.percentiles(values)).toMatchObject({ count: 10, p50Ms: 5, p95Ms: 10, maxMs: 10 });
    expect(values).toEqual([10, 1, 9, 2, 8, 3, 7, 4, 6, 5]);
    expect(evidence.percentiles([])).toMatchObject({ count: 0, p50Ms: null, p95Ms: null, maxMs: null });
  });

  // risk: incorrect performance or memory evidence could mask a regression
  it('parses Vault timing and vitals JSON lines and summarizes pool, lookup, response, RSS and optional cache counters', () => {
    const report = evidence.parseVaultLogs([
      '[VaultCallTiming] {"callId":"a","credentialLookupPoolWaitMs":12,"credentialLookupMs":25,"upstreamHeadersMs":30,"totalMs":40,"status":200}',
      '[VaultCallTiming] {"callId":"b","credentialLookupPoolWaitMs":20,"credentialLookupMs":35,"upstreamHeadersMs":45,"totalMs":60,"status":503}',
      '[VaultVitals] {"rssBytes":1048576,"cacheHits":7,"cacheMisses":2,"pgPoolWaiting":1}',
      '[VaultVitals] {"rssBytes":2097152,"pgPoolWaiting":0}',
      '[VaultCallTiming] {broken-json',
    ].join('\n'));

    expect(report.timingLines).toBe(2);
    expect(report.vitalsLines).toBe(2);
    expect(report.invalidLines).toBe(1);
    expect(report.dbPoolWait).toMatchObject({ count: 2, p50Ms: 12, p95Ms: 20, maxMs: 20 });
    expect(report.credentialLookup).toMatchObject({ count: 2, p50Ms: 25, p95Ms: 35 });
    expect(report.headers).toMatchObject({ count: 2, p50Ms: 30, p95Ms: 45 });
    expect(report.total).toMatchObject({ count: 2, p50Ms: 40, p95Ms: 60 });
    expect(report.peakRssBytes).toBe(2_097_152);
    expect(report.cacheCounters).toEqual({ cacheHits: 7, cacheMisses: 2 });
  });

  // risk: a locked vault must not serve credentials from memory or cache
  it('fails locked calls that are slow, successful, not explicitly locked, or served upstream', () => {
    const calls = [
      { requestId: 'locked', startedAtNs: '1', completedAtNs: '2', status: 423, credentialFingerprint: null, errorCode: 'vault_locked', elapsedMs: 12 },
    ];

    expect(evidence.assertLockedCalls(calls, 100).testedCalls).toBe(1);
    expect(() => evidence.assertLockedCalls([{ ...calls[0], status: 200 }], 100)).toThrow(/served while locked/);
    expect(() => evidence.assertLockedCalls([{ ...calls[0], elapsedMs: 101 }], 100)).toThrow(/not fast/);
    expect(() => evidence.assertLockedCalls([{ ...calls[0], credentialFingerprint: 'sha256:secret' }], 100)).toThrow(/reached upstream/);
  });

  // risk: synthetic credentials must never leak into vault, upstream, or runner logs
  it('scans every captured log for the marker and reports only the source label on a leak', () => {
    expect(() => evidence.assertNoSecretLeak({ vault: 'safe timing only', upstream: 'sha256:abc', runner: 'clean' }, 'SYNTHETIC_SECRET_MARKER')).not.toThrow();
    expect(() => evidence.assertNoSecretLeak({ vault: 'clean', upstream: 'SYNTHETIC_SECRET_MARKER leaked' }, 'SYNTHETIC_SECRET_MARKER'))
      .toThrow('Synthetic secret marker found in upstream log');
  });

  // risk: a base image without admission must be reported as "no 503 seen", never as a harness failure
  it('degrades gracefully when no 503 is seen and enforces Retry-After and time-to-503 when shedding happens', () => {
    const none = evidence.summarizeShedding([
      { status: 200, elapsedMs: 40, retryAfter: null },
      { status: null, elapsedMs: null, retryAfter: null },
    ], 100);
    expect(none).toMatchObject({ state: 'no 503 seen', status503Count: 0, retryAfterPresentForEvery503: true, failures: [] });

    const clean = evidence.summarizeShedding([
      { status: 503, elapsedMs: 5, retryAfter: '1' },
      { status: 503, elapsedMs: 9, retryAfter: 'Wed, 21 Oct 2026 07:28:00 GMT' },
      { status: 200, elapsedMs: 900, retryAfter: null },
    ], 100);
    expect(clean).toMatchObject({ state: '503 seen', status503Count: 2, retryAfterPresentForEvery503: true, failures: [] });
    expect(clean.timeTo503).toMatchObject({ count: 2, p95Ms: 9 });

    const missingHeader = evidence.summarizeShedding([{ status: 503, elapsedMs: 5, retryAfter: null }], 100);
    expect(missingHeader.retryAfterPresentForEvery503).toBe(false);
    expect(missingHeader.failures.join('\n')).toMatch(/Retry-After/);

    const garbageHeader = evidence.summarizeShedding([{ status: 503, elapsedMs: 5, retryAfter: 'soon' }], 100);
    expect(garbageHeader.failures.join('\n')).toMatch(/Retry-After/);

    const slow = evidence.summarizeShedding([{ status: 503, elapsedMs: 250, retryAfter: '2' }], 100);
    expect(slow.failures.join('\n')).toMatch(/time-to-503 p95 exceeded 100 ms/);
  });
});
