// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { PostgresConnection } from '@sulla/foundation/postgres';
import { afterAll,afterEach,beforeAll,describe,expect,it,vi } from 'vitest';
import { PostgresAgentInboxRepository } from '../../../app/Repositories/PostgresAgentInboxRepository';
import { AgentParentLifecycleWakePolicy } from '../../../app/Services/AgentParentLifecycleWakePolicy';
import { saveThreadStateWith } from '../../../database/models/ConversationThreadStore';
import { up as createAgentInboxMigration } from '../../../database/migrations/0150_create_agent_inbox';
import { up as addOrgInboxKindMigration } from '../../../database/migrations/0161_add_org_agent_inbox_kind';
import { up as createConsumedInputsMigration } from '../../../database/migrations/0190_create_consumed_input_registry';
import { AgentInbox, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxScheduler, type AgentInboxTarget } from '../../../services/AgentInbox';
import { TestDatabase } from '../../Support/TestDatabase';

const database=new TestDatabase();
const suite=TestDatabase.available()?describe:describe.skip;
let connection: PostgresConnection;

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

async function serviceForInbox(repository: AgentInboxRepository, receipt: 'accepted' | 'deferred', inputs: Array<Record<string, any>>) {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  vi.spyOn(GraphRegistry, 'get').mockReturnValue(null);
  const { HeartbeatThreadIdentity } = await import('../../../services/HeartbeatThreadIdentity');
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
  service.heartbeatThreadIdentityInstance = new HeartbeatThreadIdentity();
  service.canWakeParentLifecycleNotice = async() => true;
  service.hasActiveRun = () => false;
  service.inboxThread = () => undefined;
  service.dispatchToAgent = vi.fn(async(...args: any[]) => {
    const metadata = args[7] as Record<string, any>;
    inputs.push(metadata);
    return receipt;
  });
  service.agentInbox = new AgentInbox(repository, {
    isRunning: () => false,
    wake: (target: AgentInboxTarget, batch: string, entries: AgentInboxEntry[], context?: { runGuardReserved: boolean }) =>
      service.wakeInbox(target, batch, entries, context),
  });
  return service;
}

function onlyPendingTarget(repository: AgentInboxRepository, target: AgentInboxTarget): AgentInboxRepository {
  const scoped = Object.create(repository) as AgentInboxRepository;
  scoped.pendingTargets = async() => [target];
  return scoped;
}

