// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import type { DecisionRecord } from '@pkg/shared/decisions';
import { DecisionExpiryRepository, type DecisionExpiryScope } from './DecisionExpiryRepository';
import { DecisionRouteTransitionSqlBuilder, type DecisionRoutePatch, type DecisionSettlementStatus, type DecisionTransitionActor } from './DecisionRouteTransitionSqlBuilder';
import type { AgentJobTaskTarget } from '../database/models/AgentJobMessagingModel';
import type { DecisionCardHop } from '../services/DecisionCardTargetResolver';

interface DecisionQueryClient {
  query<T>(sql: string, params?: unknown[]): Promise<T[]>;
}

export class PendingDecisionRepository {
  constructor(
    private readonly client: DecisionQueryClient,
    private readonly transitions = new DecisionRouteTransitionSqlBuilder(),
    private readonly expiry = new DecisionExpiryRepository(client),
  ) {}

  async claimHolder(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, routePatch: DecisionRoutePatch): Promise<boolean> {
    const query = this.transitions.claimHolder('question', id, expectedHolderIndex, actor, routePatch);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  async advanceHolder(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, routePatch: DecisionRoutePatch,
    history: NonNullable<DecisionRecord['route']>['history'][number], deadlineNow?: number): Promise<boolean> {
    const query = this.transitions.advanceHolder('question', id, expectedHolderIndex, actor, routePatch, history, deadlineNow);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  async settleAs(id: string, expectedHolderIndex: number, actor: DecisionTransitionActor, status: DecisionSettlementStatus,
    patch: Partial<Omit<DecisionRecord, 'route'>>, history: NonNullable<DecisionRecord['route']>['history'] = []): Promise<boolean> {
    const query = this.transitions.settleAs('question', id, expectedHolderIndex, actor, status, { ...patch, status }, history);
    return (await this.client.query(query.sql, query.params)).length > 0;
  }

  async hasPendingForConversation(conversationId: string, now = Date.now()): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`SELECT id FROM human_decisions
      WHERE status IN ('pending','deferred') AND record->>'conversationId'=$1
        AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
        AND (record#>>'{payload,answerRoute}'='inbox' OR (record->>'expiresAt')::bigint>$2) LIMIT 1`, [conversationId, now]);
    return rows.length > 0;
  }

