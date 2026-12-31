// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

export const DEFAULT_AGENT_CONTAINER_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_PRUNE_THRESHOLD_PERCENT = 90;
export const AGENT_CONTAINER_PRUNE_INTERVAL_MS = 5 * 60 * 1_000;
export const AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS = 5_000;
/** Poll the existing VM data-disk probe for threshold crossings without running a healthy-disk prune. */
export const AGENT_CONTAINER_PRUNE_LOW_DISK_POLL_MS = 60 * 1_000;
/** Default low-disk trigger/target (storage.lowDisk.*) when the user's settings can't be read. */
export const DEFAULT_AGENT_CONTAINER_LOW_DISK_TRIGGER_FREE_BYTES = 10 * 1024 ** 3;
export const DEFAULT_AGENT_CONTAINER_LOW_DISK_TARGET_FREE_BYTES = 15 * 1024 ** 3;
/** Under low disk, a wake-protection deferral retries after this delay instead of a full interval. */
export const AGENT_CONTAINER_PRUNE_LOW_DISK_CATCH_UP_MS = 60 * 1_000;
/** Under low disk, the scheduled pass runs anyway after this many consecutive wake-protection deferrals. */
export const AGENT_CONTAINER_PRUNE_LOW_DISK_MAX_CONSECUTIVE_DEFERRALS = 3;
export const AGENT_CONTAINER_PRUNE_RESULT_FILE = 'agent-container-prune-last-result.json';
export const AGENT_CONTAINER_PRUNE_LOCK_FILE = 'agent-container-prune.lock';
export const AGENT_CONTAINER_RECOVERY_BACKUP_BACKOFF_FILE = 'agent-container-recovery-backup-backoff.json';
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_ROOT = '/mnt/data/sulla-agent-recovery-backups';
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_TOTAL_BYTES = 2 * 1024 ** 3;
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_PROTECTED_AGE_MS = 24 * 60 * 60 * 1_000;
/** Initial backoff after a recovery-backup failure for the same stopped container run; doubles up to max. */
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_INITIAL_BACKOFF_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_MAX_BACKOFF_MS = 24 * 60 * 60 * 1_000;
/** Short backoff for transient headroom refusals and low-disk timeouts; doubles up to max. */
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_TRANSIENT_INITIAL_BACKOFF_MS = AGENT_CONTAINER_PRUNE_INTERVAL_MS;
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_TRANSIENT_MAX_BACKOFF_MS = 30 * 60 * 1_000;
/** Tolerance for small forward NTP skew before a persisted backoff entry's timestamp is dropped. */
export const DEFAULT_AGENT_CONTAINER_RECOVERY_BACKUP_CLOCK_SKEW_SLACK_MS = 5 * 60 * 1_000;

export class AgentContainerPruneConfig {
  constructor(
    readonly retentionMs = DEFAULT_AGENT_CONTAINER_RETENTION_MS,
    readonly thresholdPercent = DEFAULT_AGENT_CONTAINER_PRUNE_THRESHOLD_PERCENT,
  ) {}

  static fromEnvironment(environment: NodeJS.ProcessEnv = process.env): AgentContainerPruneConfig {
    const retention = AgentContainerPruneConfig.parsePositiveNumber(
      environment.SULLA_AGENT_PRUNE_RETENTION_MS,
      DEFAULT_AGENT_CONTAINER_RETENTION_MS,
    );
    const threshold = AgentContainerPruneConfig.parsePositiveNumber(
      environment.SULLA_AGENT_PRUNE_THRESHOLD_PERCENT,
      DEFAULT_AGENT_CONTAINER_PRUNE_THRESHOLD_PERCENT,
    );

    return new AgentContainerPruneConfig(retention, threshold >= 1 && threshold <= 100
      ? threshold
      : DEFAULT_AGENT_CONTAINER_PRUNE_THRESHOLD_PERCENT);
  }

  private static parsePositiveNumber(value: string | undefined, fallback: number): number {
    if (value === undefined || value.trim() === '') return fallback;
    const parsed = Number(value);

    return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
  }
}

/** Default lifecycle timings for exited agent containers that can never be resumed. */
export const DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS = 6 * 60 * 60 * 1_000;
/** Low space shortens the terminal grace, but never permits immediate removal. */
export const DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS = 60 * 60 * 1_000;
/** Kept for terminal failure/stop states; nonterminal tasks are never candidates. */
export const DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_SUPERSEDED_GRACE_MS = DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS;
export const DEFAULT_AGENT_CONTAINER_LOW_DISK_USED_PERCENT = 85;
