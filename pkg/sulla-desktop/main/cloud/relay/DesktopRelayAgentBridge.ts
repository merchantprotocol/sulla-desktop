// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { DesktopRelayTerminalDelivery } from './DesktopRelayTerminalDelivery';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';
import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
import { logVoiceSpan } from '@pkg/agent/utils/voiceTurn';

import type { DesktopRelayConversationOutbox } from './DesktopRelayConversationOutbox';
import type { DesktopRelayAgentChannel, DesktopRelayChatPorts, DesktopRelayLog } from './DesktopRelayPorts';
import type { DesktopRelayTurnScribe } from './DesktopRelayTurnScribe';
import { MacLinkChatEgressGuard } from '@pkg/main/macLink/chat/MacLinkChatEgressGuard';
import { MacLinkChatHistoryRedactor } from '@pkg/main/macLink/chat/MacLinkChatHistoryRedactor';
import type { MacLinkChatDispatchRepository } from '@pkg/main/macLink/chat/Repositories/MacLinkChatDispatchRepository';

// Local WebSocket channel that BackendGraphWebSocketService watches for
// mobile-originated chats. Must match the constant in that file.
export const MOBILE_RELAY_CHANNEL = 'mobile-relay';

const RICH_CARD_KINDS: readonly string[] = ['tool_question', 'tool_approval', 'citation', 'file_patch', 'proactive', 'workflow_document', 'sub_agent_activity', 'html', 'tool'];

interface AgentChannelMessage { type: string; data?: unknown }

/**
 * Translates what the agent emits on the local `mobile-relay` channel
 * (streaming tokens, activity, committed assistant text, tool cards, graph
 * completion) into the frames mobile understands, scribing every committed
 * turn before it is sent.
 *
 * - `assistant_message kind=streaming` carries the agent's accumulated buffer
 *   each tick; mobile replaces its streamBuffer with each `chunk` delta, so
 *   the full snapshot is shipped.
 * - `kind=thinking` is activity (tool use, reasoning) → `activity`.
 * - `kind=progress` (the default) is the authoritative text for one loop
 *   iteration → committed as its own `message`.
 * - `transfer_data content='graph_execution_complete'` is the real end of the
 *   run → `done`. Emitting `done` earlier closes the mobile socket mid-turn.
 *
 * Frames are processed in order per thread, so a slow scribe cannot let
 * `done` overtake a segment or stall other chats.
 */
export class DesktopRelayAgentBridge {
  private readonly pairedCardRedactor = new MacLinkChatHistoryRedactor(new MacLinkChatEgressGuard());
  private bridged = false;
  // Per-thread state, keyed by thread_id so two simultaneous mobile
  // conversations don't corrupt each other.
  private readonly streamedByThread = new Map<string, string>();
  private readonly finalTextByThread = new Map<string, string>();
  private readonly lastActivityByThread = new Map<string, string>();
  // Id of the most recent committed assistant turn, so `done` can reuse it
  // instead of making mobile persist the same text under a second id.
  private readonly lastCommittedIdByThread = new Map<string, string>();
  private readonly graphOutcome = new Map<string, string>();
  private readonly commitFailed = new Set<string>();
  private readonly producerIdentityByThread = new Map<string, ProducerIdentity>();
  private readonly queues = new Map<string, Promise<void>>();

  constructor(
    private readonly channel: () => DesktopRelayAgentChannel,
    private readonly outbox: DesktopRelayConversationOutbox,
    private readonly scribe: DesktopRelayTurnScribe,
    private readonly cards: Pick<DesktopRelayChatPorts, 'registerMobileCard' | 'allowScopedHistory'>,
    private readonly deviceId: () => Promise<string>,
    private readonly log: DesktopRelayLog,
    private readonly terminalDelivery?: Pick<DesktopRelayTerminalDelivery, 'record'>,
    private readonly pairedDispatches?: MacLinkChatDispatchRepository,
  ) {}

