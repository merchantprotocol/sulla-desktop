// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface VaultCallTimingRecord {
  callId: string;
  acceptedMs: number | null;
  callerIdentityMs: number | null;
  credentialLookupMs: number | null;
  credentialLookupPoolWaitMs: number | null;
  credentialLookupQueryMs: number | null;
  decryptMs: number | null;
  policyMs: number | null;
  dnsMs: number | null;
  connectTlsMs: number | null;
  upstreamHeadersMs: number | null;
  firstByteMs: number | null;
  lastByteMs: number | null;
  totalMs: number;
  bytesIn: number;
  bytesOut: number;
  status: number;
  endReason: string;
}

export interface VaultVitalsRecord {
  eventLoopLagP50Ms: number | null;
  eventLoopLagP99Ms: number | null;
  eventLoopLagMaxMs: number | null;
  inFlightCalls: number | null;
  inFlightStreams: number | null;
  pgPoolTotal: number | null;
  pgPoolIdle: number | null;
  pgPoolWaiting: number | null;
  cpuUserMs: number | null;
  cpuSystemMs: number | null;
  rssBytes: number | null;
  heapUsedBytes: number | null;
  openSockets: number | null;
  activeHandles: number | null;
}

export interface VaultTelemetrySnapshot extends Record<string, unknown> {
  callTimings: VaultCallTimingRecord[];
  vitals: VaultVitalsRecord[];
  droppedCallTimings: number;
  droppedVitals: number;
  invalidRecords: number;
}

export declare class VaultTelemetryCollector {
  record(line: string): void;
  snapshot(): VaultTelemetrySnapshot;
}
