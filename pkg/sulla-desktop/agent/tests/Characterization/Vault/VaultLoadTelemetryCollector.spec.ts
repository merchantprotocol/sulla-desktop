// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { VaultTelemetryCollector } from '../../../../../../services/sulla-vault/scripts/load/VaultTelemetryCollector.mjs';

describe('VaultTelemetryCollector', () => {
  // risk: silently dropping cache metrics can make a cache regression look like a successful load run
  it('retains safe numeric cache hit/miss counters while excluding unrelated timing fields', () => {
    const collector = new VaultTelemetryCollector();
    collector.record('[VaultCallTiming] ' + JSON.stringify({
      callId: '123e4567-e89b-12d3-a456-426614174000',
      acceptedMs: 1,
      callerIdentityMs: 2,
      credentialLookupMs: 3,
      credentialLookupPoolWaitMs: 0,
      credentialLookupQueryMs: 1,
      decryptMs: 1,
      policyMs: 1,
      dnsMs: 1,
      connectTlsMs: 2,
      upstreamHeadersMs: 5,
      firstByteMs: null,
      lastByteMs: null,
      totalMs: 8,
      bytesIn: 24,
      bytesOut: 32,
      status: 200,
      endReason: 'ok',
      credentialCacheHits: 7,
      credentialCacheMisses: 2,
      credentialValue: 'SYNTHETIC_SECRET_MARKER',
    }));
    collector.record('[VaultVitals] ' + JSON.stringify({
      eventLoopLagP50Ms: 1,
      eventLoopLagP99Ms: 2,
      eventLoopLagMaxMs: 3,
      inFlightCalls: 1,
      inFlightStreams: 1,
      pgPoolTotal: 10,
      pgPoolIdle: 9,
      pgPoolWaiting: 0,
      cpuUserMs: 1,
      cpuSystemMs: 1,
      rssBytes: 1_048_576,
      heapUsedBytes: 524_288,
      openSockets: 2,
      activeHandles: 3,
      credentialCacheHitCount: 9,
      credentialCacheMissCount: 4,
      credentialValue: 'SYNTHETIC_SECRET_MARKER',
    }));

    const snapshot = collector.snapshot();
    expect(snapshot.callTimings[0]).toMatchObject({ credentialCacheHits: 7, credentialCacheMisses: 2 });
    expect(snapshot.vitals[0]).toMatchObject({ credentialCacheHitCount: 9, credentialCacheMissCount: 4 });
    expect(JSON.stringify(snapshot)).not.toContain('SYNTHETIC_SECRET_MARKER');
    expect(snapshot.invalidRecords).toBe(0);
  });
});
