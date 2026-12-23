// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export const GOALS_RECORD_PATH = '/mnt/sulla-files/Memory/sulla/goals/goals.json';
export const GOALS_RECORD_SCHEMA_VERSION = 1;

export type HumanGoalHorizon = 'life' | 'project';
export type HumanGoalSource = 'explicit' | 'inferred';
export type HumanGoalStatus = 'active' | 'retired';
export type HeartbeatGoalStatus = 'active' | 'retired' | 'vetoed';

export interface GoalEvidence {
  quote: string;
  conversationId: string;
  seq: string;
  at: string;
}

export interface HumanGoalHistoryEntry {
  at: string;
  action: 'set' | 'reshape' | 'retire';
  reason: string;
  by: string;
  evidenceRef?: string;
}

export interface HumanGoal {
  id: string;
  horizon: HumanGoalHorizon;
  project?: string;
  text: string;
  status: HumanGoalStatus;
  projectStatus?: string;
  nextMilestone?: string;
  source: HumanGoalSource;
  confidence: number;
  evidence: GoalEvidence[];
  retiredReason?: string;
  history: HumanGoalHistoryEntry[];
}

export interface HeartbeatGoalHistoryEntry {
  at: string;
  action: 'set' | 'reshape' | 'retire' | 'veto' | 'conflict_retire';
  reason: string;
  by: string;
  evidenceRef?: string;
}

export interface HeartbeatGoal {
  id: string;
  text: string;
  metric: string;
  currentValue: string;
  nextMilestone: string;
  fitNote: string;
  citesHumanGoalId?: string;
  status: HeartbeatGoalStatus;
  conflictCheckedAtRevision: number;
  history: HeartbeatGoalHistoryEntry[];
}

export interface VetoedHeartbeatGoal {
  id: string;
  text: string;
  normalizedText: string;
  at: string;
  reason: string;
  by: string;
}

export interface GoalsAmbiguityNote {
  at: string;
  action: 'retire' | 'veto';
  candidateCount: number;
  by: string;
}

export interface GoalsRecord {
  meta: {
    schemaVersion: number;
    humanGoalsRevision: number;
    seededAt: string | null;
    updatedAt: string;
    ambiguityNote?: GoalsAmbiguityNote;
  };
  humanGoals: HumanGoal[];
  heartbeatGoals: HeartbeatGoal[];
  vetoed: VetoedHeartbeatGoal[];
}

export class GoalsRecordFactory {
  static empty(now = new Date().toISOString()): GoalsRecord {
    return {
      meta: { schemaVersion: GOALS_RECORD_SCHEMA_VERSION, humanGoalsRevision: 0, seededAt: null, updatedAt: now },
      humanGoals: [],
      heartbeatGoals: [],
      vetoed: [],
    };
  }
}
