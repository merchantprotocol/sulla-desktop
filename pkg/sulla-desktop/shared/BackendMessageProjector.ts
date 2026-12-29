// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { parseDurableFileReferences } from './filesReferences';
import { MessageTimestampPolicy } from './MessageTimestampPolicy';
import { MemoryWaitNoticeStatus } from './agentReadinessStatus';
import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';
import { asAttachmentId, asMessageId } from '@pkg/pages/chat/types/chat';
import { kindFromName, type Attachment } from '@pkg/pages/chat/models/Attachment';
import type {
  ChannelMessage, CitationMessage, ErrorMessage, HtmlMessage, InlineFileReferenceMessage,
  InterimMessage, Message, NoticeMessage, PatchMessage, ProactiveMessage, SullaMessage, SubAgentExchangeMessage,
  SubAgentMessage, ThinkingMessage, ToolApprovalMessage, ToolMessage, ToolQuestionMessage, UserMessage,
} from '@pkg/pages/chat/models/Message';

type BackendMessage = ChatMessage & {
  _completed?: boolean;
  producer?: ProducerIdentity;
  superseded?: boolean;
  supersededBy?: ProducerIdentity;
};

export interface BackendMessageProjectionContext {
  graphRunning: boolean;
  stableCreatedAt?: (backendId: string, createdAt?: number) => number;
  userText?: (text: string, identity: BackendMessage['voiceIdentity']) => string;
  approvalDecision?: (approvalId: string | undefined) => ToolApprovalMessage['decision'];
  questionStatus?: (questionId: string | undefined) => ToolQuestionMessage['status'];
  decisionExpiry?: ReadonlyMap<string, number>;
}

export type BackendMessageProjection =
  | { handled: false }
  | { handled: true; message: Message | null };

/** Projects backend transcript records into the renderer's stable UI-message shape. */
export class BackendMessageProjector {
  private readonly firstSeenAt = new Map<string, number>();
  private readonly firstCompletedAt = new Map<string, number>();
  private readonly seenRunning = new Set<string>();

  constructor(private readonly timestamps: MessageTimestampPolicy = new MessageTimestampPolicy()) {}