  /** Install the one-time subscription to the mobile-relay channel. Idempotent. */
  ensureBridged(): void {
    if (this.bridged) return;
    this.bridged = true;
    const channel = this.channel();
    channel.connect(MOBILE_RELAY_CHANNEL);
    channel.onMessage(MOBILE_RELAY_CHANNEL, message => this.enqueue(message));
  }

  private enqueue(msg: AgentChannelMessage): Promise<void> {
    const threadId = typeof (msg.data as any)?.thread_id === 'string' ? (msg.data as any).thread_id : '';
    const next = (this.queues.get(threadId) ?? Promise.resolve()).then(() => this.handle(msg));
    const settled = next.catch((error) => {
      if (threadId && this.outbox.activeRun(threadId)) this.commitFailed.add(threadId);
      this.log.warn('[DesktopRelay] Mobile bridge frame failed:', error);
    });
    this.queues.set(threadId, settled);
    settled.then(() => { if (this.queues.get(threadId) === settled) this.queues.delete(threadId); });
    return settled;
  }

  private async handle(msg: AgentChannelMessage): Promise<void> {
    const threadId = (msg.data as any)?.thread_id;
    if (typeof threadId !== 'string' || !this.outbox.activeRun(threadId)) return;
    if (msg.type === 'relay_dispatch_complete') {
      const data = msg.data as { relayRunId?: string; outcome?: string };
      if (data.relayRunId !== this.outbox.activeRun(threadId)) return;
      if (!threadId.startsWith('remote_')) {
        return this.finish(threadId, data.outcome === 'accepted' ? this.graphOutcome.get(threadId) || 'completed' : data.outcome || 'failed');
      }
      const observed = data.outcome === 'accepted' ? this.graphOutcome.get(threadId) : data.outcome;
      const outcome = observed === 'stopped' || observed === 'completed' ? observed
        : ['error', 'failed', 'max_loops', 'max_iterations'].includes(observed ?? '') ? 'failed' : 'unknown';
      return this.finish(threadId, outcome);
    }
    if (msg.type === 'speak_dispatch') return this.handleSpeak(msg.data);
    if (msg.type === 'progress') return this.handleToolProgress(msg.data);
    if (msg.type === 'assistant_message') return this.handleAssistantMessage(msg.data);
    if (msg.type === 'transfer_data') return this.handleTransferData(msg.data);
    // thread_created: mobile uses its own conversationId scheme; nothing to plumb back.
  }

  /**
   * Commit one finished text segment as its own assistant turn. Scribe before
   * the WS send; the id is derived here so mobile persists under this SAME id.
   * `spoken` marks a <speak> sentence mobile reads aloud on arrival.
   */
  private async commitAssistantText(threadId: string, text: string, spoken = false, producerIdentity?: ProducerIdentity): Promise<void> {
    const ts = new Date().toISOString();
    const run = this.outbox.activeRun(threadId);
    const id = run && producerIdentity
      ? this.scribe.deriveProducerId(threadId, run, producerIdentity)
      : this.scribe.deriveId(threadId, 'assistant', text, ts);
    const binding = run ? this.outbox.scopedBinding(threadId, run) : undefined;
    if (threadId.startsWith('remote_') && !binding && !this.isPairedMacThread(threadId)) return;
    const delivery = binding && run && await this.cards.allowScopedHistory?.() === true ? { ...binding, run } : undefined;
    await this.scribe.scribe(threadId, 'assistant', text, { id, ts, ...(delivery ? { delivery } : {}) });
    this.lastActivityByThread.delete(threadId);
    this.finalTextByThread.set(threadId, text);
    this.streamedByThread.delete(threadId);
    this.lastCommittedIdByThread.set(threadId, id);
    this.outbox.sendChatFrame(threadId, { type: 'message', content: text, id, ...(spoken ? { spoken: true } : {}) });
  }

  private async sendCard(threadId: string, card: Record<string, unknown>): Promise<void> {
    const rawContent = JSON.stringify({ sullaCard: card });
    const content = this.isPairedMacThread(threadId) ? this.pairedCardRedactor.toolCardContent(rawContent) : rawContent;
    if (!content) return;
    const id = await this.scribe.scribeDerived(threadId, 'tool', content);
    this.outbox.sendChatFrame(threadId, { type: 'card', content, id });
  }

