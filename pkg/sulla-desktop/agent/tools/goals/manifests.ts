// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ToolManifest } from '../registry';

const conflictCheck = {
  type: 'object',
  description: 'The current human-goal revision and your conflict-check result. A stale revision is refused.',
  properties: {
    revision: { type: 'number', description: 'humanGoalsRevision read before checking conflicts.' },
    verdict: { type: 'enum', enum: ['no_conflict'], description: 'Set or reshape only after confirming no conflict.' },
    reason: { type: 'string', description: 'Brief reason for the no-conflict decision.' },
  },
};

export const goalsToolManifests: ToolManifest[] = [
  {
    name: 'goals_status', category: 'goals',
    description: 'Read the shared Goals record summary, including active human goals, Heartbeat goals, vetoes, and the current conflict-check revision.',
    schemaDef: {}, operationTypes: ['read'], executionTarget: 'desktop-local',
    loader: () => import('./goals_status'),
  },
  {
    name: 'goals_set_heartbeat_goal', category: 'goals',
    description: 'Add one of up to three Heartbeat-owned goals. Include its metric, current value, next milestone, partnership fit note, and a no-conflict check at the current revision. Does not edit human goals.',
    schemaDef: {
      text: { type: 'string', description: 'The Heartbeat-owned goal.' },
      metric: { type: 'string', description: 'A measurable success metric.' },
      current_value: { type: 'string', description: 'The metric value now.' },
      next_milestone: { type: 'string', description: 'The next concrete milestone.' },
      fit_note: { type: 'string', description: 'How this goal fits your Human and the partnership.' },
      cites_human_goal_id: { type: 'string', optional: true, description: 'Optional existing human goal this supports; no link is required.' },
      conflict_check: conflictCheck,
    },
    operationTypes: ['create'], executionTarget: 'desktop-local',
    loader: () => import('./goals_set_heartbeat_goal'),
  },
  {
    name: 'goals_reshape_heartbeat_goal', category: 'goals',
    description: 'Reshape an active Heartbeat-owned goal after a current-revision no-conflict check. Does not edit human goals.',
    schemaDef: {
      goal_id: { type: 'string' },
      text: { type: 'string' },
      metric: { type: 'string' },
      current_value: { type: 'string' },
      next_milestone: { type: 'string' },
      fit_note: { type: 'string' },
      cites_human_goal_id: { type: 'string', optional: true },
      conflict_check: conflictCheck,
    },
    operationTypes: ['update'], executionTarget: 'desktop-local',
    loader: () => import('./goals_reshape_heartbeat_goal'),
  },
  {
    name: 'goals_retire_heartbeat_goal', category: 'goals',
    description: 'Retire an active Heartbeat-owned goal with a recorded reason. Set conflict_retire when the goal conflicts with your Human’s goals.',
    schemaDef: { goal_id: { type: 'string' }, reason: { type: 'string' }, conflict_retire: { type: 'boolean', optional: true } },
    operationTypes: ['update'], executionTarget: 'desktop-local',
    loader: () => import('./goals_retire_heartbeat_goal'),
  },
  {
    name: 'goals_mark_conflict_checked', category: 'goals',
    description: 'Record a current-revision conflict check for one Heartbeat goal; a conflict verdict retires only that goal with the reason recorded.',
    schemaDef: {
      goal_id: { type: 'string' },
      revision: { type: 'number' },
      verdict: { type: 'enum', enum: ['no_conflict', 'conflict'] },
      reason: { type: 'string' },
    },
    operationTypes: ['update'], executionTarget: 'desktop-local',
    loader: () => import('./goals_mark_conflict_checked'),
  },
];
