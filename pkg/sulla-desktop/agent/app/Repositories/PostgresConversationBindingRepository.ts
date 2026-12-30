// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { postgresClient } from '../../database/PostgresClient';
import type { BindingKind, BindingTarget, ChannelName, ConversationBinding, ConversationBindingRepository } from '../../channels/types';
interface BindingRow { id: number; kind: BindingKind; channel_type: ChannelName; workspace_id: string; conversation_id: string; thread_key: string | null; sender_id: string | null; target_kind: 'chat' | 'job'; thread_id: string | null; job_id: string | null; task_index: number | null; agent_id: string | null }
export class PostgresConversationBindingRepository implements ConversationBindingRepository {
  constructor(private readonly db = postgresClient) {}
  async findThread(channel: ChannelName, workspaceId: string, conversationId: string, threadKey: string): Promise<ConversationBinding | null> {
    const row = await this.db.queryOne<BindingRow>(`SELECT * FROM conversation_bindings WHERE kind='thread_reply' AND channel_type=$1 AND workspace_id=$2 AND conversation_id=$3 AND thread_key=$4`, [channel,workspaceId,conversationId,threadKey]); return row ? this.map(row) : null;
  }
  async findFallback(kind: 'dm_person' | 'inbox' | 'channel', channel: ChannelName, workspaceId: string, senderId?: string, conversationId?: string): Promise<ConversationBinding | null> {
    const row = await this.db.queryOne<BindingRow>(`SELECT * FROM conversation_bindings WHERE kind=$1 AND channel_type=$2 AND workspace_id=$3 AND (($1='dm_person' AND sender_id=$4) OR ($1='inbox' AND sender_id IS NULL) OR ($1='channel' AND conversation_id=$5)) ORDER BY created_at LIMIT 1`, [kind,channel,workspaceId,senderId ?? null,conversationId ?? null]); return row ? this.map(row) : null;
  }
  async save(binding: ConversationBinding): Promise<ConversationBinding> {
    const result = await this.db.queryOne<BindingRow>(`INSERT INTO conversation_bindings(kind,channel_type,workspace_id,conversation_id,thread_key,sender_id,target_kind,thread_id,job_id,task_index,agent_id) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) ON CONFLICT DO NOTHING RETURNING *`, [binding.kind,binding.channel,binding.workspaceId,binding.conversationId,binding.threadKey ?? null,binding.senderId ?? null,binding.target.kind,binding.target.kind==='chat'?binding.target.threadId:null,binding.target.kind==='job'?binding.target.jobId:null,binding.target.kind==='job'?binding.target.taskIndex ?? null:null,binding.agentId ?? null]);
    if (result) return this.map(result);
    let existing = binding.kind === 'thread_reply' && binding.threadKey
      ? await this.findThread(binding.channel, binding.workspaceId, binding.conversationId, binding.threadKey)
      : binding.kind === 'dm_person' || binding.kind === 'inbox' || binding.kind === 'channel'
        ? await this.findFallback(binding.kind, binding.channel, binding.workspaceId, binding.senderId, binding.conversationId)
        : null;
    if (existing && (binding.kind === 'dm_person' || binding.kind === 'channel') && binding.agentId && existing.agentId !== binding.agentId) {
      const updated = await this.db.queryOne<BindingRow>(`UPDATE conversation_bindings SET agent_id=$1,updated_at=now()
        WHERE kind=$2 AND channel_type=$3 AND workspace_id=$4
          AND (($2='dm_person' AND sender_id=$5) OR ($2='channel' AND conversation_id=$6)) RETURNING *`,
      [binding.agentId,binding.kind,binding.channel,binding.workspaceId,binding.senderId ?? null,binding.conversationId]);
      if (updated) existing = this.map(updated);
      else existing = await this.findFallback(binding.kind, binding.channel, binding.workspaceId, binding.senderId, binding.conversationId);
    }
    if (!existing) throw new Error('Conversation binding conflict could not be resolved'); return existing;
  }
  async claimReceipt(channel: ChannelName, eventId: string): Promise<boolean> { const result = await this.db.queryOne<{event_id:string}>(`INSERT INTO inbound_receipts(channel_type,event_id,status) VALUES($1,$2,'processing') ON CONFLICT(channel_type,event_id) DO UPDATE SET status='processing', created_at=now() WHERE inbound_receipts.status='processing' AND inbound_receipts.created_at < now() - INTERVAL '5 minutes' RETURNING event_id`, [channel,eventId]); return !!result; }
  async completeReceipt(channel: ChannelName, eventId: string): Promise<void> { await this.db.queryOne(`UPDATE inbound_receipts SET status='complete' WHERE channel_type=$1 AND event_id=$2`, [channel,eventId]); }
  async isReceiptComplete(channel: ChannelName, eventId: string): Promise<boolean> { return !!(await this.db.queryOne(`SELECT event_id FROM inbound_receipts WHERE channel_type=$1 AND event_id=$2 AND status='complete'`, [channel,eventId])); }
  async releaseReceipt(channel: ChannelName, eventId: string): Promise<void> { await this.db.queryOne(`DELETE FROM inbound_receipts WHERE channel_type=$1 AND event_id=$2 AND status='processing'`, [channel,eventId]); }
  private map(row: BindingRow): ConversationBinding {
    const target: BindingTarget = row.target_kind === 'chat' && row.thread_id ? {kind:'chat',threadId:row.thread_id} : row.job_id ? {kind:'job',jobId:row.job_id,...(row.task_index === null ? {} : {taskIndex:row.task_index})} : (()=>{throw new Error('Invalid persisted channel target')})();
    return {kind:row.kind,channel:row.channel_type,workspaceId:row.workspace_id,conversationId:row.conversation_id,...(row.thread_key?{threadKey:row.thread_key}:{}),...(row.sender_id?{senderId:row.sender_id}:{}),target,...(row.agent_id?{agentId:row.agent_id}:{})};
  }
}
