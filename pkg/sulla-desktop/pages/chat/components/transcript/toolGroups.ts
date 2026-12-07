// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatToolReporting } from '@pkg/agent/tools/ChatToolReporting';
import type { AgentResultItem } from '@pkg/shared/agentResults/AgentResultCard';
import { DecisionAttention } from '@pkg/shared/decisionAttention';
import type { DecisionRecord } from '@pkg/shared/decisions';

import { LegacyAgentNotices } from '../../messages/legacyAgentNotice';
import { A2aCardMarkup } from '../../messages/a2aCardMarkup';
import { RemoteA2aMessagePolicy } from '../../messages/RemoteA2aMessagePolicy';
import type { Message, ToolMessage } from '../../models/Message';
import type { ReportingLevel } from '../../models/ReportingLevel';
import { BriefReplySelector } from './BriefReplySelector';

export type CardMessage = Exclude<Message, { kind: 'thinking' | 'tool' }>;
type Classification = { label: string; level: ReportingLevel; essential?: true };
type EntryBase = Classification & { id: string; sourceId: string; createdAt: number };
export type TranscriptEntry =
  | (EntryBase & { kind: 'card'; message: CardMessage })
  | (EntryBase & { kind: 'activity'; text: string });

const rank: Record<ReportingLevel, number> = { fatal: 0, info: 1, debug: 2 };

const cards: Record<CardMessage['kind'], Classification> = {
  user:              { label: 'Message', level: 'info', essential: true },
  sulla:             { label: 'Reply', level: 'info', essential: true },
  html:              { label: 'Reply', level: 'info', essential: true },
  streaming:         { label: 'Reply', level: 'info', essential: true },
  tool_approval:     { label: 'Approval', level: 'info', essential: true },
  tool_question:     { label: 'Question', level: 'info', essential: true },
  patch:             { label: 'Change', level: 'info' },
  channel:           { label: 'Agent message', level: 'debug' },
  subagent:          { label: 'Agent status', level: 'info' },
  subagent_exchange: { label: 'Handoff', level: 'info' },
  citation:          { label: 'Evidence', level: 'info' },
  memory:            { label: 'Memory', level: 'debug' },
  proactive:         { label: 'Update', level: 'info', essential: true },
  heartbeat:         { label: 'Heartbeat', level: 'debug' },
  tts:               { label: 'Voice', level: 'info', essential: true },
  interim:           { label: 'Voice', level: 'info', essential: true },
  error:             { label: 'Error', level: 'fatal' },
  notice:            { label: 'Notice', level: 'info' },
  inline_file_reference: { label: 'File', level: 'info', essential: true },
  // Part of the assistant's reply, so it carries no separate label.
  pane_reference:        { label: 'Reply', level: 'info', essential: true },
};

export class TranscriptReporting {
  private static readonly toolStatuses: ReadonlyMap<string, string> = new Map([['running', 'Running'], ['ok', 'Completed'], ['error', 'Failed']]);
  // Standard view retains the established friendly labels; Detailed view uses
  // recorded tool names and full payloads instead of this presentation map.
  private static readonly toolLabels: ReadonlyMap<string, string> = new Map([
    ['Agents', 'Agents'], ['Bash', 'Shell'], ['Bridge', 'Bridge'], ['Browser', 'Browser'],
    ['Calendar', 'Calendar'], ['Database', 'Database'], ['Docker', 'Docker'], ['Extensions', 'Extensions'],
    ['File', 'File'], ['Git', 'Git'], ['GitHub', 'GitHub'], ['Host', 'Host'], ['Memory', 'Memory'],
    ['Integrations', 'Integrations'], ['Redis', 'Redis'], ['Search', 'Search'], ['Skills', 'Skills'],
    ['Slack', 'Slack'], ['Vault', 'Vault'], ['Workflow', 'Workflow'], ['Workspace', 'Workspace'],
  ]);

  constructor(
    private readonly agentMessages = new A2aCardMarkup(),
    private readonly briefReplySelector = new BriefReplySelector(),
    private readonly remoteA2a = new RemoteA2aMessagePolicy(),
  ) {}

  // An agent DM from another Desktop is addressed to this chat: show it at every level.
  private static readonly remoteA2aCard: Classification = { label: 'Agent message', level: 'fatal', essential: true };