  /** Only an exact open question in the same conversation/channel can be reused. */
  async findOpenQuestion(input: Pick<DecisionRecord, 'conversationId' | 'channel' | 'title' | 'questions'>): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='question' AND record#>>'{payload,answerRoute}'='inbox'
        AND record->>'conversationId'=$1 AND record->>'channel'=$2 AND record->>'title'=$3 AND record->'questions'=$4::jsonb
        AND COALESCE(record->>'attention','') <> 'dismissed'
        AND (COALESCE(record->>'attention','active')='active' OR record->>'answerDelivery' IN ('queued','processing'))
      ORDER BY (record->>'createdAt')::bigint DESC,id DESC LIMIT 1`, [input.conversationId, input.channel, input.title, JSON.stringify(input.questions)]);
    return rows[0]?.record;
  }

  /** Latest decision emitted for one delegated task, including an answered or withdrawn one. */
  async latestBlockerForTask(jobId: string, taskIndex: number): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='question' AND record#>>'{payload,blockerDecision}'='true'
        AND record#>>'{payload,blockerJobId}'=$1 AND record#>>'{payload,blockerTaskIndex}'=$2
      ORDER BY (record->>'createdAt')::bigint DESC,id DESC LIMIT 1`, [jobId, String(taskIndex)]);
    return rows[0]?.record;
  }

  /** Exact task keys with a currently actionable blocker decision. */
  async openBlockerTaskKeys(jobIds: string[]): Promise<Set<string>> {
    if (jobIds.length === 0) return new Set();
    const rows = await this.client.query<{ job_id: string; task_index: string }>(`SELECT DISTINCT
        record#>>'{payload,blockerJobId}' AS job_id,
        record#>>'{payload,blockerTaskIndex}' AS task_index
      FROM human_decisions
      WHERE record->>'kind'='question' AND record#>>'{payload,blockerDecision}'='true'
        AND record#>>'{payload,blockerJobId}'=ANY($1::text[])
        AND status IN ('pending','deferred')
        AND COALESCE(record->>'attention','active') NOT IN ('answered','dismissed')`, [jobIds]);
    return new Set(rows.map(row => `${ row.job_id }#${ row.task_index }`));
  }

  /** Withdraw only an open blocker decision still owned by this exact task. */
  async dismissBlockerForTask(id: string, jobId: string, taskIndex: number): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions
      SET record=jsonb_set(record, '{attention}', '"dismissed"'), updated_at=NOW()
      WHERE id=$1 AND record->>'kind'='question' AND record#>>'{payload,blockerDecision}'='true'
        AND record#>>'{payload,blockerJobId}'=$2 AND record#>>'{payload,blockerTaskIndex}'=$3
        AND status IN ('pending','deferred')
        AND COALESCE(record->>'attention','active') NOT IN ('answered','dismissed')
      RETURNING record`, [id, jobId, String(taskIndex)]);
    return rows[0]?.record;
  }

  async findById(id: string): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(
      `SELECT record FROM human_decisions WHERE id=$1 LIMIT 1`, [id],
    );
    return rows[0]?.record;
  }

  /**
   * Files publish decisions for one file that a newer request replaces: open ones, and approved
   * ones whose publish failed (their Files request is still pending and must never apply later).
   */
  async openPublishApprovalsForFile(fileId: string): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE (status IN ('pending', 'deferred') OR (status = 'approved' AND record#>>'{payload,publishApprovalStatus}' = 'failed'))
        AND record->>'kind'='approval'
        AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
        AND record#>>'{payload,fileId}'=$1
      ORDER BY (record->>'createdAt')::bigint ASC,id ASC`, [fileId]);
    return rows.map(row => row.record);
  }

  /**
   * Publish decisions whose Files action is still owed after a restart. Only records written by
   * the publish-approval flow qualify (they carry publishApprovalStatus); older history is left alone.
   */
  async publishApprovalsToApply(limit: number): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='approval' AND ((NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
        AND record#>>'{payload,publishApprovalStatus}' IS NOT NULL
        AND ((status = 'approved' AND (record#>>'{payload,publishApprovalStatus}' = 'pending'
              OR (record#>>'{payload,publishApprovalStatus}' = 'failed' AND record#>>'{payload,publishOutcome,retryable}' = 'true')))
          OR (status IN ('denied', 'expired') AND record#>>'{payload,filesRejectedAt}' IS NULL)))
        OR (status = 'approved' AND record#>>'{answeredBy,kind}' = 'human' AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(record#>'{payload,publishBatch,items}') item
          WHERE record#>'{payload,publishBatch,results}'->(item->>'fileId') IS NULL)))
      ORDER BY (record->>'createdAt')::bigint ASC, id ASC LIMIT $1`, [limit]);
    return rows.map(row => row.record);
  }

  /** The newest publish request for the same file created after this one, if any. */
  async newerPublishApprovalForFile(fileId: string, createdAt: number, excludeId: string): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='approval' AND NULLIF(record#>>'{payload,filesPublishRequestId}', '') IS NOT NULL
        AND record#>>'{payload,fileId}'=$1 AND id <> $3 AND (record->>'createdAt')::bigint > $2
      ORDER BY (record->>'createdAt')::bigint DESC, id DESC LIMIT 1`, [fileId, createdAt, excludeId]);
    return rows[0]?.record;
  }

  async openRoutedQuestions(): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='question' AND record#>>'{route,authority}'='any'
        AND status IN ('pending','deferred') AND COALESCE(record->>'attention','active')='active'
      ORDER BY (record->>'createdAt')::bigint ASC`);
    return rows.map(row => row.record);
  }

  /** Recover the human-settlement/send crash window for routed questions. */
  async answeredRoutedQuestionsWithoutDelivery(): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'kind'='question' AND status='answered' AND record->>'answerDelivery' IS NULL
        AND record ? 'route'
      ORDER BY (record->>'createdAt')::bigint ASC`);
    return rows.map(row => row.record);
  }

  async ancestry(conversationId: string): Promise<string[]> {
    const rows = await this.client.query<{ id: string }>(`WITH RECURSIVE ancestors(id) AS (
      SELECT $1::text UNION SELECT job.parent_thread_id
      FROM ancestors child
      JOIN agent_job_tasks task ON task.thread_id = child.id AND task.thread_id IS NOT NULL
      JOIN agent_jobs job ON job.job_id = task.job_id
      WHERE job.parent_thread_id IS NOT NULL
    ) SELECT id FROM ancestors`, [conversationId]);
    return rows.map(row => row.id);
  }

  /** One ancestry step for card placement: whether this delegated thread has its own visible tab, and its parent chat. */
  async cardHop(threadId: string): Promise<DecisionCardHop | null> {
    const rows = await this.client.query<DecisionCardHop>(`WITH candidate_tasks AS MATERIALIZED (
        SELECT job_id, task_index, visibility FROM agent_job_tasks
        WHERE thread_id = $1 AND thread_id IS NOT NULL
      )
      SELECT j.parent_thread_id AS "parentThreadId", j.parent_channel AS "parentChannel",
        (j.visibility = 'tab' OR candidate.visibility = 'tab' OR COALESCE(((j.tasks -> candidate.task_index)->>'promotedToTab')::boolean, FALSE)) AS visible
      FROM candidate_tasks candidate JOIN agent_jobs j ON j.job_id = candidate.job_id
      ORDER BY j.created_at DESC, candidate.task_index ASC LIMIT 1`, [threadId]);
    return rows[0] ?? null;
  }

  async taskForThread(threadId: string): Promise<AgentJobTaskTarget | null> {
    const rows = await this.client.query<AgentJobTaskTarget>(`WITH candidate_tasks AS MATERIALIZED (
        SELECT job_id, task_index, thread_id, label, agent_id FROM agent_job_tasks
        WHERE thread_id = $1 AND thread_id IS NOT NULL
      )
      SELECT j.job_id AS "jobId", j.status AS "jobStatus", candidate.task_index AS "taskIndex",
        (j.tasks -> candidate.task_index)->>'status' AS "taskStatus", candidate.thread_id AS "threadId",
        j.parent_channel AS "parentChannel", j.parent_thread_id AS "parentThreadId",
        j.parent_job_id AS "parentJobId", (j.tasks -> candidate.task_index)->>'spawnMode' AS "spawnMode",
        candidate.label AS label, candidate.agent_id AS "agentId"
      FROM candidate_tasks candidate JOIN agent_jobs j ON j.job_id = candidate.job_id
      ORDER BY j.created_at DESC, candidate.task_index ASC LIMIT 1`, [threadId]);
    return rows[0] ? { ...rows[0], taskIndex: Number(rows[0].taskIndex) } : null;
  }

  async expireOpenDecisions(sessionId: string, now: number, scope?: DecisionExpiryScope): Promise<DecisionRecord[]> {
    return this.expiry.expireOpenDecisions(sessionId, now, scope);
  }

  /** Snapshot proven links for existing records before normal job retention removes them. */
  async preserveAncestry(conversationId: string): Promise<void> {
    await this.client.query(`WITH RECURSIVE family(id,path) AS (
      SELECT $1::text, ARRAY[$1::text] UNION ALL
      SELECT task.thread_id,parent.path || task.thread_id FROM agent_jobs job JOIN family parent ON job.parent_thread_id=parent.id
      JOIN agent_job_tasks task ON task.job_id=job.job_id
      WHERE task.thread_id IS NOT NULL AND NOT task.thread_id=ANY(parent.path)
    ) UPDATE human_decisions decision SET record=jsonb_set(record,'{relatedConversationIds}',COALESCE(record->'relatedConversationIds','[]'::jsonb) || to_jsonb(family.path))
      FROM family WHERE decision.record->>'conversationId'=family.id AND NOT COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1`, [conversationId]);
  }

  async findConversation(conversationId: string): Promise<{ id: string } | null> {
    const rows = await this.client.query<{ id: string }>(`SELECT id FROM conversation_history WHERE (thread_id=$1 OR id=$1) AND deleted_at IS NULL LIMIT 1`, [conversationId]);
    return rows[0] ?? null;
  }

  async pendingAnswerTargets(): Promise<{ channel: string; threadId: string }[]> {
    return this.client.query(`SELECT DISTINCT receiver_channel AS channel,receiver_thread_id AS "threadId" FROM agent_inbox_messages
      WHERE kind IN ('human','decision') AND message_id LIKE 'decision-answer:%' AND delivered_at IS NULL AND receiver_thread_id IS NOT NULL`);
  }

  async startAnswers(inputs: { id: string; attempt: string }[], conversationId: string): Promise<string[]> {
    const rows = await this.client.query<{ id: string }>(`WITH inputs AS (SELECT * FROM unnest($1::text[],$2::text[]) AS value(id,attempt)), started AS (
      UPDATE agent_inbox_messages inbox SET ids=jsonb_set(ids,'{decisionDelivery}','"processing"') FROM inputs
      WHERE inbox.message_id=inputs.id AND ids->>'answerAttempt'=inputs.attempt AND receiver_thread_id=$3
        AND kind IN ('human','decision') AND delivered_at IS NULL AND COALESCE(ids->>'decisionDelivery','queued')='queued'
        AND (inbox.kind<>'human' OR (
          NOT EXISTS (SELECT 1 FROM agent_job_tasks task JOIN agent_jobs job ON job.job_id=task.job_id
            WHERE task.thread_id=inbox.receiver_thread_id
              AND (job.status NOT IN ('running','parked','completed') OR task.task_status NOT IN ('running','parked','completed')))
          AND NOT EXISTS (SELECT 1 FROM human_decisions decision
            WHERE ('decision-answer:' || decision.id)=inbox.message_id AND NULLIF(decision.record#>>'{payload,askerJobId}','') IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM agent_job_tasks task JOIN agent_jobs job ON job.job_id=task.job_id
                WHERE task.thread_id=inbox.receiver_thread_id AND task.job_id=decision.record#>>'{payload,askerJobId}'
                  AND (NULLIF(decision.record#>>'{payload,askerTaskIndex}','') IS NULL OR task.task_index::text=decision.record#>>'{payload,askerTaskIndex}')
                  AND ((job.status IN ('running','parked') AND task.task_status IN ('running','parked'))
                    OR (job.status IN ('running','parked','completed') AND task.task_status='completed'))))
        )) RETURNING message_id
    ) UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"processing"'),updated_at=NOW()
      WHERE ('decision-answer:' || id) IN (SELECT message_id FROM started) RETURNING ('decision-answer:' || id) AS id`, [inputs.map(input => input.id), inputs.map(input => input.attempt), conversationId]);
    return rows.map(row => row.id);
  }

  /** A completed turn confirms delivery. Failed/abandoned turns never automatically replay effects. */
  async finishAnswers(inputs: { id: string; attempt: string }[], conversationId: string, completed: boolean): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH inputs AS (SELECT * FROM unnest($1::text[],$2::text[]) AS value(id,attempt)), finished AS (
      UPDATE agent_inbox_messages inbox SET delivered_at=NOW(),lease_owner=NULL,lease_expires_at=NULL FROM inputs
      WHERE message_id=inputs.id AND ids->>'answerAttempt'=inputs.attempt AND receiver_thread_id=$3 AND kind IN ('human','decision')
        AND delivered_at IS NULL AND ids->>'decisionDelivery'='processing' RETURNING message_id
    ) UPDATE human_decisions SET record=record || jsonb_build_object('answerDelivery',$4::text,'attention',$5::text),updated_at=NOW()
      WHERE ('decision-answer:' || id) IN (SELECT message_id FROM finished) AND record->>'conversationId'=$3 RETURNING record`,
    [inputs.map(input => input.id), inputs.map(input => input.attempt), conversationId, completed ? 'delivered' : 'interrupted', completed ? 'answered' : 'active']);
    return rows.map(row => row.record);
  }

  async recoverInterruptedAnswers(locallyOwnedThreads: string[] = []): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH interrupted AS (
      UPDATE agent_inbox_messages SET delivered_at=NOW(),lease_owner=NULL,lease_expires_at=NULL
      WHERE kind IN ('human','decision') AND message_id LIKE 'decision-answer:%' AND delivered_at IS NULL
        AND NOT (receiver_thread_id=ANY($1::text[])) AND ids->>'decisionDelivery'='processing' AND (lease_expires_at IS NULL OR lease_expires_at < NOW()) RETURNING message_id
    ) UPDATE human_decisions SET record=record || '{"answerDelivery":"interrupted","attention":"active"}'::jsonb,updated_at=NOW()
      WHERE ('decision-answer:' || id) IN (SELECT message_id FROM interrupted) RETURNING record`, [locallyOwnedThreads]);
    return rows.map(row => row.record);
  }

  /** Exact conversation plus its durably recorded delegated threads, never title matching. */
  async listForConversation(conversationId: string, before?: { at: number; id: string }, limit = 100): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH RECURSIVE threads(id) AS (
      SELECT $1::text UNION
      SELECT task.thread_id FROM agent_jobs job JOIN threads parent ON job.parent_thread_id = parent.id
      JOIN agent_job_tasks task ON task.job_id=job.job_id WHERE task.thread_id IS NOT NULL
    ), scoped AS (
      SELECT id,record, (status NOT IN ('answered','approved','denied') AND COALESCE(record->>'attention','') NOT IN ('dismissed','answered') AND
        ((record->>'kind'='question' AND (record->>'attention'='active' OR status IN ('pending','deferred'))) OR
         (record->>'kind'='approval' AND status IN ('pending','deferred') AND (record->>'expiresAt')::bigint > $5))) AS active
      FROM human_decisions WHERE record->>'conversationId' IN (SELECT id FROM threads) OR COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1
    ), past AS (
      SELECT id,record FROM scoped WHERE NOT COALESCE(active,false)
        AND ($2::bigint IS NULL OR ((record->>'createdAt')::bigint,id) < ($2::bigint,$3::text))
      ORDER BY (record->>'createdAt')::bigint DESC,id DESC LIMIT $4
    ) SELECT record FROM scoped WHERE active AND $2::bigint IS NULL UNION ALL SELECT record FROM past`,
    [conversationId, before?.at ?? null, before?.id ?? '', Math.min(200, Math.max(1, limit)), Date.now()]);
    return rows.map(row => row.record);
  }

  /** Transcript history can outlive the drawer's first page. Only read cards owned by this thread. */
  async listTranscriptDecisions(conversationId: string, ids: string[]): Promise<DecisionRecord[]> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE id=ANY($2::text[]) AND (record->>'conversationId'=$1 OR COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1)`, [conversationId, ids]);
    return rows.map(row => row.record);
  }

  /** Bounded history for the root transcript: only durable descendants, never a chat-wide inbox dump. */
  async listDescendantTranscriptHistory(conversationId: string, limit = 1_000): Promise<DecisionRecord[]> {
    const boundedLimit = Math.max(1, Math.min(1_000, Math.trunc(limit) || 1));
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE record->>'conversationId'<>$1
        AND COALESCE(record->'relatedConversationIds','[]'::jsonb) ? $1
        AND record->>'kind' IN ('approval','question')
        AND NULLIF(record#>>'{payload,filesPublishRequestId}','') IS NULL
        AND NOT (
          status NOT IN ('answered','approved','denied')
          AND COALESCE(record->>'attention','') NOT IN ('dismissed','answered')
          AND ((record->>'kind'='question' AND (record->>'attention'='active' OR status IN ('pending','deferred')))
            OR (record->>'kind'='approval' AND status IN ('pending','deferred') AND (record->>'expiresAt')::bigint>$3))
        )
      ORDER BY (record->>'createdAt')::bigint DESC,id DESC LIMIT $2`, [conversationId, boundedLimit, Date.now()]);
    return rows.map(row => row.record);
  }

  async dismiss(id: string, conversationId: string): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions
      SET record = jsonb_set(record, '{attention}', '"dismissed"'), updated_at = NOW()
      WHERE id=$1 AND record->>'conversationId'=$2
        AND status NOT IN ('answered','approved','denied') AND COALESCE(record->>'attention','') <> 'answered'
      RETURNING record`, [id, conversationId]);
    return rows[0]?.record;
  }

  /** The answer, exact-thread transcript entry, and durable inbox message commit together. */
  async queueLateAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[], body: string, options: { retainOnly?: boolean } = {}): Promise<DecisionRecord | undefined> {
    const messageId = `decision-answer:${ record.id }`;
    const transcriptMessageId = `user_${ messageId }`;
    const transcriptRowId = `${ record.conversationId }:${ transcriptMessageId }`;
    const attempt = randomUUID();
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const humanAnswer = actor.kind === 'human';
    const delivery = humanAnswer && options.retainOnly ? 'unavailable' : 'queued';
    const decisionDelivery = delivery === 'unavailable' ? 'retained' : 'queued';
    const history = [{
      threadId: actor.kind === 'agent' ? actor.threadId : record.route?.chain.at(-1)?.threadId ?? record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human',
      action: 'answered', at: Date.now(),
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}),
    }];
    const expectedHolder = actor.kind === 'agent' ? record.route?.holderIndex ?? null : null;
    const rows = await this.client.query<{ record: DecisionRecord }>(`WITH chosen AS (
      UPDATE human_decisions SET status='answered',record=record || jsonb_build_object('status','answered','attention','answered','answerDelivery',$14::text,'answers',$3::jsonb,'answerAttempt',$7::text,'answeredBy',$8::jsonb) ||
        CASE WHEN record ? 'route' THEN jsonb_build_object('route', CASE WHEN status='answered' THEN record->'route' ELSE
          COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $12::jsonb) END) ELSE '{}'::jsonb END, updated_at=NOW()
      WHERE id=$1 AND record->>'kind'='question' AND record->>'conversationId'=$2
        AND ($10::text<>'human' OR EXISTS (SELECT 1 FROM conversation_history origin
          WHERE origin.type='chat' AND (origin.id=$2 OR origin.thread_id=$2) AND origin.deleted_at IS NULL))
        AND (status='expired' OR (status IN ('pending','deferred') AND record#>>'{payload,answerRoute}'='inbox')
          OR (status='answered' AND record->>'answerDelivery' IS NULL AND record->'answeredBy'=$8::jsonb AND record->'answers'=$3::jsonb)
          -- One human retry of an answered row whose delivery was recovered as interrupted; this update moves
          -- attention to answered and delivery to queued, so a concurrent second retry no longer matches.
          OR (status='answered' AND record->>'answerDelivery'='interrupted' AND record->>'attention'='active' AND $8::jsonb->>'kind'='human'))
        AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
        AND ($8::jsonb->>'kind'='human' OR ($11::integer IS NOT NULL AND record#>>'{route,authority}'='any'
          AND (record#>>'{route,holderIndex}')::integer=$11 AND record#>>ARRAY['route','chain',$11::text,'threadId']=$13))
        AND COALESCE(record#>>'{payload,lateAnswerDelivered}','false') <> 'true'
      RETURNING record
    ), queued AS (
      INSERT INTO agent_inbox_messages(message_id,receiver_channel,receiver_thread_id,sender,kind,body,ids,receiver_agent_id,delivered_at)
      SELECT $4,record->>'channel',record->>'conversationId',$9,$10,$5,$6::jsonb,
        (SELECT agent_id FROM conversation_history WHERE (thread_id=$2 OR id=$2) AND deleted_at IS NULL AND NULLIF(agent_id,'') IS NOT NULL
          ORDER BY CASE WHEN thread_id=$2 THEN 0 ELSE 1 END,last_active_at DESC NULLS LAST,id DESC LIMIT 1),
        CASE WHEN $14='unavailable' THEN NOW() ELSE NULL END
      FROM chosen
      ON CONFLICT(message_id) DO UPDATE SET sender=EXCLUDED.sender,kind=EXCLUDED.kind,body=EXCLUDED.body,ids=EXCLUDED.ids,receiver_agent_id=EXCLUDED.receiver_agent_id,delivered_at=EXCLUDED.delivered_at,lease_owner=NULL,lease_expires_at=NULL RETURNING message_id
    ), transcript AS (
      INSERT INTO conversation_messages(id,conversation_id,role,content,kind,position,payload,created_at,updated_at)
      SELECT $15,origin.id,'user',$5,'user',
        COALESCE((SELECT MAX(position)+1 FROM conversation_messages WHERE conversation_id=origin.id),0),
        jsonb_build_object('id',$16,'kind','user','text',$5,'createdAt',(EXTRACT(EPOCH FROM NOW())*1000)::bigint),NOW(),NOW()
      FROM chosen
      JOIN LATERAL (SELECT h.id FROM conversation_history h WHERE h.type='chat' AND (h.id=$2 OR h.thread_id=$2) AND h.deleted_at IS NULL
        ORDER BY (h.type='chat') DESC,(h.source IS DISTINCT FROM 'thread-placeholder') DESC,h.last_active_at DESC NULLS LAST LIMIT 1) origin ON TRUE
      WHERE $10='human'
      ON CONFLICT(id) DO NOTHING
      RETURNING id,conversation_id
    ), refreshed AS (
      UPDATE conversation_history h SET
        message_count=h.message_count + 1,
        last_message_preview=COALESCE(NULLIF(LEFT($5,200),''),h.last_message_preview),last_active_at=GREATEST(h.last_active_at,NOW())
      FROM transcript WHERE h.id=transcript.conversation_id RETURNING h.id
    ) SELECT chosen.record FROM chosen
      CROSS JOIN (SELECT count(*) FROM queued) queuedReceipt
      LEFT JOIN (SELECT count(*) FROM transcript) transcriptReceipt ON TRUE
      LEFT JOIN (SELECT count(*) FROM refreshed) headerReceipt ON TRUE`, [record.id, record.conversationId, JSON.stringify(answers), messageId, body, JSON.stringify({ messageId, threadId: record.conversationId, answerAttempt: attempt, decisionDelivery }), attempt, JSON.stringify(actor), humanAnswer ? 'you' : 'system:decision', humanAnswer ? 'human' : 'decision', expectedHolder, JSON.stringify(history), actor.kind === 'agent' ? actor.threadId : '', delivery, transcriptRowId, transcriptMessageId]);
    return rows[0]?.record;
  }

  async markQuestionAnswerUnavailable(id: string, attempt?: string, conversationId?: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`WITH unavailable AS (
      UPDATE agent_inbox_messages SET delivered_at=COALESCE(delivered_at,NOW()),ids=jsonb_set(ids,'{decisionDelivery}','"retained"'),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id='decision-answer:' || $1 AND kind='human' AND delivered_at IS NULL
        AND COALESCE(ids->>'decisionDelivery','queued')='queued'
        AND ($2::text IS NULL OR ids->>'answerAttempt'=$2)
        AND ($3::text IS NULL OR receiver_thread_id=$3) RETURNING message_id
    ) UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"unavailable"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued'
        AND ('decision-answer:' || id) IN (SELECT message_id FROM unavailable) RETURNING id`, [id, attempt ?? null, conversationId ?? null]);
    return rows.length > 0;
  }

  async markQuestionAnswerDelivered(id: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`WITH delivered AS (
      UPDATE agent_inbox_messages SET delivered_at=COALESCE(delivered_at,NOW()),lease_owner=NULL,lease_expires_at=NULL
      WHERE message_id='decision-answer:' || $1 AND kind IN ('human','decision') RETURNING message_id
    ) UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"delivered"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued' RETURNING id`, [id]);
    return rows.length > 0;
  }

  /** A job answer is saved before the mailbox is touched, so a stopped asker never loses the decision. */
  async recordJobAnswer(record: DecisionRecord, answers: { question: string; selected: string[] }[]): Promise<DecisionRecord | undefined> {
    const actor = record.answeredBy ?? { kind: 'human' as const };
    const history = [{ threadId: actor.kind === 'agent' ? actor.threadId : record.route?.chain.at(-1)?.threadId ?? record.conversationId,
      agentId: actor.kind === 'agent' ? actor.agentId ?? 'agent' : 'human', action: 'answered', at: Date.now(),
      ...(actor.kind === 'agent' && actor.note ? { note: actor.note.slice(0, 500) } : {}) }];
    const expectedHolder = actor.kind === 'agent' ? record.route?.holderIndex ?? null : null;
    const rows = await this.client.query<{ record: DecisionRecord }>(`UPDATE human_decisions SET status='answered',
      record=record || jsonb_build_object('status','answered','attention','answered','answerDelivery','queued','answers',$2::jsonb,'answeredBy',$3::jsonb) ||
        CASE WHEN record ? 'route' AND status <> 'answered' THEN jsonb_build_object('route',
          COALESCE(record->'route','{}'::jsonb) || jsonb_build_object('history', COALESCE(record#>'{route,history}','[]'::jsonb) || $6::jsonb)) ELSE '{}'::jsonb END,updated_at=NOW()
      WHERE id=$1 AND record->>'kind'='question' AND record->>'conversationId'=$4
        AND (status='expired' OR (status IN ('pending','deferred') AND record#>>'{payload,answerRoute}'='inbox')
          OR (status='answered' AND record->>'answerDelivery' IS NULL AND record->'answeredBy'=$3::jsonb AND record->'answers'=$2::jsonb))
        AND (status='answered' OR COALESCE(record->>'attention','') NOT IN ('answered','dismissed'))
        AND ($3::jsonb->>'kind'='human' OR ($5::integer IS NOT NULL AND record#>>'{route,authority}'='any'
          AND (record#>>'{route,holderIndex}')::integer=$5 AND record#>>ARRAY['route','chain',$5::text,'threadId']=$7)) RETURNING record`,
    [record.id, JSON.stringify(answers), JSON.stringify(actor), record.conversationId, expectedHolder, JSON.stringify(history), actor.kind === 'agent' ? actor.threadId : '']);
    return rows[0]?.record;
  }

  async markJobAnswerUnavailable(id: string): Promise<void> {
    await this.client.query(`UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"unavailable"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued'`, [id]);
  }

  async markJobAnswerDelivered(id: string): Promise<boolean> {
    const rows = await this.client.query<{ id: string }>(`UPDATE human_decisions SET record=jsonb_set(record,'{answerDelivery}','"delivered"'),updated_at=NOW()
      WHERE id=$1 AND status='answered' AND record->>'answerDelivery'='queued' RETURNING id`, [id]);
    return rows.length > 0;
  }

  /** Files publish approvals outlive the app session that created them; every other approval is session-bound. */
  async findApproval(sessionId: string, key: string, value: string, now: number): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE status IN ('pending', 'deferred') AND (session_id=$1 OR $2='filesPublishRequestId') AND record->>'kind'='approval'
        AND record->'payload'->>$2=$3 AND (record->>'expiresAt')::bigint>$4
      ORDER BY updated_at DESC LIMIT 1`, [sessionId, key, value, now]);
    return rows[0]?.record;
  }

  /** Find a prior approval outcome from this Desktop session for an explicit retry. */
  async findApprovalOutcome(sessionId: string, key: string, value: string): Promise<DecisionRecord | undefined> {
    const rows = await this.client.query<{ record: DecisionRecord }>(`SELECT record FROM human_decisions
      WHERE session_id=$1 AND record->>'kind'='approval' AND record->'payload'->>$2=$3
      ORDER BY updated_at DESC LIMIT 1`, [sessionId, key, value]);
    return rows[0]?.record;
  }
}