suite('PostgresAgentInboxRepository',()=>{
  let repository:PostgresAgentInboxRepository;
  beforeAll(async()=>{
    await database.initialize();
    connection=new PostgresConnection({query:async(text:string,values?:readonly unknown[])=>({rows:await database.query(text,[...(values??[])]),rowCount:0})} as any);
    repository=new PostgresAgentInboxRepository(connection);
  });
  afterAll(async()=>database.dispose());
  afterEach(()=>vi.restoreAllMocks());
  it('leases each pending message to only one of two concurrent consumers',async()=>{ // risk: duplicate agent turns across processes
    const target={channel:'researcher',threadId:'parked-thread',agentId:'researcher'};
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'one turn only',ids:{messageId:`lease-${Date.now()}`}}});
    const [first,second]=await Promise.all([repository.claim(target,'consumer-a'),repository.claim(target,'consumer-b')]);
    expect(first.entries.length+second.entries.length).toBe(1);
    expect([first.entries.length,second.entries.length].sort()).toEqual([0,1]);
    expect([...first.entries,...second.entries][0].queuedAtMs).toBeGreaterThan(0);
  });
  // Story: A claimed inbox message is never delivered twice; its claim does not expire while the turn runs.
  // Asked: 2026-12-23 · Source: Remove-the-band-aids brief, Phase 3 (Memory/sulla/remove-bandaids/BRIEF.md)
  // Catches: the claim query treating an old lease timestamp as expired and handing a running turn's message to a second consumer
  it('keeps an owned row claimed with no expiry so a second consumer can never take it mid-turn',async()=>{
    const target={channel:'researcher',threadId:'long-turn-thread',agentId:'researcher'};
    const messageId=`held-${Date.now()}`;
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'long turn',ids:{messageId}}});
    const first=await repository.claim(target,'live-main-process');
    expect(first.entries).toHaveLength(1);
    expect((await database.query(`SELECT lease_owner,lease_expires_at FROM agent_inbox_messages WHERE message_id=$1`,[messageId]))[0]).toMatchObject({lease_owner:'live-main-process',lease_expires_at:null});
    await database.query(`UPDATE agent_inbox_messages SET lease_expires_at=now()-interval '1 hour' WHERE message_id=$1`,[messageId]);
    expect((await repository.claim(target,'stale-reclaimer')).entries).toHaveLength(0);
    expect(await repository.hasPending?.(target)).toBe(false);
    await repository.release(first);
  });
  // Story: A claim left by a crashed process is released on next start and the message is delivered.
  // Asked: 2026-12-23 · Source: Remove-the-band-aids brief, Phase 3 (Memory/sulla/remove-bandaids/BRIEF.md)
  // Catches: releaseAllClaims missing a stranded row, or freeing a row that was already delivered
  it('releases every undelivered claim left by a previous process in one call and leaves delivered rows alone',async()=>{
    const target={channel:'researcher',threadId:`crash-thread-${Date.now()}`,agentId:'researcher'};
    const stuckId=`stuck-${Date.now()}`;const doneId=`done-${Date.now()}`;
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'stuck',ids:{messageId:stuckId}}});
    const stuck=await repository.claim(target,'crashed-process');
    expect(stuck.entries.map(e=>e.envelope.ids.messageId)).toEqual([stuckId]);
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'done',ids:{messageId:doneId}}});
    const done=await repository.claim(target,'finished-process');
    await repository.acknowledge(done);
    await database.query(`UPDATE agent_inbox_messages SET lease_owner='old-owner' WHERE message_id=$1`,[doneId]);
    expect((await repository.claim(target,'new-process')).entries).toHaveLength(0);

    await repository.releaseAllClaims();

    const rows=await database.query(`SELECT message_id,lease_owner,delivered_at FROM agent_inbox_messages WHERE message_id=ANY($1::text[])`,[[stuckId,doneId]]);
    expect(rows.find((r:any)=>r.message_id===stuckId)).toMatchObject({lease_owner:null,delivered_at:null});
    expect(rows.find((r:any)=>r.message_id===doneId)!.delivered_at).not.toBeNull();
    expect((await repository.claim(target,'new-process')).entries.map(e=>e.envelope.ids.messageId)).toEqual([stuckId]);
  });
  it('acknowledges only the exact provider-consumed IDs even while their original lease is held',async()=>{ // risk: duplicate peer delivery after an active-run steer
    const target={channel:'researcher',threadId:'active-steer-thread',agentId:'researcher'};
    const consumedId=`consumed-${Date.now()}`;
    const pendingId=`pending-${Date.now()}`;
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'consumed',ids:{messageId:consumedId}}});
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'still pending',ids:{messageId:pendingId}}});
    const lease=await repository.claim(target,'original-flush');
    expect(lease.entries.map(entry=>entry.envelope.ids.messageId)).toEqual([consumedId,pendingId]);

    await repository.acknowledgeIds(target,[consumedId]);

    expect((await database.query(`SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1`,[consumedId]))[0].delivered_at).not.toBeNull();
    expect((await database.query(`SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1`,[pendingId]))[0].delivered_at).toBeNull();
    await repository.release(lease);
    expect((await repository.claim(target,'fallback-turn')).entries.map(entry=>entry.envelope.ids.messageId)).toEqual([pendingId]);
  });

  it('replays an unacknowledged inbox entry with the same graph input producer id after a service restart',async()=>{ // risk: a persisted inbox response followed by a crash before acknowledgement must not become a second logical input
    const target={channel:'researcher',threadId:`producer-replay-thread-${Date.now()}`,agentId:'researcher'};
    const messageId=`producer-replay-${Date.now()}`;
    const entry:AgentInboxEntry={target,envelope:{from:'peer',kind:'peer',body:'resume this work',ids:{messageId}}};
    const producerId=`agent-inbox:${messageId}`;
    const inputs:Array<Record<string,any>>=[];
    const scopedRepository=onlyPendingTarget(repository,target);
    const first=await serviceForInbox(scopedRepository,'deferred',inputs);

    expect(await first.agentInbox.receive(entry)).toBe('queued');
    expect(inputs).toHaveLength(1);
    expect(inputs[0].inputProducerId).toBe(producerId);
    expect((await database.query(`SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1`,[messageId]))[0].delivered_at).toBeNull();

    const restarted=await serviceForInbox(scopedRepository,'accepted',inputs);
    expect(await restarted.agentInbox.replayPending()).toBe(1);

    expect(inputs.map(input=>input.inputProducerId)).toEqual([producerId,producerId]);
    expect((await database.query(`SELECT delivered_at FROM agent_inbox_messages WHERE message_id=$1`,[messageId]))[0].delivered_at).not.toBeNull();
  });

  it('dispatches each durable row in a replayed batch with its own producer identity',async()=>{ // risk: batching inbox rows must not collapse distinct durable messages into one graph turn
    const target={channel:'researcher',threadId:`producer-batch-thread-${Date.now()}`,agentId:'researcher'};
    const messageIds=[`producer-batch-a-${Date.now()}`,`producer-batch-b-${Date.now()}`];
    for(const messageId of messageIds)await repository.enqueue({target,envelope:{from:'peer',kind:'peer',body:`message ${messageId}`,ids:{messageId}}});
    const inputs:Array<Record<string,any>>=[];
    const service=await serviceForInbox(onlyPendingTarget(repository,target),'accepted',inputs);

    expect(await service.agentInbox.replayPending()).toBe(2);

    expect(inputs.map(input=>input.inputProducerId)).toEqual(messageIds.map(messageId=>`agent-inbox:${messageId}`));
    expect(inputs.map(input=>input.inboxMessageIds)).toEqual(messageIds.map(messageId=>[messageId]));
  });

  it('upserts replayed recovery inputs from reconstructed services once the transcript producer column is available',async()=>{ // risk: C's writer must collapse repeated completion delivery to one parent-visible result row
    const columns=await database.query(`SELECT 1 FROM information_schema.columns WHERE table_name='conversation_messages' AND column_name='producer_id'`);
    expect(columns).toHaveLength(1); // Story C owns the migration and writer.
    const { AgentCompletionInboxService } = await import('../../../app/Services/AgentCompletionInboxService');
    const { AgentCompletionRecoveryService } = await import('../../../app/Services/AgentCompletionRecoveryService');
    const { CompletionFormatter } = await import('../../../app/Services/CompletionFormatter');
    const { CompletionIdleDispatcher } = await import('../../../app/Services/CompletionIdleDispatcher');
    const { DelegatedCompletionHandoff } = await import('../../../app/Services/DelegatedCompletionHandoff');
    const { injectSteer } = await import('../../../utils/steerChannel');
    const threadId=`producer-row-${Date.now()}`;
    const producerId='completion:job-producer-row:0';
    const accepted={label:'worker',status:'completed',output:'replayed result',threadId:'child-thread'};
    const job={jobId:'job-producer-row',status:'running',createdAt:1,finishedAt:null,taskCount:1,
      tasks:[{status:'running',returnedAt:10,acceptedResult:accepted}],results:[],parentChannel:'parent',parentThreadId:threadId};
    const source={getPendingCompletions:async()=>[job]};
    const state={messages:[] as any[],metadata:{delegatedRunActive:true}};
    let messageId=0;
    for(let delivery=0;delivery<2;delivery++){
      const inbox=new AgentCompletionInboxService(new CompletionIdleDispatcher(),new CompletionFormatter(8_000));
      const recovery=new AgentCompletionRecoveryService(source as any,inbox,undefined,()=>100);
      await recovery.recover();
      const handoff=new DelegatedCompletionHandoff(inbox,{hasLiveWaiter:()=>true,wake:()=>true},
        {firstDelivered:async()=>undefined,acknowledge:async()=>undefined},
        (target,message,options)=>{injectSteer(target as any,message,options)},()=>`completion-input-${++messageId}`);
      await handoff.deliver('parent',threadId,state as any);
      const queryable={query:async(text:string,values?:readonly unknown[])=>({rows:await database.query(text,[...(values??[])])})};
      await saveThreadStateWith(queryable as any,threadId,{thread:{messages:state.messages}} as any);
    }

    expect(state.messages.map(message=>message.metadata.inputProducerId)).toEqual([producerId,producerId]);

    const rows=await database.query(`SELECT id,producer_id,content FROM conversation_messages WHERE conversation_id=$1 AND producer_id=$2`,[threadId,producerId]);
    expect(rows).toHaveLength(1);
    expect(rows[0].content).toContain('replayed result');
  });

  it('delivers a newer human decision answer behind an older blocked parent-lifecycle notice and drains the lifecycle notice once unblocked', async() => {
    // risk: HOL deadlock — an older deferred parent-lifecycle row must never starve newer human decision answers or wakeable non-human rows.
    const threadId = `hol-deadlock-pg-${ Date.now() }`;
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId, agentId: 'coding-manager' };
    const lifecycleId = `parent-lifecycle:hol-${ Date.now() }`;
    const peerId = `peer-hol-${ Date.now() }`;
    const humanId = `decision-answer:hol-${ Date.now() }`;
    let pendingDecision = true;
    const wakePolicy = new AgentParentLifecycleWakePolicy(
      { findByTaskThread: async() => undefined },
      { hasPendingDecision: async() => pendingDecision },
    );
    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child blocked', ids: { messageId: lifecycleId, threadId, parentLifecycleNotice: true } },
    });
    await database.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '30 seconds' WHERE message_id = $1`, [lifecycleId]);
    await repository.enqueue({
      target,
      envelope: { from: 'peer-agent', kind: 'peer', body: 'peer update', ids: { messageId: peerId, threadId } },
    });
    await database.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '20 seconds' WHERE message_id = $1`, [peerId]);
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'Choose?: A', ids: { messageId: humanId, threadId } },
    });

    const deliveredBatches: AgentInboxEntry[][] = [];
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(entryTarget, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true)
        ? wakePolicy.canWake(entryTarget.threadId!)
        : true,
      wake: async(_target, _batch, entries) => {
        deliveredBatches.push(entries);
        return 'accepted';
      },
    });

    expect(await inbox.flush(target)).toBe(2);
    expect(deliveredBatches.map(batch => batch.map(entry => entry.envelope.ids.messageId))).toEqual([[peerId], [humanId]]);
    expect(deliveredBatches.every(batch => new Set(batch.map(entry => entry.envelope.kind === 'human')).size === 1)).toBe(true);

    const afterFirstFlush = await database.query<{ message_id: string; delivered_at: unknown; lease_owner: string | null; lease_expires_at: unknown }>(
      `SELECT message_id, delivered_at, lease_owner, lease_expires_at FROM agent_inbox_messages WHERE message_id = ANY($1::text[])`,
      [[lifecycleId, peerId, humanId]],
    );
    expect(afterFirstFlush.find(row => row.message_id === humanId)?.delivered_at).not.toBeNull();
    expect(afterFirstFlush.find(row => row.message_id === peerId)?.delivered_at).not.toBeNull();
    expect(afterFirstFlush.find(row => row.message_id === lifecycleId)).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });

    pendingDecision = false;
    expect(await inbox.flush(target)).toBe(1);
    expect(deliveredBatches.at(-1)?.map(entry => entry.envelope.ids.messageId)).toEqual([lifecycleId]);
    const afterUnblock = await database.query<{ delivered_at: unknown }>(
      `SELECT delivered_at FROM agent_inbox_messages WHERE message_id = $1`, [lifecycleId],
    );
    expect(afterUnblock[0].delivered_at).not.toBeNull();
  });
});