  project(input: ChatMessage, context: BackendMessageProjectionContext): BackendMessageProjection {
    const b = input as BackendMessage;
    const id = asMessageId(b.id);
    const createdAt = context.stableCreatedAt?.(b.id, b.createdAt) ?? this.stableCreatedAt(b.id, b.createdAt);

    if (b.readinessCleared && MemoryWaitNoticeStatus.isTransientMessage(b)) return { handled: true, message: null };

    if (b.metadata?.remoteA2a) {
      const envelope = b.metadata.remoteA2a;
      return { handled: true, message: {
        id, kind: 'channel', createdAt, agent: envelope.sender.displayName,
        channel: envelope.channelId, text: '', metadata: b.metadata,
      } as ChannelMessage };
    }
    if (b.metadata?.remoteA2aStop) {
      return { handled: true, message: { id, kind: 'notice', createdAt, text: '', metadata: b.metadata } as NoticeMessage };
    }
    if (b.kind === 'a2a_delivery_status' || b.kind === 'workflow_node' || b.kind === 'workflow_document') {
      // These signals update decision/artifact state rather than transcript rows.
      return { handled: false };
    }
    if (b.kind === 'voice_interim') {
      return { handled: true, message: { id, kind: 'interim', createdAt, text: b.content ?? '', startedAt: createdAt } as InterimMessage };
    }
    if (b.role === 'user') {
      const references = Array.isArray(b.fileReferences) ? b.fileReferences : [];
      const attachments: Attachment[] = [];
      if (b.image) attachments.push({ id: this.attachmentId(b.id, 0), name: b.image.alt || 'image', size: '', kind: 'image' });
      references.forEach((item: any, index: number) => attachments.push({
        id: item.attachmentId ?? this.attachmentId(b.id, index + (b.image ? 1 : 0)),
        name: item.name ?? item.path, size: '', kind: kindFromName(item.name ?? item.path), fileRef: item,
      }));
      const userMeta = this.userMetadata(b.metadata);
      return { handled: true, message: {
        id, kind: 'user', createdAt,
        text: context.userText?.(b.content ?? '', b.voiceIdentity) ?? b.content ?? '',
        ...(b.voiceIdentity ? { voiceIdentity: b.voiceIdentity } : {}),
        ...(userMeta ? { metadata: userMeta } : {}),
        attachments: attachments.length ? attachments : undefined,
      } as UserMessage };
    }
    if (b.kind === 'thinking') {
      const completed = b._completed === true || !context.graphRunning;
      let completedAt: number | undefined;
      if (!completed) this.seenRunning.add(b.id);
      else if (this.seenRunning.has(b.id)) {
        completedAt = this.firstCompletedAt.get(b.id);
        if (completedAt === undefined) {
          completedAt = Date.now();
          this.firstCompletedAt.set(b.id, completedAt);
        }
      }
      return { handled: true, message: {
        id, kind: 'thinking', createdAt, thoughts: this.splitThoughts(b.content ?? ''),
        ...(b.reportingActivity ? { reportingActivity: b.reportingActivity } : {}),
        ...(b.chatToolActivity ? { chatToolActivity: b.chatToolActivity } : {}),
        startedAt: createdAt, completed,
        ...(completedAt !== undefined ? { completedAt } : {}),
        summary: completed ? this.firstLineOf(b.content ?? '') : undefined,
      } as ThinkingMessage };
    }
    if (b.kind === 'inline_file_reference' && b.inlineFileReference) {
      const reference = b.inlineFileReference;
      if (!reference.file_id || !reference.collection_id || !reference.tool_call_id || !reference.thread_id) return { handled: true, message: null };
      return { handled: true, message: {
        id, kind: 'inline_file_reference', createdAt,
        fileId: reference.file_id, collectionId: reference.collection_id,
        toolCallId: reference.tool_call_id, threadId: reference.thread_id,
      } as InlineFileReferenceMessage };
    }
    if (b.kind === 'file_patch' && b.filePatch) {
      const hunks = b.filePatch.hunks.map((h: any) => ({ lines: h.lines.map((line: any) => ({ n: line.n, text: line.text, op: line.op })) }));
      return { handled: true, message: {
        id, kind: 'patch', createdAt, path: b.filePatch.path, stat: b.filePatch.stat,
        hunks, state: 'applied', revertMeta: b.filePatch.revertMeta,
      } as PatchMessage };
    }
    if (b.kind === 'citation' && Array.isArray(b.citations) && b.citations.length > 0) {
      return { handled: true, message: {
        id, kind: 'citation', createdAt,
        sources: b.citations.map((source: any) => ({ num: source.num, title: source.title, origin: source.origin, url: source.url })),
      } as CitationMessage };
    }
    if (b.kind === 'tool_approval' && b.toolApproval) {
      return { handled: true, message: {
        id, kind: 'tool_approval', createdAt, reason: b.toolApproval.reason, command: b.toolApproval.command,
        title: b.toolApproval.title, expiresAt: b.toolApproval.expiresAt,
        decision: context.approvalDecision?.(b.toolApproval.approvalId) ?? 'pending',
        approvalId: b.toolApproval.approvalId, origin: b.toolApproval.origin,
      } as ToolApprovalMessage };
    }
    if (b.kind === 'tool_question' && b.toolQuestion) {
      return { handled: true, message: {
        id, kind: 'tool_question', createdAt, questionId: b.toolQuestion.questionId,
        questions: b.toolQuestion.questions,
        status: context.questionStatus?.(b.toolQuestion.questionId) ?? 'pending',
        expiresAt: context.decisionExpiry?.get(b.toolQuestion.questionId),
      } as ToolQuestionMessage };
    }
    if (b.kind === 'tool') {
      if (!b.toolCard || !['running', 'success', 'failed'].includes(b.toolCard.status)) return { handled: true, message: null };
      const status: ToolMessage['status'] = b.toolCard.status === 'success' ? 'ok' : b.toolCard.status === 'failed' ? 'error' : 'running';
      return { handled: true, message: {
        id, kind: 'tool', createdAt,
        recordedToolName: b.toolCard.toolName, providerTool: b.toolCard.providerTool, toolPayloadRef: b.toolCard.toolPayloadRef,
        tool: b.toolCard.label || b.toolCard.toolName || 'Tool',
        desc: b.toolCard.summary || b.toolCard.description || '', status,
        input: b.toolCard.inputIsFull || b.toolCard.args === undefined ? b.toolCard.input : JSON.stringify(b.toolCard.args, null, 2),
        output: this.toolOutputDetail(b.toolCard.output, b.toolCard.result),
        error: b.toolCard.error ?? undefined, outputFormat: b.toolCard.outputFormat,
        meta: (b.toolCard as typeof b.toolCard & { meta?: ToolMessage['meta'] }).meta,
      } as ToolMessage };
    }
    if (b.kind === 'channel_message') {
      const channel = b.channelMeta?.senderChannel ?? '';
      if (this.isMobileRelayChannel(channel)) return { handled: true, message: null };
      return { handled: true, message: {
        id, kind: 'channel', createdAt, agent: b.channelMeta?.senderId || 'Agent', channel,
        text: b.content ?? '', senderLabel: b.channelMeta?.senderLabel,
        senderThreadId: b.channelMeta?.fromThreadId, senderJobId: b.channelMeta?.senderJobId,
        agentReporting: b.agentReporting,
      } as ChannelMessage };
    }
    if (b.kind === 'sub_agent_activity') {
      const activity = b.subAgentActivity;
      const status: SubAgentMessage['status'] = activity?.status === 'completed' ? 'done'
        : activity?.status === 'failed' || activity?.status === 'blocked' ? 'error' : 'running';
      const steps = (activity?.thinkingLines ?? []).map(line => {
        const text = String(line ?? '').trim();
        const match = /^\[([^\]]{1,32})\]\s*(.*)$/.exec(text);
        return match ? { tag: match[1], text: match[2] } : { tag: 'thinking', text };
      }).filter(step => step.text.length > 0);
      return { handled: true, message: {
        id, kind: 'subagent', createdAt, name: activity?.nodeLabel || 'sub-agent',
        desc: activity?.output?.trim() || activity?.error?.trim() || activity?.latestThinking?.trim() ||
          (b.content ?? '').trim() || (status === 'done' ? 'Completed' : status === 'error' ? 'Failed' : 'Working…'),
        status, steps,
      } as SubAgentMessage };
    }
    if (b.kind === 'sub_agent_exchange' && b.subAgentExchange) {
      return { handled: true, message: { id, kind: 'subagent_exchange', createdAt, ...b.subAgentExchange } as SubAgentExchangeMessage };
    }
    if (b.kind === 'proactive' && b.proactive) {
      return { handled: true, message: {
        id, kind: 'proactive', createdAt, headline: b.proactive.headline, body: b.proactive.body,
        agentReporting: b.agentReporting, ...(b.proactive.result ? { result: b.proactive.result } : {}),
      } as ProactiveMessage };
    }
    if (b.kind === 'streaming') {
      const completed = b._completed === true || !context.graphRunning;
      if (!completed) return { handled: true, message: {
        id, kind: 'streaming', createdAt, text: b.content ?? '', startedAt: createdAt,
        ...(typeof b.replyStreamId === 'string' ? { replyStreamId: b.replyStreamId } : {}),
        ...this.producerFields(b), decisionFollowUpId: b.decisionFollowUpId, agentReporting: b.agentReporting,
      } as Message };
      const raw = b.content ?? '';
      if (/^\s*<workflow-artifact\b([^>]*?)\/?\s*>\s*(?:<\/workflow-artifact>)?\s*$/i.test(raw)) return { handled: false };
      const fileReferences = [...(Array.isArray(b.fileReferences) ? b.fileReferences : []), ...parseDurableFileReferences(raw)];
      return { handled: true, message: {
        id, kind: 'sulla', createdAt, text: raw, decisionFollowUpId: b.decisionFollowUpId,
        agentReporting: b.agentReporting,
        ...(b.replyDisposition === 'interim' || b.replyDisposition === 'final' ? { replyDisposition: b.replyDisposition } : {}),
        ...(typeof b.replyStreamId === 'string' ? { replyStreamId: b.replyStreamId } : {}),
        ...(b.replyAttribution ? { replyAttribution: b.replyAttribution } : {}),
        ...this.producerFields(b),
        fileReferencesInferred: fileReferences.length && !b.fileReferences?.length ? true : undefined,
        fileReferences: fileReferences.length ? this.mapFileReferences(b.id, fileReferences) : undefined,
      } as SullaMessage };
    }
    if (b.kind === 'html') return { handled: true, message: { id, kind: 'html', createdAt, html: b.content ?? '', agentReporting: b.agentReporting } as HtmlMessage };
    if (b.kind === 'speak' || b.kind === 'status_report') return { handled: true, message: null };
    if (b.kind === 'notice' && b.memoryWaitNoticeId) return { handled: true, message: {
      id, kind: 'notice', createdAt, text: b.content ?? '', title: 'Status', memoryWait: true,
    } as NoticeMessage };
    if (b.kind === 'notice') return { handled: true, message: { id, kind: 'notice', createdAt, text: b.content ?? '', action: { label: 'Connect', kind: 'connect' } } as NoticeMessage };
    if (b.role === 'error' || b.kind === 'error') return { handled: true, message: { id, kind: 'error', createdAt, text: b.content ?? 'An error occurred' } as ErrorMessage };