  private async handleSpeak(raw: unknown): Promise<void> {
    const data = (raw && typeof raw === 'object') ? (raw as any) : {};
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    const text = typeof data.text === 'string' ? data.text.trim() : '';
    if (threadId && text) {
      const identity = this.scribe.readProducerIdentity(data);
      await this.commitAssistantText(threadId, text, true, identity);
      logVoiceSpan(data.voiceTurnId, 'desktop.speak_relayed', { size: text.length });
    }
  }

  private async handleToolProgress(raw: unknown): Promise<void> {
    const data = (raw || {}) as any;
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    if (!threadId || (threadId.startsWith('remote_') && !this.isPairedMacThread(threadId))
        || !['tool_call', 'tool_result'].includes(data.phase)) return;
    await this.sendCard(threadId, { version: 1, kind: 'tool', deviceId: await this.deviceId(), toolCard: {
      toolName: data.toolName || 'Tool', status: data.phase === 'tool_call' ? 'running' : data.success === false ? 'failed' : 'success',
      args: data.args, result: data.result, error: data.error,
    } });
  }

  private async handleAssistantMessage(raw: unknown): Promise<void> {
    const data = (raw && typeof raw === 'object') ? (raw as any) : {};
    const kind = typeof data.kind === 'string' ? data.kind : '';
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    const producerIdentity = this.scribe.readProducerIdentity(data);
    if (threadId && producerIdentity && ['streaming', 'streaming_complete', 'progress', ''].includes(kind)) {
      this.producerIdentityByThread.set(threadId, producerIdentity);
    }
    if (threadId && RICH_CARD_KINDS.includes(kind)) {
      const pairedMac = this.isPairedMacThread(threadId);
      if (threadId.startsWith('remote_') && !pairedMac) return;
      if (!pairedMac) await this.cards.registerMobileCard(threadId, kind, data);
      // Persist a versioned envelope through the existing durable history path.
      // Never serialize arbitrary event metadata, tokens or execution context.
      await this.sendCard(threadId, { version: 1, kind, deviceId: await this.deviceId(), content: data.content || '',
        toolQuestion: data.toolQuestion, toolApproval: data.toolApproval, citations: data.citations,
        filePatch: data.filePatch, workflow: data.workflow, headline: data.headline, body: data.body,
        toolCard: data.toolCard, subAgentActivity: data.subAgentActivity });
      return;
    }
    if (kind === 'streaming_complete') {
      // Segment boundary: commit the segment now. Streaming-only providers
      // never send a `progress` for these, so without this only the run's
      // last segment ever reached mobile's thread.
      const segment = threadId ? this.streamedByThread.get(threadId) : undefined;
      if (threadId && segment) await this.commitAssistantText(threadId, segment, false, producerIdentity ?? this.producerIdentityByThread.get(threadId));
      return;
    }
    const content = typeof data.content === 'string' ? data.content : '';
    if (!content) return;
    if (!threadId) {
      this.log.warn(`[DesktopRelay] Dropping ${ kind || 'assistant' } frame without thread_id/conversationId`);
      return;
    }
    // Defense-in-depth: a final strip guarantees no protocol wrapper slips through.
    const stripped = stripProtocolTags(content);
    if (!stripped) return;

    if (kind === 'thinking') {
      if (threadId.startsWith('remote_')) return;
      // Tool-use / reasoning indicator. De-dup consecutive duplicates, and
      // scribe it so history shows what the agent did, not just what it said.
      if (stripped === this.lastActivityByThread.get(threadId)) return;
      this.lastActivityByThread.set(threadId, stripped);
      await this.scribe.scribe(threadId, 'tool', stripped);
      this.outbox.sendChatFrame(threadId, { type: 'activity', message: stripped });
      return;
    }
    if (kind === 'streaming') {
      // Ship the full snapshot in `delta`; mobile replaces its buffer each tick.
      const prev = this.streamedByThread.get(threadId) ?? '';
      if (stripped === prev) return; // no-op tick
      this.streamedByThread.set(threadId, stripped);
      this.outbox.sendChatFrame(threadId, { type: 'chunk', delta: stripped });
      return;
    }
    if (kind === 'progress' || kind === '') {
      // Identity, never text, determines whether two outputs are the same reply.
      await this.commitAssistantText(threadId, stripped, false, producerIdentity ?? this.producerIdentityByThread.get(threadId));
    }
    // Any other kind (e.g. thinking_complete) — intentionally ignored.
  }

