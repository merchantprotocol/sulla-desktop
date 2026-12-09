// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PostgresConnection } from '@sulla/foundation/postgres';
import { afterAll,afterEach,beforeAll,describe,expect,it,vi } from 'vitest';
import { PostgresAgentInboxRepository } from '../../../app/Repositories/PostgresAgentInboxRepository';
import { saveThreadStateWith } from '../../../database/models/ConversationThreadStore';
import { AgentInbox, type AgentInboxEntry, type AgentInboxRepository, type AgentInboxTarget } from '../../../services/AgentInbox';
import { TestDatabase } from '../../Support/TestDatabase';

const database=new TestDatabase();
const suite=TestDatabase.available()?describe:describe.skip;
let connection: PostgresConnection;

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

async function serviceForInbox(repository: AgentInboxRepository, receipt: 'accepted' | 'deferred', inputs: Array<Record<string, any>>) {
  const { BackendGraphWebSocketService } = await import('../../../services/BackendGraphWebSocketService');
  const { GraphRegistry } = await import('../../../services/GraphRegistry');
  vi.spyOn(GraphRegistry, 'get').mockReturnValue(null);
  const service = Object.create(BackendGraphWebSocketService.prototype) as any;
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
  it('renews an owned row after its original lease expires so it cannot be reclaimed',async()=>{ // risk: duplicate agent turns during long turns
    const target={channel:'researcher',threadId:'long-turn-thread',agentId:'researcher'};
    const messageId=`renew-${Date.now()}`;
    await repository.enqueue({target,envelope:{from:'mobile-relay',kind:'peer',body:'long turn',ids:{messageId}}});
    const first=await repository.claim(target,'live-main-process');
    expect(first.entries).toHaveLength(1);
    await database.query(`UPDATE agent_inbox_messages SET lease_expires_at=now()-interval '1 second' WHERE message_id=$1`,[messageId]);
    await repository.renew(first);
    expect((await repository.claim(target,'stale-reclaimer')).entries).toHaveLength(0);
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
});