    const fileReferences = [...(Array.isArray(b.fileReferences) ? b.fileReferences : []), ...parseDurableFileReferences(b.content ?? '')];
    return { handled: true, message: {
      id, kind: 'sulla', createdAt, text: b.content ?? '', decisionFollowUpId: b.decisionFollowUpId,
      agentReporting: b.agentReporting,
      ...(b.terminalRunError === true ? { terminalRunError: true } : {}),
      ...(b.replyDisposition === 'interim' || b.replyDisposition === 'final' ? { replyDisposition: b.replyDisposition } : {}),
      ...(typeof b.replyStreamId === 'string' ? { replyStreamId: b.replyStreamId } : {}),
      ...(b.replyAttribution ? { replyAttribution: b.replyAttribution } : {}),
      ...this.producerFields(b),
      fileReferencesInferred: fileReferences.length && !b.fileReferences?.length ? true : undefined,
      fileReferences: fileReferences.length ? this.mapFileReferences(b.id, fileReferences) : undefined,
    } as SullaMessage };
  }

  private stableCreatedAt(backendId: string, createdAt?: number): number {
    const existing = this.firstSeenAt.get(backendId);
    if (existing !== undefined) {
      if (this.timestamps.isValidTimestamp(createdAt) && createdAt < existing) {
        this.firstSeenAt.set(backendId, createdAt);
        return createdAt;
      }
      return existing;
    }
    const at = this.timestamps.resolveStableCreatedAt(backendId, createdAt);
    this.firstSeenAt.set(backendId, at);
    return at;
  }

  private userMetadata(metadata: unknown): UserMessage['metadata'] | undefined {
    if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined;
    const record = metadata as Record<string, unknown>;
    const inputProducerId = typeof record.inputProducerId === 'string' && record.inputProducerId.length > 0
      ? record.inputProducerId
      : undefined;
    const sendId = typeof record.sendId === 'string' && record.sendId.length > 0
      ? record.sendId
      : undefined;
    if (!inputProducerId && !sendId) return undefined;
    return {
      ...(inputProducerId ? { inputProducerId } : {}),
      ...(sendId ? { sendId } : {}),
    };
  }

  private producerFields(message: BackendMessage): { producer?: ProducerIdentity; superseded?: boolean; supersededBy?: ProducerIdentity | undefined } {
    if (!message.producer) return {};
    return {
      producer: message.producer,
      superseded: message.superseded === true,
      supersededBy: message.superseded === true ? message.supersededBy : undefined,
    };
  }

  private mapFileReferences(messageId: string, references: readonly any[]): Attachment[] {
    return references.map((item, index) => ({
      id: item.attachmentId ?? this.attachmentId(messageId, index), name: item.name ?? item.path, size: '',
      kind: kindFromName(item.name ?? item.path), fileRef: item,
    }));
  }

  private attachmentId(messageId: string, index: number): Attachment['id'] {
    return asAttachmentId(`att:${ encodeURIComponent(messageId) }:${ index }`);
  }

  private splitThoughts(content: string): string[] { return content.split(/\n+/).map(line => line.trim()).filter(Boolean) }

  private firstLineOf(value: string): string {
    const line = value.split(/\n/)[0]?.trim() ?? '';
    return line.length > 90 ? `${ line.slice(0, 87) }…` : line;
  }

  private toolOutputDetail(output: unknown, result: unknown): string | undefined {
    if (result !== undefined) {
      if (typeof result === 'string') return result;
      try { return JSON.stringify(result, null, 2) ?? String(result) }
      catch { return String(result) }
    }
    return typeof output === 'string' ? output : undefined;
  }

  private isMobileRelayChannel(channel: string): boolean {
    const normalized = (channel || '').toLowerCase();
    return normalized === 'mobile-relay' || normalized === 'mobile' || normalized.startsWith('mobile-');
  }
}