  private async handleTransferData(raw: unknown): Promise<void> {
    const data = (raw && typeof raw === 'object') ? (raw as any) : {};
    const content = typeof data.content === 'string' ? data.content : '';
    if (content !== 'graph_execution_complete') return;
    const threadId = typeof data.thread_id === 'string' ? data.thread_id : '';
    if (!threadId) {
      this.log.warn('[DesktopRelay] Dropping done frame without thread_id/conversationId');
      return;
    }
    const reason = typeof data.stopReason === 'string' ? data.stopReason : threadId.startsWith('remote_') ? 'unknown' : 'completed';
    this.graphOutcome.set(threadId, threadId.startsWith('remote_') && data.waitingForUser && reason === 'completed' ? 'unknown' : reason);
  }

  private async finish(threadId: string, outcome: string): Promise<void> {
    const runId = this.outbox.activeRun(threadId);
    if (!runId) return;
    const binding = this.outbox.scopedBinding(threadId, runId);
    let terminal: Record<string, unknown>;
    // A graph outcome is independent of transcript persistence. Retry only
    // this status, never assistant text or another execution.
    const statusCommitted = binding && (outcome === 'completed' || outcome === 'failed' || outcome === 'stopped')
      ? await this.terminalDelivery?.record({ ...binding, thread: threadId, run: runId, outcome })
      : undefined;
    try {
      // A failed turn write is not completed live. The existing history
      // store remains the only source for recovery.
      if (this.commitFailed.has(threadId)) throw new Error('relay_history_unavailable');
      const trailing = this.streamedByThread.get(threadId);
      if (outcome !== 'stopped' && trailing) await this.commitAssistantText(threadId, trailing, false, this.producerIdentityByThread.get(threadId));
      const finalText = this.finalTextByThread.get(threadId) ?? '';
      const id = this.lastCommittedIdByThread.get(threadId);
      const pairedMac = this.isPairedMacThread(threadId);
      if (threadId.startsWith('remote_') && outcome !== 'unknown' && !statusCommitted && !pairedMac) throw new Error('relay_history_unavailable');
      const eventId = threadId.startsWith('remote_') && !pairedMac ? undefined
        : await this.scribe.scribeDerived(threadId, 'tool', JSON.stringify({
          sullaCard: { version: 1, kind: 'run_outcome', runId, outcome },
        }));
      terminal = outcome === 'stopped'
        ? { type: 'stopped', outcome, eventId }
        : { type: 'done', content: finalText, id, outcome, eventId };
    } catch {
      terminal = { type: 'error', reason: 'relay_history_unavailable' };
    }
    this.streamedByThread.delete(threadId);
    this.finalTextByThread.delete(threadId);
    this.lastActivityByThread.delete(threadId);
    this.lastCommittedIdByThread.delete(threadId);
    this.producerIdentityByThread.delete(threadId);
    this.graphOutcome.delete(threadId);
    this.commitFailed.delete(threadId);
    if (this.isPairedMacThread(threadId) && terminal.type !== 'error' && this.pairedDispatches) {
      try { await this.pairedDispatches.markCompleted(await this.deviceId(), threadId, runId) }
      catch { this.log.warn('[DesktopRelay] Paired chat dispatch completion could not be recorded') }
    }
    this.outbox.completeRun(threadId, terminal);
  }

  private isPairedMacThread(threadId: string): boolean {
    return threadId.startsWith('remote_') && this.outbox.hasSecureRoute(threadId);
  }
}
