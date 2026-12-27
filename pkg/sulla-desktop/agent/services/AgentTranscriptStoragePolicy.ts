// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Bounded batches and measured-disk safeguards. The age horizon and the size
 * cap come from Settings (agentTranscriptMaxAgeDays / agentTranscriptCapGb,
 * read each run); NORMAL_RETENTION_AGE_DAYS is only the default, and
 * EMERGENCY_RETENTION_AGE_DAYS caps the horizon while the disk is low.
 */
export class AgentTranscriptStoragePolicy {
  static readonly NORMAL_RETENTION_AGE_DAYS = 7;
  static readonly EMERGENCY_RETENTION_AGE_DAYS = 3;
  /** The cap rule trims to this share of the cap so the next writes don't immediately re-trigger it. */
  static readonly CAP_TARGET_RATIO = 0.9;
  /** Rows of queued/running/parked jobs are only removed once total size passes this multiple of the cap. */
  static readonly LIVE_JOB_OVERRIDE_RATIO = 2;
  static readonly DEFAULT_DISK_FLOOR_BYTES = 5 * 1024 * 1024 * 1024;
  static readonly CRITICAL_DISK_FLOOR_BYTES = 1 * 1024 * 1024 * 1024;
  static readonly CRITICAL_DISK_RESUME_BYTES = 1536 * 1024 * 1024;
  static readonly DEFAULT_MAX_PAYLOAD_BYTES = 32 * 1024;
  static readonly DEFAULT_RETENTION_BATCH_SIZE = 2_000;
  static readonly MAX_RETENTION_BATCH_SIZE = 2_000;
  static readonly DEFAULT_RETENTION_INTERVAL_MS = 60_000;

  constructor(
    /** Measured VM Postgres-volume space below which retention uses the 3-day horizon. */
    readonly diskFloorBytes = AgentTranscriptStoragePolicy.DEFAULT_DISK_FLOOR_BYTES,
    readonly maxPayloadBytes = AgentTranscriptStoragePolicy.DEFAULT_MAX_PAYLOAD_BYTES,
    retentionBatchSize = AgentTranscriptStoragePolicy.DEFAULT_RETENTION_BATCH_SIZE,
    readonly retentionIntervalMs = AgentTranscriptStoragePolicy.DEFAULT_RETENTION_INTERVAL_MS,
  ) {
    this.criticalDiskFloorBytes = AgentTranscriptStoragePolicy.CRITICAL_DISK_FLOOR_BYTES;
    this.criticalDiskResumeBytes = AgentTranscriptStoragePolicy.CRITICAL_DISK_RESUME_BYTES;
    this.retentionBatchSize = AgentTranscriptStoragePolicy.readInteger(
      retentionBatchSize,
      AgentTranscriptStoragePolicy.DEFAULT_RETENTION_BATCH_SIZE,
      1,
      AgentTranscriptStoragePolicy.MAX_RETENTION_BATCH_SIZE,
    );
  }

  readonly criticalDiskFloorBytes: number;
  readonly criticalDiskResumeBytes: number;
  readonly retentionBatchSize: number;

  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): AgentTranscriptStoragePolicy {
    // The age horizon and cap are Settings, not environment: see AgentTranscriptStorageSettingsReader.
    const diskFloorBytes = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_DISK_FLOOR_BYTES, this.DEFAULT_DISK_FLOOR_BYTES, 1, Number.MAX_SAFE_INTEGER);
    const maxPayloadBytes = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_MAX_PAYLOAD_BYTES, this.DEFAULT_MAX_PAYLOAD_BYTES, 1024, 1024 * 1024);
    const retentionBatchSize = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_RETENTION_BATCH_SIZE, this.DEFAULT_RETENTION_BATCH_SIZE, 1, this.MAX_RETENTION_BATCH_SIZE);
    const retentionIntervalMs = this.readNumber(environment.SULLA_AGENT_TRANSCRIPT_RETENTION_INTERVAL_MS, this.DEFAULT_RETENTION_INTERVAL_MS, 5_000, 60 * 60 * 1000);
    return new AgentTranscriptStoragePolicy(diskFloorBytes, maxPayloadBytes, retentionBatchSize, retentionIntervalMs);
  }

  private static readNumber(value: string | undefined, fallback: number, minimum: number, maximum: number): number {
    const parsed = Number(value);
    return this.readInteger(parsed, fallback, minimum, maximum);
  }

  private static readInteger(value: number, fallback: number, minimum: number, maximum: number): number {
    return Number.isFinite(value) && value >= minimum && value <= maximum ? Math.floor(value) : fallback;
  }
}