  /** Project one active thread, never reorder or change its retained messages. */
  entries(
    messages: readonly Message[],
    level: ReportingLevel,
    needsHumanDecision?: (item: AgentResultItem) => boolean,
    decisionRecords: readonly DecisionRecord[] = [],
    viewLevel: ReportingLevel = level,
    runIsLive = false,
  ): TranscriptEntry[] {
    const entries: TranscriptEntry[] = [];
    const seen = new Set<string>();
    const decisionsById = new Map(decisionRecords.map(record => [record.id, record]));
    const legacyFinalReplyIds = level === 'fatal' ? this.briefReplySelector.legacyFinalReplyIds(messages, runIsLive) : undefined;
    for (const message of messages) {
      if (message.transcriptHidden) continue;
      if (seen.has(message.id)) continue;
      seen.add(message.id);
      for (const entry of this.project(message, level, needsHumanDecision, viewLevel)) {
        if (this.isVisibleAtLevel(entry, level, viewLevel, decisionsById, legacyFinalReplyIds)) entries.push(entry);
      }
    }
    return entries;
  }

  private isVisibleAtLevel(
    entry: TranscriptEntry,
    level: ReportingLevel,
    viewLevel: ReportingLevel,
    decisionsById: ReadonlyMap<string, DecisionRecord>,
    legacyFinalReplyIds?: ReadonlySet<string>,
  ): boolean {
    if (viewLevel !== 'debug' && this.isAgentToAgentQuestion(entry, decisionsById)) return false;
    // Brief delegates only assistant reply bubbles to the selector; other
    // actionable cards keep their existing level/essential rules.
    if (!this.showsStreamingText(level) && entry.kind === 'card' && legacyFinalReplyIds &&
      this.briefReplySelector.isNormalReply(entry.message)) {
      if (!this.briefReplySelector.isVisible(entry.message, legacyFinalReplyIds)) return false;
    }
    return !!entry.essential || rank[entry.level] <= rank[level];
  }

  /** Brief shows only the turn-ending reply; Standard and Detailed show text as it streams. */
  showsStreamingText(level: ReportingLevel): boolean {
    return level !== 'fatal';
  }

  /** Hide questions while an agent holds them, and after an agent has answered. */
  private isAgentToAgentQuestion(entry: TranscriptEntry, decisionsById: ReadonlyMap<string, DecisionRecord>): boolean {
    if (entry.kind !== 'card' || entry.message.kind !== 'tool_question' || !entry.message.questionId) return false;
    const record = decisionsById.get(entry.message.questionId);
    if (record?.kind !== 'question') return false;
    if (record.route?.authority === 'human' || record.route?.chain[record.route.holderIndex]?.kind === 'human') return false;
    return DecisionAttention.heldByAgent(record) || record.answeredBy?.kind === 'agent';
  }

  /** Stable Standard projection shared by Standard and Detailed; Brief remains filtered. */
  standardEntries(
    messages: readonly Message[],
    level: ReportingLevel,
    needsHumanDecision?: (item: AgentResultItem) => boolean,
    decisionRecords: readonly DecisionRecord[] = [],
    runIsLive = false,
  ): TranscriptEntry[] {
    return this.entries(messages, level === 'fatal' ? 'fatal' : 'info', needsHumanDecision, decisionRecords, level, runIsLive);
  }

  /** Insert a paragraph gap before streamed text only when its nearest text
   * segment belongs to the same reply stream. Activity rows are transparent;
   * other cards are a substantive boundary and must stop the continuation. */
  isStreamingContinuation(entries: readonly TranscriptEntry[], index: number): boolean {
    const entry = entries[index];
    if (entry?.kind !== 'card' || entry.message.kind !== 'streaming' || !entry.message.replyStreamId) return false;
    for (let i = index - 1; i >= 0; i--) {
      const prior = entries[i];
      if (!prior || prior.kind === 'activity') continue;
      if (prior.kind !== 'card') return false;
      const priorStreamId = prior.message.kind === 'streaming' || prior.message.kind === 'sulla'
        ? prior.message.replyStreamId
        : undefined;
      return !!priorStreamId && priorStreamId === entry.message.replyStreamId;
    }
    return false;
  }

