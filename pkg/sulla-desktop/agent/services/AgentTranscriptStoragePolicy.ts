// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Bounded defaults for durable agent transcript storage. Environment overrides are optional. */
export class AgentTranscriptStoragePolicy {
  static readonly MIN_RETENTION_AGE_DAYS = 7;
  static readonly DEFAULT_RETENTION_AGE_DAYS = 14;
  static readonly DEFAULT_MAX_STORAGE_BYTES = 2 * 1024 * 1024 * 1024;
  static readonly DEFAULT_DISK_FLOOR_BYTES = 5 * 1024 * 1024 * 1024;
  static readonly DEFAULT_DISK_RESUME_BYTES = 6 * 1024 * 1024 * 1024;
  static readonly DEFAULT_MAX_PAYLOAD_BYTES = 32 * 1024;
  static readonly DEFAULT_RETENTION_BATCH_SIZE = 10_000;
  static readonly DEFAULT_RETENTION_INTERVAL_MS = 60_000;

  readonly retentionAgeDays: number;

  constructor(
    retentionAgeDays = AgentTranscriptStoragePolicy.DEFAULT_RETENTION_AGE_DAYS,
    readonly maxStorageBytes = AgentTranscriptStoragePolicy.DEFAULT_MAX_STORAGE_BYTES,
    readonly diskFloorBytes = AgentTranscriptStoragePolicy.DEFAULT_DISK_FLOOR_BYTES,
    readonly diskResumeBytes = AgentTranscriptStoragePolicy.DEFAULT_DISK_RESUME_BYTES,
    readonly maxPayloadBytes = AgentTranscriptStoragePolicy.DEFAULT_MAX_PAYLOAD_BYTES,
    readonly retentionBatchSize = AgentTranscriptStoragePolicy.DEFAULT_RETENTION_BATCH_SIZE,
    readonly retentionIntervalMs = AgentTranscriptStoragePolicy.DEFAULT_RETENTION_INTERVAL_MS,
  ) {
    this.retentionAgeDays = Math.max(
      AgentTranscriptStoragePolicy.MIN_RETENTION_AGE_DAYS,
      Number.isFinite(retentionAgeDays) ? Math.floor(retentionAgeDays) : AgentTranscriptStoragePolicy.DEFAULT_RETENTION_AGE_DAYS,
    );
  }

  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): AgentTranscriptStoragePolicy {
    const retentionAgeDays = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_RETENTION_DAYS, this.DEFAULT_RETENTION_AGE_DAYS, this.MIN_RETENTION_AGE_DAYS, 365);
    const maxStorageBytes = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_MAX_BYTES, this.DEFAULT_MAX_STORAGE_BYTES, 1024 * 1024, Number.MAX_SAFE_INTEGER);
    const diskFloorBytes = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_DISK_FLOOR_BYTES, this.DEFAULT_DISK_FLOOR_BYTES, 0, Number.MAX_SAFE_INTEGER);
    const diskResumeBytes = Math.max(diskFloorBytes, this.readNumber(
      environment.SULLA_AGENT_TRANSCRIPT_DISK_RESUME_BYTES,
      Math.max(this.DEFAULT_DISK_RESUME_BYTES, diskFloorBytes),
      0,
      Number.MAX_SAFE_INTEGER,
    ));
    const maxPayloadBytes = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_MAX_PAYLOAD_BYTES, this.DEFAULT_MAX_PAYLOAD_BYTES, 1024, 1024 * 1024);
    const retentionBatchSize = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_RETENTION_BATCH_SIZE, this.DEFAULT_RETENTION_BATCH_SIZE, 1, 100_000);
    const retentionIntervalMs = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_RETENTION_INTERVAL_MS, this.DEFAULT_RETENTION_INTERVAL_MS, 5_000, 60 * 60 * 1000);
    return new AgentTranscriptStoragePolicy(
      retentionAgeDays, maxStorageBytes, diskFloorBytes, diskResumeBytes,
      maxPayloadBytes, retentionBatchSize, retentionIntervalMs,
    );
  }

  private static readNumber(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= minimum && parsed <= maximum ? Math.floor(parsed) : fallback;
  }
}