class ManualScheduler implements AgentInboxScheduler {
  readonly callbacks: Array<() => void> = [];
  schedule(callback: () => void): void { this.callbacks.push(callback); }
}

describe('PostgresAgentInboxRepository HOL deadlock prevention (PGlite)', () => {
  let pglite: PGlite;
  let pgConnection: PostgresConnection;
  let repository: PostgresAgentInboxRepository;

  beforeAll(async() => {
    pglite = new PGlite();
    await pglite.exec(createAgentInboxMigration);
    await pglite.exec(addOrgInboxKindMigration);
    await pglite.exec(createConsumedInputsMigration);
    pgConnection = new PostgresConnection({
      query: async(text: string, values?: readonly unknown[]) => {
        const result = await pglite.query(text, [...(values ?? [])]);
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
      },
    } as any);
    repository = new PostgresAgentInboxRepository(pgConnection);
  });

  afterAll(async() => {
    await pglite.close();
  });

  async function rowState(messageId: string) {
    const result = await pglite.query<{ message_id: string; delivered_at: unknown; lease_owner: string | null; lease_expires_at: unknown }>(
      'SELECT message_id, delivered_at, lease_owner, lease_expires_at FROM agent_inbox_messages WHERE message_id = $1',
      [messageId],
    );
    return result.rows[0];
  }

  it('delivers a newer human decision answer behind an older blocked parent-lifecycle notice when a pending decision blocks lifecycle wake', async() => {
    // risk: primary HOL deadlock — human answers to Decide cards get stuck in answerDelivery='queued' forever behind blocked lifecycle notices.
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-primary-hol', agentId: 'coding-manager' };
    let pendingDecision = true;
    const wakePolicy = new AgentParentLifecycleWakePolicy(
      { findByTaskThread: async() => undefined },
      { hasPendingDecision: async() => pendingDecision },
    );

    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child blocked notice', ids: { messageId: 'parent-lifecycle:primary-1', threadId: target.threadId, parentLifecycleNotice: true } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['parent-lifecycle:primary-1']);
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'Answer for card 2', ids: { messageId: 'decision-answer:card-2', threadId: target.threadId } },
    });

    const delivered: AgentInboxEntry[][] = [];
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(entryTarget, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true)
        ? wakePolicy.canWake(entryTarget.threadId!)
        : true,
      wake: async(_target, _batch, entries) => {
        delivered.push(entries);
        return 'accepted';
      },
    });

    expect(await inbox.flush(target)).toBe(1);
    expect(delivered.map(batch => batch.map(entry => entry.envelope.ids.messageId))).toEqual([['decision-answer:card-2']]);
    expect((await rowState('decision-answer:card-2')).delivered_at).not.toBeNull();
    expect(await rowState('parent-lifecycle:primary-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });

    // Recovery after the remaining pending decision is resolved.
    pendingDecision = false;
    expect(await inbox.replayLifecyclePending()).toBe(1);
    expect(delivered.map(batch => batch.map(entry => entry.envelope.ids.messageId))).toEqual([
      ['decision-answer:card-2'],
      ['parent-lifecycle:primary-1'],
    ]);
    expect((await rowState('parent-lifecycle:primary-1')).delivered_at).not.toBeNull();
  });

  it('delivers a human answer behind a blocked parent-lifecycle notice for a paused delegated parent and drains once resumed', async() => {
    // risk: paused/stopped delegated parents also block lifecycle notices and must not starve human answers.
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-paused-parent', agentId: 'coding-manager' };
    let parentStatus: 'paused' | 'running' = 'paused';
    const wakePolicy = new AgentParentLifecycleWakePolicy(
      {
        findByTaskThread: async threadId => ({
          jobId: 'parent-job', status: 'running', createdAt: 1, finishedAt: null, taskCount: 1, results: [],
          tasks: [{ agentId: 'coding-manager', label: 'manager', prompt: 'own', status: parentStatus as any, threadId }],
        }),
      },
      { hasPendingDecision: async() => false },
    );

    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'child paused notice', ids: { messageId: 'parent-lifecycle:paused-1', threadId: target.threadId, parentLifecycleNotice: true } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['parent-lifecycle:paused-1']);
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'Human answer while paused', ids: { messageId: 'decision-answer:paused-2', threadId: target.threadId } },
    });

    const delivered: string[][] = [];
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(entryTarget, entries) => entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true)
        ? wakePolicy.canWake(entryTarget.threadId!)
        : true,
      wake: async(_target, _batch, entries) => {
        delivered.push(entries.map(entry => entry.envelope.ids.messageId));
        return 'accepted';
      },
    });

    expect(await inbox.flush(target)).toBe(1);
    expect(delivered).toEqual([['decision-answer:paused-2']]);
    expect(await rowState('parent-lifecycle:paused-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });

    parentStatus = 'running';
    expect(await inbox.flush(target)).toBe(1);
    expect(delivered).toEqual([['decision-answer:paused-2'], ['parent-lifecycle:paused-1']]);
    expect((await rowState('parent-lifecycle:paused-1')).delivered_at).not.toBeNull();
  });

  it('delivers mixed org/peer rows in strict host_seq order and human rows in separate unmixed batches behind a blocked lifecycle row', async() => {
    // risk: non-human rows + human rows behind a blocked lifecycle notice must both drain without ever mixing human and non-human batches or violating org host_seq order.
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-mixed-hol', agentId: 'coding-manager' };
    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'blocked lifecycle', ids: { messageId: 'parent-lifecycle:mixed-1', threadId: target.threadId, parentLifecycleNotice: true } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '40 seconds' WHERE message_id = $1`, ['parent-lifecycle:mixed-1']);
    await repository.enqueue({
      target,
      envelope: { from: 'org-member', kind: 'org', body: 'org seq 2', ids: { messageId: 'org-mixed-2', threadId: target.threadId, hostSeq: 2 } },
    });
    await repository.enqueue({
      target,
      envelope: { from: 'org-member', kind: 'org', body: 'org seq 1', ids: { messageId: 'org-mixed-1', threadId: target.threadId, hostSeq: 1 } },
    });
    await repository.enqueue({
      target,
      envelope: { from: 'peer', kind: 'peer', body: 'peer update', ids: { messageId: 'peer-mixed-3', threadId: target.threadId } },
    });
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'human answer', ids: { messageId: 'decision-answer:mixed-4', threadId: target.threadId } },
    });

    const delivered: Array<{ kinds: string[]; ids: string[] }> = [];
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(_target, entries) => !entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true),
      wake: async(_target, _batch, entries) => {
        delivered.push({
          kinds: entries.map(entry => entry.envelope.kind),
          ids: entries.map(entry => entry.envelope.ids.messageId),
        });
        return 'accepted';
      },
    });

    expect(await inbox.flush(target)).toBe(4);
    expect(delivered).toEqual([
      { kinds: ['org', 'org', 'peer'], ids: ['org-mixed-1', 'org-mixed-2', 'peer-mixed-3'] },
      { kinds: ['human'], ids: ['decision-answer:mixed-4'] },
    ]);
    expect(await rowState('parent-lifecycle:mixed-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });
    // Mark the blocked row delivered so it does not pollute later replayLifecyclePending assertions.
    await pglite.query(`UPDATE agent_inbox_messages SET delivered_at = now() WHERE message_id = $1`, ['parent-lifecycle:mixed-1']);
  });

  it('prevents older human and non-lifecycle rows from starving lifecycleOnly flushes and active-run wakePending', async() => {
    // risk: symmetric HOL deadlock — older human/peer rows ahead of a lifecycle or peer notice must not starve lifecycleOnly flush or active-run wakePending.
    const idleTarget: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-sym-idle', agentId: 'coding-manager' };
    await repository.enqueue({
      target: idleTarget,
      envelope: { from: 'human', kind: 'human', body: 'older human', ids: { messageId: 'human-sym-1', threadId: idleTarget.threadId } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['human-sym-1']);
    await repository.enqueue({
      target: idleTarget,
      envelope: { from: 'peer', kind: 'peer', body: 'older peer', ids: { messageId: 'peer-sym-2', threadId: idleTarget.threadId } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '30 seconds' WHERE message_id = $1`, ['peer-sym-2']);
    await repository.enqueue({
      target: idleTarget,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'newer lifecycle', ids: { messageId: 'parent-lifecycle:sym-3', threadId: idleTarget.threadId, parentLifecycleNotice: true } },
    });

    const idleDelivered: string[][] = [];
    const idleInbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async() => true,
      wake: async(_target, _batch, entries) => {
        idleDelivered.push(entries.map(entry => entry.envelope.ids.messageId));
        return 'accepted';
      },
    });

    expect(await idleInbox.flush(idleTarget, true, { lifecycleOnly: true })).toBe(1);
    expect(idleDelivered).toEqual([['parent-lifecycle:sym-3']]);
    expect(await rowState('human-sym-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });
    expect(await rowState('peer-sym-2')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });

    const runningTarget: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-sym-running', agentId: 'coding-manager' };
    await repository.enqueue({
      target: runningTarget,
      envelope: { from: 'human', kind: 'human', body: 'older human while running', ids: { messageId: 'human-run-1', threadId: runningTarget.threadId } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['human-run-1']);
    await repository.enqueue({
      target: runningTarget,
      envelope: { from: 'peer', kind: 'peer', body: 'newer peer while running', ids: { messageId: 'peer-run-2', threadId: runningTarget.threadId } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '30 seconds' WHERE message_id = $1`, ['peer-run-2']);
    await repository.enqueue({
      target: runningTarget,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'newer lifecycle while running', ids: { messageId: 'parent-lifecycle:run-3', threadId: runningTarget.threadId, parentLifecycleNotice: true } },
    });

    const steered: string[][] = [];
    const runningInbox = new AgentInbox(repository, {
      isRunning: () => true,
      canWake: async() => true,
      wake: async(_target, _batch, entries) => {
        steered.push(entries.map(entry => entry.envelope.ids.messageId));
        return 'accepted';
      },
    });

    expect(await runningInbox.wakePending(runningTarget, { lifecycleOnly: true })).toBe(1);
    expect(steered).toEqual([['parent-lifecycle:run-3']]);
    expect(await rowState('human-run-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });
    expect(await rowState('peer-run-2')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });

    expect(await runningInbox.wakePending(runningTarget)).toBe(1);
    expect(steered).toEqual([['parent-lifecycle:run-3'], ['peer-run-2']]);
    expect(await rowState('human-run-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });
  });

  it('respects maxDrainTurns=1 past a skipped deferred claim without scheduling a pointless follow-up when only deferred rows remain', async() => {
    // risk: skipped deferred-only claims must not burn maxDrainTurns or cause a retry loop when only deferred rows remain, while still scheduling a follow-up for genuine late arrivals.
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-cap-hol', agentId: 'coding-manager' };
    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'blocked', ids: { messageId: 'parent-lifecycle:cap-1', threadId: target.threadId, parentLifecycleNotice: true } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['parent-lifecycle:cap-1']);
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'first answer', ids: { messageId: 'decision-answer:cap-2', threadId: target.threadId } },
    });

    const scheduler = new ManualScheduler();
    const delivered: string[][] = [];
    const inbox = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(_target, entries) => !entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true),
      wake: async(_target, _batch, entries) => {
        delivered.push(entries.map(entry => entry.envelope.ids.messageId));
        return 'accepted';
      },
    }, undefined, 1, scheduler);

    expect(await inbox.flush(target)).toBe(1);
    expect(delivered).toEqual([['decision-answer:cap-2']]);
    expect(scheduler.callbacks).toHaveLength(0);
    expect(await repository.hasPending(target, { excludeMessageIds: ['parent-lifecycle:cap-1'] })).toBe(false);

    // Now verify a genuine late arrival during the capped turn DOES schedule a follow-up flush.
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'second answer', ids: { messageId: 'decision-answer:cap-3', threadId: target.threadId } },
    });
    let injectedLate = false;
    const inboxWithLate = new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(_target, entries) => !entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true),
      wake: async(_target, _batch, entries) => {
        delivered.push(entries.map(entry => entry.envelope.ids.messageId));
        if (!injectedLate) {
          injectedLate = true;
          await repository.enqueue({
            target,
            envelope: { from: 'human', kind: 'human', body: 'third late answer', ids: { messageId: 'decision-answer:cap-4', threadId: target.threadId } },
          });
        }
        return 'accepted';
      },
    }, undefined, 1, scheduler);

    expect(await inboxWithLate.flush(target)).toBe(1);
    expect(scheduler.callbacks).toHaveLength(1);
    scheduler.callbacks.shift()!();
    await vi.waitFor(() => expect(delivered).toEqual([
      ['decision-answer:cap-2'],
      ['decision-answer:cap-3'],
      ['decision-answer:cap-4'],
    ]));
    expect(scheduler.callbacks).toHaveLength(0);
  });

  it('never double-delivers a human answer behind a blocked lifecycle row across concurrent flushes', async() => {
    // risk: multi-process or concurrent flush() calls skipping a deferred lifecycle row must not double-claim or double-deliver the human row behind it.
    const target: AgentInboxTarget = { channel: 'coding-manager', threadId: 'pglite-concurrent-hol', agentId: 'coding-manager' };
    await repository.enqueue({
      target,
      envelope: { from: 'sulla-desktop', kind: 'parent', body: 'blocked', ids: { messageId: 'parent-lifecycle:conc-1', threadId: target.threadId, parentLifecycleNotice: true } },
    });
    await pglite.query(`UPDATE agent_inbox_messages SET created_at = now() - interval '60 seconds' WHERE message_id = $1`, ['parent-lifecycle:conc-1']);
    await repository.enqueue({
      target,
      envelope: { from: 'human', kind: 'human', body: 'only once', ids: { messageId: 'decision-answer:conc-2', threadId: target.threadId } },
    });

    const delivered: string[] = [];
    const makeWorker = () => new AgentInbox(repository, {
      isRunning: () => false,
      canWake: async(_target, entries) => !entries.some(entry => entry.envelope.ids.parentLifecycleNotice === true),
      wake: async(_target, _batch, entries) => {
        delivered.push(...entries.map(entry => entry.envelope.ids.messageId));
        return 'accepted';
      },
    });

    const [a, b] = await Promise.all([makeWorker().flush(target), makeWorker().flush(target)]);
    expect(a + b).toBe(1);
    expect(delivered).toEqual(['decision-answer:conc-2']);
    expect(await rowState('parent-lifecycle:conc-1')).toMatchObject({ delivered_at: null, lease_owner: null, lease_expires_at: null });
  });
});