  private *project(
    message: Message,
    level: ReportingLevel,
    needsHumanDecision?: (item: AgentResultItem) => boolean,
    viewLevel: ReportingLevel = level,
  ): Iterable<TranscriptEntry> {
    const base = { id: message.id, sourceId: message.id, createdAt: message.createdAt };
    if (message.kind === 'thinking') {
      if (message.chatToolActivity) {
        const activity = ChatToolReporting.describe(message.chatToolActivity);
        if (activity) yield { ...base, ...activity, kind: 'activity', level: 'debug' };
        return;
      }
      if (!Array.isArray(message.thoughts)) return;
      const type = message.reportingActivity;
      if (type === 'status' || type === 'tool') {
        const activity = message.thoughts.join('\n');
        if (!activity) return;
        yield { ...base, id: `activity:${ message.id }:0`, kind: 'activity',
          label: type === 'tool' ? 'Tool' : 'Status', level: 'debug', text: activity };
      }
      return;
    }

    if (message.kind === 'tool') {
      if (level !== 'debug' && ChatToolReporting.isBackgroundBrowse(message.recordedToolName ?? message.tool)) return;
      const text = this.toolText(message, level);
      if (text) yield { ...base, kind: 'activity', label: 'Tool',
        level: 'debug', text };
      return;
    }

    if (message.kind === 'sulla' && (message.terminalRunError === true ||
      (typeof message.text === 'string' && message.text.trimStart().startsWith('Agent error:')))) {
      yield { ...base, kind: 'card', label: 'Error', level: 'fatal', message };
      return;
    }
    if ((message.kind === 'sulla' || message.kind === 'streaming') && message.decisionFollowUpId &&
      message.agentReporting !== 'brief') {
      // Older replies can carry a delivered file without an explicit level.
      // Only recorded attachments qualify, never text or parsed inline links.
      const legacyDeliverable = message.agentReporting === undefined && message.kind === 'sulla' &&
        !message.fileReferencesInferred && !!message.fileReferences?.length;
      if (!legacyDeliverable) {
        yield { ...base, kind: 'card', label: 'Follow-up', level: 'info', message };
        return;
      }
    }
    if (message.kind === 'subagent' || message.kind === 'subagent_exchange') return;
    if (message.kind === 'proactive') {
      if (message.result) {
        // A result is a sub-agent's returned contract: Detailed shows the whole
        // card. Brief and Standard keep only the items that need the human, so
        // approvals/questions stay reachable without unrelated batch tasks.
        const items = message.result.items.filter(item => item.decisionIds?.length || needsHumanDecision?.(item));
        if (viewLevel === 'debug') yield { ...base, kind: 'card', label: 'Result', level: items.length ? 'fatal' : 'info', message };
        else if (items.length) yield { ...base, kind: 'card', label: 'Result', level: 'fatal',
          message: { ...message, result: { ...message.result, items } } };
        return;
      }
      if (LegacyAgentNotices.parseLegacyAgentNotice(message.headline, message.body)) return;
    }
    if ((message.kind === 'sulla' || message.kind === 'streaming') &&
      message.text.includes('⟦SULLA_A2A:') && !this.agentMessages.strip(message.text).trim()) return;
    if (this.remoteA2a.isRemoteA2a(message)) {
      yield { ...base, ...TranscriptReporting.remoteA2aCard, kind: 'card', message };
      return;
    }
    const report = Object.hasOwn(cards, message.kind) ? cards[message.kind] : undefined;
    if (!report) return;
    const label = message.kind === 'user' && message.voiceIdentity ? 'Voice' : report.label;
    const classification = message.kind === 'sulla' || message.kind === 'streaming' ||
      message.kind === 'html' || message.kind === 'proactive'
      ? message.agentReporting : undefined;
    if (classification === 'brief' || classification === 'standard') {
      yield { ...base, label, kind: 'card', message, level: classification === 'brief' ? 'fatal' : 'info' };
      return;
    }
    yield { ...base, ...report, label, kind: 'card', message,
      ...(message.kind === 'notice' && message.action ? { essential: true } : {}) };
  }

  private toolText(message: ToolMessage, level: ReportingLevel): string | undefined {
    if (level === 'debug') {
      const toolName = message.recordedToolName || message.tool || 'unknown tool';
      return `${ toolName } · ${ message.status || 'unknown' }`;
    }

    if (message.providerTool) return undefined;

    // Preserve main's Standard projection: only typed tool envelopes with a
    // known formatter label are shown, with their established friendly label.
    if (!/^\d+_tool_[\w.-]+$/.test(message.id)) return undefined;
    const isMemory = ChatToolReporting.isMemoryTool(message.recordedToolName);
    const label = isMemory ? 'Memory' : TranscriptReporting.toolLabels.get(message.tool);
    const status = TranscriptReporting.toolStatuses.get(message.status);
    return label && status ? `${ label } · ${ status }` : undefined;
  }
}
