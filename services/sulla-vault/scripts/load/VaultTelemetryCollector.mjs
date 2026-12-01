// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

const CALL_PREFIX = '[VaultCallTiming] ';
const VITALS_PREFIX = '[VaultVitals] ';
const MAX_RECORDS = 10_000;
const CALL_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const END_REASONS = Object.freeze(['ok', 'client_abort', 'upstream_error', 'timeout', 'refused', 'internal_error']);
const CALL_FIELDS = [
  'callId', 'acceptedMs', 'callerIdentityMs', 'credentialLookupMs', 'credentialLookupPoolWaitMs',
  'credentialLookupQueryMs', 'decryptMs', 'policyMs', 'dnsMs', 'connectTlsMs', 'upstreamHeadersMs',
  'firstByteMs', 'lastByteMs', 'totalMs', 'bytesIn', 'bytesOut', 'status', 'endReason',
];
const CACHE_COUNTER = /(?:cache.*(?:hit|miss)|(?:hit|miss).*cache)/i;
const VITAL_FIELDS = [
  'eventLoopLagP50Ms', 'eventLoopLagP99Ms', 'eventLoopLagMaxMs', 'inFlightCalls', 'inFlightStreams',
  'pgPoolTotal', 'pgPoolIdle', 'pgPoolWaiting', 'cpuUserMs', 'cpuSystemMs', 'rssBytes', 'heapUsedBytes',
  'openSockets', 'activeHandles',
];

/** Keeps only the vault's known-safe observability fields; arbitrary process logs are never retained. */
export class VaultTelemetryCollector {
  constructor() {
    this.callTimings = [];
    this.vitals = [];
    this.droppedCallTimings = 0;
    this.droppedVitals = 0;
    this.invalidRecords = 0;
  }

  record(line) {
    if (line.startsWith(CALL_PREFIX)) {
      const record = this.parse(line.slice(CALL_PREFIX.length));
      if (!record || typeof record.callId !== 'string' || !CALL_ID.test(record.callId) ||
        !CALL_FIELDS.slice(1, -3).every(key => record[key] === null || Number.isFinite(record[key])) ||
        !Number.isFinite(record.totalMs) || !Number.isFinite(record.bytesIn) || record.bytesIn < 0 ||
        !Number.isFinite(record.bytesOut) || record.bytesOut < 0 || !Number.isInteger(record.status) ||
        record.status < 100 || record.status > 599 || !END_REASONS.includes(record.endReason)) {
        this.invalidRecords++;
        return;
      }
      if (this.callTimings.length >= MAX_RECORDS) { this.droppedCallTimings++; return; }
      this.callTimings.push(this.safeRecord(CALL_FIELDS, record));
      return;
    }
    if (line.startsWith(VITALS_PREFIX)) {
      const record = this.parse(line.slice(VITALS_PREFIX.length));
      if (!record || !VITAL_FIELDS.every(key => record[key] === null || Number.isFinite(record[key]))) {
        this.invalidRecords++;
        return;
      }
      if (this.vitals.length >= MAX_RECORDS) { this.droppedVitals++; return; }
      this.vitals.push(this.safeRecord(VITAL_FIELDS, record));
    }
  }

  safeRecord(fields, record) {
    const safe = Object.fromEntries(fields.map(key => [key, record[key]]));
    for (const [key, value] of Object.entries(record)) {
      if (!CACHE_COUNTER.test(key)) continue;
      if (typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value) && value >= 0)) safe[key] = value;
    }
    return safe;
  }

  snapshot() {
    return {
      callTimings: this.callTimings.map(record => ({ ...record })),
      vitals: this.vitals.map(record => ({ ...record })),
      droppedCallTimings: this.droppedCallTimings,
      droppedVitals: this.droppedVitals,
      invalidRecords: this.invalidRecords,
    };
  }

  parse(text) {
    try {
      const value = JSON.parse(text);
      return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
    } catch {
      return null;
    }
  }
}
