// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DecisionRecord } from '@pkg/shared/decisions';

export interface DecisionAnswerOrigin {
  id: string;
  agentId?: string | null;
  type?: 'chat' | 'graph';
}

export interface DecisionAnswerOriginQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface DecisionAnswerOriginOptions {
  actorKind?: 'human' | 'agent';
  allowHiddenPlaceholder?: boolean;
}

interface PredicateParameters {
  conversationId: string;
  mayUseHiddenPlaceholder: string;
}

/** The one custody rule used to preflight and atomically recheck answer origins. */
export class DecisionAnswerOriginPolicy {
  constructor(private readonly client: DecisionAnswerOriginQueryClient) {}

  async find(record: DecisionRecord, options: DecisionAnswerOriginOptions = {}): Promise<DecisionAnswerOrigin | null> {
    const actorKind = options.actorKind ?? record.answeredBy?.kind ?? 'human';
    const predicate = this.predicate('origin', 'decision', {
      conversationId: '$2',
      mayUseHiddenPlaceholder: `($3::text='human' AND $4::boolean)`,
    });
    const rows = await this.client.query<DecisionAnswerOrigin>(`SELECT origin.id, origin.agent_id AS "agentId", origin.type
      FROM human_decisions decision
      JOIN conversation_history origin ON origin.id=$2 OR origin.thread_id=$2
      WHERE decision.id=$1 AND decision.record->>'kind'='question' AND decision.record->>'conversationId'=$2
        AND ${ predicate }
      ORDER BY (origin.type='graph') DESC, (NOT COALESCE(origin.hidden,FALSE)) DESC,
        (origin.source IS DISTINCT FROM 'thread-placeholder') DESC, origin.last_active_at DESC NULLS LAST, origin.id DESC
      LIMIT 1`, [record.id, record.conversationId, actorKind, options.allowHiddenPlaceholder === true]);
    return rows[0] ?? null;
  }

  /** Shared candidate and custody predicate; callers choose parameters, never alternate policy. */
  predicate(originAlias: string, decisionAlias: string, parameters: PredicateParameters): string {
    const askerJob = `${ decisionAlias }.record#>>'{payload,askerJobId}'`;
    const askerTaskIndex = `${ decisionAlias }.record#>>'{payload,askerTaskIndex}'`;
    const requestedJob = `${ decisionAlias }.record#>>'{requestedBy,jobId}'`;
    const requestedTaskIndex = `${ decisionAlias }.record#>>'{requestedBy,taskIndex}'`;
    const requestingTaskAgrees = `NULLIF(${ askerJob },'') IS NOT NULL
      AND ${ askerTaskIndex } ~ '^[0-9]+$'
      AND (${ requestedJob } IS NULL OR ${ requestedJob }=${ askerJob })
      AND (${ requestedTaskIndex } IS NULL OR ${ requestedTaskIndex }=${ askerTaskIndex })`;

    // Delegated graph headers can be hidden at creation; verified task custody is the authority, not visibility.
    // Graph.ts passes meta.wsChannel as header agent_id, so task.agent_id equality is invalid; retain header id for routing.
    return `(
      (${ originAlias }.type='chat'
        AND ${ originAlias }.deleted_at IS NULL
        AND (${ originAlias }.id=${ parameters.conversationId } OR ${ originAlias }.thread_id=${ parameters.conversationId })
        AND (NOT COALESCE(${ originAlias }.hidden,FALSE) OR (
          ${ originAlias }.hidden=TRUE AND ${ originAlias }.source='thread-placeholder'
          AND ${ originAlias }.id=${ parameters.conversationId } AND ${ originAlias }.thread_id=${ parameters.conversationId }
          AND ${ parameters.mayUseHiddenPlaceholder }
          AND ${ requestingTaskAgrees }
        )))
      OR (${ originAlias }.type='graph'
        AND ${ originAlias }.deleted_at IS NULL
        AND ${ originAlias }.id=${ parameters.conversationId }
        AND ${ originAlias }.thread_id=${ parameters.conversationId }
        AND ${ requestingTaskAgrees }
        AND EXISTS (
          SELECT 1 FROM (
            SELECT current_task.job_id, current_task.task_index,
              rank() OVER (ORDER BY current_job.created_at DESC, current_task.task_index ASC) AS owner_rank,
              count(*) OVER (PARTITION BY current_job.created_at, current_task.task_index) AS owner_tie_count
            FROM agent_job_tasks current_task
            JOIN agent_jobs current_job ON current_job.job_id=current_task.job_id
            WHERE current_task.thread_id=${ decisionAlias }.record->>'conversationId'
          ) current_owner
          WHERE current_owner.owner_rank=1 AND current_owner.owner_tie_count=1
            AND current_owner.job_id=${ askerJob }
            AND current_owner.task_index::text=${ askerTaskIndex }
        )
      )
    )`;
  }
}
