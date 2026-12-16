// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const DEFAULT_AGENT_CONTAINER_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_PRUNE_THRESHOLD_PERCENT = 90;
export const AGENT_CONTAINER_PRUNE_INTERVAL_MS = 5 * 60 * 1_000;
export const AGENT_CONTAINER_PRUNE_STARTUP_DELAY_MS = 5_000;
export const AGENT_CONTAINER_PRUNE_RESULT_FILE = 'agent-container-prune-last-result.json';
export const AGENT_CONTAINER_PRUNE_LOCK_FILE = 'agent-container-prune.lock';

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
export const DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS = 15 * 60 * 1_000;
/** Blocked, failed, lost and stopped tasks are recovery sources: give a human time to act. */
export const DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_SUPERSEDED_GRACE_MS = 10 * 60 * 1_000;
export const DEFAULT_AGENT_CONTAINER_LOW_DISK_USED_PERCENT = 85;
