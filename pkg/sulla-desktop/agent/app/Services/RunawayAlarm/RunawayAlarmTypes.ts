// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayAlarmThresholdValues } from '../../ValueObjects/RunawayAlarmThresholds';

export type RunawayRule = 'agent_empty_turns' | 'fleet_turns';

/** What the alarm did to the offending task. `skipped_no_job` = a top-level chat (never stopped); `skipped_fleet` = fleet incidents stop nothing themselves. */
export type RunawayStopOutcome = 'stopped' | 'already-finished' | 'not-found' | 'forbidden' | 'skipped_no_job' | 'skipped_fleet';

/** One agent's turn counts in a window (story C, `TurnInsightsRepository.emptyTurnsPerAgentInWindow`). */
export interface RunawayAgentWindowCounts {
  agentId:            string | null;
  jobId:              string | null;
  /** The job task, when the turn source groups delegated work per task (preferred); absent = grouped per job. */
  taskIndex?:         number | null;
  threadId:           string | null;
  turns:              number;
  emptyTurns:         number;
  dominantWakeReason: string | null;
}

/** Story C's read port, coded against the shared contract names. */
export interface RunawayTurnSource {
  emptyTurnsPerAgentInWindow(from: Date, to: Date): Promise<RunawayAgentWindowCounts[]>;
  fleetTurns(from: Date, to: Date): Promise<number>;
}

/** Story A's read port (`ProviderUsageRecordRepository.aggregateByAgent`); only the fields the alarm reads. */
export interface RunawayAgentTokenTotals {
  agentId:     string | null;
  jobId:       string | null;
  threadId:    string | null;
  totalTokens: number;
}
export interface RunawayTokenSource {
  aggregateByAgent(from: Date, to: Date, limit?: number): Promise<RunawayAgentTokenTotals[]>;
}

/** A rule breach in one evaluated window, before dedupe. */
export interface RunawayCandidate {
  rule:               RunawayRule;
  agentKey:           string;
  agentId:            string | null;
  jobId:              string | null;
  taskIndex:          number | null;
  threadId:           string | null;
  dominantWakeReason: string | null;
  turns:              number;
  emptyTurns:         number;
  threshold:          number;
  windowStart:        Date;
  windowEnd:          Date;
  /** Fleet rule only: the busiest agents in the window. */
  topAgents:          RunawayAgentWindowCounts[];
}

/** One fired incident as stored (exposed to story E via `listIncidents`). */
export interface RunawayIncident {
  id:                 string;
  rule:               RunawayRule;
  agentKey:           string;
  agentId:            string | null;
  agentLabel:         string | null;
  jobId:              string | null;
  taskIndex:          number | null;
  threadId:           string | null;
  dominantWakeReason: string | null;
  turns:              number;
  emptyTurns:         number;
  threshold:          number;
  tokensLastHour:     number;
  windowStart:        Date;
  windowEnd:          Date;
  firedAt:            Date;
  lastOverAt:         Date;
  stopOutcome:        RunawayStopOutcome | null;
  /** True when the task is stopped (by the alarm, or it had already finished). */
  parked:             boolean;
  /** True when the stop result went to the task's manager (a job parent); the stop result is the only manager notice. */
  managerNotified:    boolean;
  cardDeliveredAt:    Date | null;
  topAgents:          RunawayAgentWindowCounts[];
}

export interface NewRunawayIncident extends RunawayCandidate {
  id:             string;
  tokensLastHour: number;
  agentLabel:     string | null;
}

/** A dry-run replay hit: the incident that would have fired, and when. */
export interface RunawayReplayIncident {
  rule:               RunawayRule;
  agentKey:           string;
  agentId:            string | null;
  jobId:              string | null;
  threadId:           string | null;
  dominantWakeReason: string | null;
  turns:              number;
  emptyTurns:         number;
  threshold:          number;
  tokensLastHour:     number;
  windowStart:        string;
  firedAt:            string;
}

export interface RunawayReplayResult {
  from:        string;
  to:          string;
  stepMinutes: number;
  thresholds:  RunawayAlarmThresholdValues;
  windows:     number;
  incidents:   RunawayReplayIncident[];
}

export interface RunawayTickResult { fired: number; cardsDelivered: number; stopped: number }
