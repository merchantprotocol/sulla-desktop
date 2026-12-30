// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseNode } from './BaseNode';
import { runSubconsciousMiddleware } from '../middleware/SubconsciousMiddleware';
import { throwIfAborted } from '../services/AbortService';
import { AGENT_ERROR_MESSAGE_PREFIX, detectAgentNodeError } from '../workflow/agentNodeError';
import { isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { QuotaWaitParkingPolicy } from '../services/QuotaWaitParkingPolicy';
import { TurnOutputCounter } from '../services/TurnOutputCounter';
import { OverheardTurnPolicy } from '../utils/OverheardTurnPolicy';
import { isOverheardProtocolTurn, stripProtocolTags, stripProtocolTagsForUi, unwrapFormattedDoneReply } from '../utils/stripProtocolTags';
import { DeliveredSteerLedger } from '../utils/DeliveredSteerLedger';
import { markSteerDelivered, pendingSteers, requeuePendingSteers } from '../utils/steerChannel';
import { logVoiceSpan } from '../utils/voiceTurn';
import { TurnHopTiming } from '../utils/turnHopTiming';
import Logging from '@pkg/utils/logging';

import type { NodeRunPolicy } from './BaseNode';
import type { ProducerIdentity } from '../types/ProducerIdentity';
import type { BaseThreadState, NodeResult } from './Graph';
import type { ChatMessage, NormalizedResponse } from '../languagemodels/BaseLanguageModel';

// Dedicated perf-timing log (perf.log) — routes via the Logging facility so it
// actually lands in a readable file (raw console.log in the agent does not).
const perf = Logging.perf;

// ============================================================================
// AGENT PROMPT — Now section-based via SystemPromptBuilder.
// Inline constants removed; content migrated to prompts/sections/*.ts.
// ============================================================================

const AGENT_DONE_XML_REGEX = /<AGENT_DONE>([\s\S]*?)<\/AGENT_DONE>/i;
const AGENT_BLOCKED_XML_REGEX = /<AGENT_BLOCKED>([\s\S]*?)<\/AGENT_BLOCKED>/i;
const BLOCKER_REASON_XML_REGEX = /<BLOCKER_REASON>([\s\S]*?)<\/BLOCKER_REASON>/i;
const UNBLOCK_REQUIREMENTS_XML_REGEX = /<UNBLOCK_REQUIREMENTS>([\s\S]*?)<\/UNBLOCK_REQUIREMENTS>/i;
const AGENT_CONTINUE_XML_REGEX = /<AGENT_CONTINUE>([\s\S]*?)<\/AGENT_CONTINUE>/i;
const STATUS_REPORT_XML_REGEX = /<STATUS_REPORT>([\s\S]*?)<\/STATUS_REPORT>/i;
const NEEDS_USER_INPUT_REGEX = /Needs user input:\s*(yes|no)/i;
const NO_ANSWER_DIAGNOSTIC = "I couldn't produce a reply for this turn.";

// ============================================================================
// AGENT NODE
// ============================================================================

/**
 * Agent Node - Independent single-thread executor
 *
 * Purpose:
 *   - Works directly with user messages in a single conversation thread
 *   - No reasoning node, no critic node, no planner dependency
 *   - Full tool access via BaseNode
 *   - Self-contained: reads user messages, executes with tools, responds
 *
 * Design:
 *   - System prompt = AGENT_PROMPT (self-contained directive)
 *   - Tools enabled — agent has full tool access
 *   - Uses the graph message thread directly (no separate lane)
 *   - Loops on itself until DONE or BLOCKED
 */
export class AgentNode extends BaseNode {
  constructor(overheardPolicy: OverheardTurnPolicy = new OverheardTurnPolicy()) {
    super('agent', 'Agent', undefined, undefined, undefined, overheardPolicy);
  }

  async execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> {
    const startTime = Date.now();
    const turnReceivedAt = Date.now();
    (state.metadata as any).__turnReceivedAt = turnReceivedAt;
    // Only a fresh user turn starts a new timing record; tool-call loop iterations append to nothing.
    const isFreshTurn = ((state.metadata as any).consecutiveSameNode ?? 0) === 0;
    if (isFreshTurn) TurnHopTiming.begin(state, turnReceivedAt);
    TurnHopTiming.mark(state, 'AgentNode.execute.entry');
    const preModelPhases: Record<string, number> = {};
    const phaseStart = () => Date.now();

    // Emit an immediate thinking heartbeat so the UI shows activity within
    // milliseconds of the user sending a message, then keep that same bubble
    // open for recall/progress/model activity. Real output or graph completion
    // closes it; closing it here creates a separate one-line "Thinking..."
    // bubble above the rest of the turn's thinking.
    const _isFirstEntry = ((state.metadata as any).consecutiveSameNode ?? 0) === 0;
    const _inWorkflow   = (state.metadata as any).workflowNodeId || (state.metadata as any).activeWorkflow || (state.metadata as any).scopedWorkflowId;
    const _inputSource = String((state.metadata as any).inputSource || '');
    const _isConversationalistVoice = String((state.metadata as any).agentId || state.metadata.wsChannel || '') === 'conversationalist'
      && (_inputSource === 'microphone' || _inputSource === 'voice');
    // Voice output has its own immediate <speak> path. Avoid a transient text/
    // activity bubble here so an overheard turn can remain truly invisible.
    const thinkingStart = phaseStart();
    if (_isFirstEntry && !_inWorkflow && !_isConversationalistVoice) {
      console.log(`[ThinkingTrace] AgentNode emit "Thinking…" (threadId=${ state.metadata.threadId }, wsChannel=${ state.metadata.wsChannel })`);
      await this.wsChatMessage(state, 'Thinking…', 'assistant', 'thinking');
    }
    preModelPhases.thinkingMessage = Date.now() - thinkingStart;

    // ----------------------------------------------------------------
    // 1. BUILD SYSTEM PROMPT
    // ----------------------------------------------------------------
    // Determine chat mode for voice section injection
    const controller = this.getChatController();
    const chatMode = this.overheardPolicy.resolveChatMode(state);
    controller.setMode(chatMode);

    // Build system prompt via section-based builder.
    // All sections (soul, workspace, tooling, voice mode, completion wrappers,
    // channel awareness, etc.) are composed by SystemPromptBuilder.
    const enrichStart = phaseStart();
    const enrichedPrompt = await this.enrichPrompt('', state, {
      chatMode,
    });
    preModelPhases.enrichPrompt = Date.now() - enrichStart;
    const promptSectionTimings = (state.metadata as any).__promptSectionTimings as Array<{ id: string; durationMs: number }> | undefined;

    // Run subconscious middleware for summarization, memory recall, and skill recall.
    // Recall context is merged into the last assistant message so the
    // primary agent treats it as its own knowledge, not external info.
    // Skip during tool-call loops (consecutiveSameNode > 0) — only run
    // on fresh user turns to avoid redundant LLM calls.
    // Also skipped inside workflow runs (see the gate at the top of
    // runSubconsciousMiddleware) so routines aren't slowed by recall work on
    // every orchestrator turn.
    const isToolCallLoop = ((state.metadata as any).consecutiveSameNode ?? 0) > 0;


    let subconsciousMs = 0;
    if (!isToolCallLoop) {
      const subStart = phaseStart();
      const observationSettingStart = phaseStart();
      const includeObservations = await this.shouldInjectObservationsForAgent(state);
      preModelPhases.observationSettings = Date.now() - observationSettingStart;
      await runSubconsciousMiddleware(state, {
        includeObservations,
        // Surface each subconscious launch/completion as a thinking line.
        // The mobile relay translates these into activity frames, so the
        // phone's status line moves during the (unbounded) recall wait
        // instead of freezing on the initial "Thinking…".
        onProgress: _isConversationalistVoice
          ? undefined
          : (message) => { void this.wsChatMessage(state, message, 'assistant', 'thinking') },
      });
      subconsciousMs = Date.now() - subStart;
      preModelPhases.subconscious = subconsciousMs;
      logVoiceSpan((state.metadata as any).voiceTurnId, 'desktop.subconscious_done', { durationMs: subconsciousMs });
      perf.log(`[TurnPhase] threadId=${ (state.metadata as any).threadId } turnReceivedToSubconsciousDoneMs=${ Date.now() - turnReceivedAt }`);
    }

    // Inject the compact per-turn <turn_context> block (current time, agent
    // roster, voice directive) into the latest user message. This replaced
    // the system prompt's dynamic tier so the prompt stays byte-stable.
    // Fresh turns only — tool-call loops reuse the block injected when the
    // turn started (injectTurnContext is also internally idempotent).
    if (!isToolCallLoop) {
      const injectStart = phaseStart();
      await this.injectTurnContext(state, { chatMode });
      preModelPhases.injectTurnContext = Date.now() - injectStart;
    }

    const contextInjectionStart = phaseStart();
    this.injectSubconsciousAssistantContext(state);
    preModelPhases.subconsciousContextInjection = Date.now() - contextInjectionStart;

    // ----------------------------------------------------------------
    // 2. EXECUTE — LLM reads conversation, calls tools, responds
    // ----------------------------------------------------------------
    // This timestamp marks the actual hand-off into normalizedChat/CLI setup.
    // The corresponding CLI setup/first-token spans are logged by the model layer.
    if (!isToolCallLoop) {
      perf.log(`[PreModelTiming] threadId=${ (state.metadata as any).threadId } totalMs=${ Date.now() - turnReceivedAt } handoffAtMs=${ Date.now() - turnReceivedAt } phases=[${ Object.entries(preModelPhases).map(([name, ms]) => `${ name }=${ ms }ms`).join(', ') }] enrichPrompt.sections=[${ (promptSectionTimings || []).map(({ id, durationMs }) => `${ id }=${ durationMs }ms`).join(', ') }]`);
    }
    const agentResult = await this.executeAgent(enrichedPrompt, state);

    // If aborted while the LLM was responding, stop immediately —
    // don't process the result or let the graph loop back.
    throwIfAborted(state, 'Agent execution aborted after LLM response');

    const agentResultText = typeof agentResult === 'string' ? agentResult : '';
    const lastMessage = Array.isArray(state.messages) ? state.messages[state.messages.length - 1] : undefined;
    const executionError = detectAgentNodeError(
      lastMessage?.role === 'assistant' ? lastMessage : undefined,
      agentResultText,
    );
    const agentOutcome = executionError
      ? {
        status:              'blocked' as const,
        summary:             executionError,
        statusReport:        null,
        blockerReason:       (state.metadata as any).agent?.blocker_reason ?? executionError,
        unblockRequirements: null,
      }
      : this.extractAgentOutcome(agentResultText);
    let userVisibleResultText = executionError
      ? agentResultText
      : this.toUserVisibleAgentMessage(agentResultText, agentOutcome, state);
    const replyTurnStartIndex = this.getReplyTurnStartIndex(state);
    const replyTurnMessage = replyTurnStartIndex === null ? null : state.messages[replyTurnStartIndex - 1] as any;
    const replyTurnId = typeof replyTurnMessage?.id === 'string' && replyTurnMessage.id.trim()
      ? replyTurnMessage.id.trim()
      : null;
    const isTerminalWithoutReply = agentOutcome.status === 'done'
      || (agentOutcome.status === 'in_progress' && !state.metadata.hadToolCalls);
    const missingInteractiveReply = isTerminalWithoutReply
      && !userVisibleResultText.trim()
      && this.requiresVisibleInteractiveReply(state, replyTurnId, replyTurnMessage)
      && !this.hasCurrentTurnAssistantReply(state, replyTurnStartIndex)
      && !this.hasDeliveredInlineFileReferenceForCurrentTurn(state, replyTurnId)
      && !this.hasExplicitAlternateDisposition(state, agentResultText);

    if (missingInteractiveReply) {
      userVisibleResultText = NO_ANSWER_DIAGNOSTIC;
      new TurnOutputCounter(state.metadata as any).record();
      // The model response may have completed without a streamable final text.
      // Surface the diagnostic, but keep the terminal outcome so tools aren't
      // re-run in an attempt to manufacture another answer.
      try {
        await this.wsChatMessage(state, userVisibleResultText, 'assistant', 'text', {
          standaloneReply: true,
          agentReporting:  'brief',
        });
      } catch (error) {
        console.warn('[AgentNode] Failed to emit missing-reply diagnostic:', error);
      }
    }

    if (agentOutcome.status === 'continue' && agentOutcome.statusReport) {
      try {
        await this.wsChatMessage(state, agentOutcome.statusReport, 'assistant', 'status_report');
      } catch (error) {
        console.warn('[AgentNode] Failed to emit status_report:', error);
      }
    } else if (
      (agentOutcome.status === 'done' || agentOutcome.status === 'blocked')
      && !isOverheardProtocolTurn(agentResultText)
    ) {
      try {
        await this.wsChatMessage(state, '', 'assistant', 'status_report', { clearStatusReport: true });
      } catch (error) {
        console.warn('[AgentNode] Failed to clear status_report:', error);
      }
    }

    // Store outcome on metadata
    const statusNote = this.toOneLineStatusNote(
      agentOutcome.statusReport ||
      agentOutcome.blockerReason ||
      agentOutcome.summary ||
      '',
    );

    (state.metadata as any).agent = {
      ...((state.metadata as any).agent || {}),
      status:               agentOutcome.status,
      status_report:        agentOutcome.statusReport,
      blocker_reason:       agentOutcome.blockerReason,
      unblock_requirements: agentOutcome.unblockRequirements,
      status_note:          statusNote,
      response:             missingInteractiveReply
        ? userVisibleResultText
        : agentOutcome.status === 'done'
          ? (userVisibleResultText || stripProtocolTags(agentResultText))
          : null,
      updatedAt:            Date.now(),
    };

    // When the agent reports done or blocked, mark the cycle as complete
    // so the graph loop doesn't restart when the response is processed.
    if (agentOutcome.status === 'done') {
      state.metadata.cycleComplete = true;
    }

    // When the agent is blocked, decide how to pause based on context:
    // - Primary agent (direct user conversation): wait for user input
    // - Sub-agent (heartbeat/workflow): bubble blocker to orchestrator
    if (agentOutcome.status === 'blocked') {
      state.metadata.cycleComplete = true;
      if (state.metadata.isSubAgent) {
        // Sub-agent: don't wait for user — the orchestrator will read
        // blocker_reason / unblock_requirements from agent metadata
        console.log(`[AgentNode] Sub-agent blocked — deferring to orchestrator. Reason: ${ agentOutcome.blockerReason }`);
      } else {
        state.metadata.waitingForUser = true;
      }
    }

    if (statusNote) {
      await this.updateAgentStatusNote(state, statusNote);
    }

    // Push assistant response to conversation thread
    // appendResponse already stores native content arrays (including text+tool_use),
    // so only push here if the text isn't already present in the last message.
    if (userVisibleResultText) {
      if (!Array.isArray(state.messages)) {
        state.messages = [];
      }
      const normalizedUserVisibleResult = userVisibleResultText.trim();
      const currentTurnMessages = replyTurnStartIndex === null
        ? state.messages
        : state.messages.slice(replyTurnStartIndex);

      const alreadyStored = currentTurnMessages.some((msg: any) => {
        if (msg.role !== 'assistant') return false;
        // Match string content (strip protocol tags so raw responses match their stripped counterparts)
        if (typeof msg.content === 'string' && stripProtocolTagsForUi(msg.content).trim() === normalizedUserVisibleResult) return true;
        // Match text inside native content arrays (e.g. [{ type: 'text', text: '...' }, { type: 'tool_use', ... }])
        if (Array.isArray(msg.content)) {
          return msg.content.some((block: any) =>
            block?.type === 'text' && typeof block.text === 'string' && stripProtocolTagsForUi(block.text).trim() === normalizedUserVisibleResult,
          );
        }
        return false;
      });

      if (normalizedUserVisibleResult && !alreadyStored) {
        state.messages.push({
          role:     'assistant',
          content:  normalizedUserVisibleResult,
          metadata: {
            nodeId:    this.id,
            nodeName:  this.name,
            kind:      'agent_result',
            timestamp: Date.now(),
          },
        } as ChatMessage);
        this.bumpStateVersion(state);
      }
      // Text already dispatched to UI in executeAgent() before tool execution
    }

    // Backstop against replaying delivered input: a pending steer that is a
    // copy of something an earlier prompt already delivered (same job message,
    // inbox message, wait wake or human send id) is settled as
    // delivered here instead of forcing another turn that re-sends it.
    const deliveredSteers = DeliveredSteerLedger.of(state as any);
    deliveredSteers.recordDelivered(state.messages as ChatMessage[]);
    const { replayed } = deliveredSteers.partition(pendingSteers(state as any));
    for (const steer of replayed) markSteerDelivered(steer);
    if (replayed.length) {
      console.log(`[AgentNode] ${ replayed.length } steer message(s) were already delivered in an earlier prompt — not replaying them`);
    }

    // A "Send now" steer the model never saw (it raced the final answer, or
    // the provider can't take input mid-turn) must not die here. Put it after
    // the reply and go around again so the next turn answers it.
    const unseenSteers = executionError ? 0 : requeuePendingSteers(state as any);
    if (unseenSteers > 0) {
      console.log(`[AgentNode] ${ unseenSteers } steer message(s) not yet seen by the model — continuing the run`);
      agentOutcome.status = 'continue';
      (state.metadata as any).agent = { ...((state.metadata as any).agent || {}), status: 'continue' };
      state.metadata.cycleComplete = false;
      state.metadata.waitingForUser = false;
      this.bumpStateVersion(state);
    }

    // ----------------------------------------------------------------
    // 3. LOG
    // ----------------------------------------------------------------
    const executionTimeMs = Date.now() - startTime;
    console.log(`[AgentNode] Complete — status: ${ agentOutcome.status } in ${ executionTimeMs }ms`);

    return { state, decision: { type: 'next' } };
  }

  // ======================================================================
  // AGENT EXECUTION
  // ======================================================================

  private async executeAgent(
    systemPrompt: string,
    state: BaseThreadState,
  ): Promise<string | null> {
    TurnHopTiming.mark(state, 'AgentNode.executeAgent.entry');
    try {
      const policy: Required<NodeRunPolicy> = {
        messageSource:           'graph',
        persistAssistantToGraph: true,
      };

      // Find the last assistant message in the CURRENT turn BEFORE the LLM call (for dedup).
      // Stop at any non-tool user message so consecutive identical replies across separate
      // turns (such as repeated heartbeat check-ins) are never dropped as duplicates.
      // Content may be a string OR a native content array (when tool_use blocks are present).
      let lastAssistantText: string | null = null;
      TurnHopTiming.mark(state, 'AgentNode.lastAssistantText.scan.start');
      for (let i = state.messages.length - 1; i >= 0; i--) {
        const msg = state.messages[i] as any;
        if (msg.role === 'user') {
          const isToolResult = msg.metadata?.kind === 'tool_result'
            || (Array.isArray(msg.content) && msg.content.some((block: any) => block?.type === 'tool_result'));
          if (!isToolResult) break;
          continue;
        }
        if (msg.role === 'assistant') {
          if (typeof msg.content === 'string') {
            lastAssistantText = stripProtocolTagsForUi(msg.content).trim();
          } else if (Array.isArray(msg.content)) {
            // Extract text from native content blocks: [{ type: 'text', text: '...' }, { type: 'tool_use', ... }]
            const textParts = (msg.content as any[])
              .filter((b: any) => b?.type === 'text' && typeof b.text === 'string')
              .map((b: any) => b.text);
            if (textParts.length > 0) {
              lastAssistantText = stripProtocolTagsForUi(textParts.join('\n')).trim();
            }
          }
          break;
        }
      }
      TurnHopTiming.mark(state, 'AgentNode.lastAssistantText.scan.end', state.messages.length);

      TurnHopTiming.mark(state, 'AgentNode.normalizedChat.start');
      const reply = await this.normalizedChat(state, systemPrompt, {
        temperature:      0.2,
        nodeRunPolicy:    policy,
        // Forward any per-agent tool allowlist (e.g. the heartbeat's native
        // set, which omits the interactive tools). Undefined for the standard
        // user chat, so its dynamic tool discovery is unchanged.
        allowedToolNames: (state.metadata as any).allowedToolNames,
      });
      TurnHopTiming.mark(state, 'AgentNode.normalizedChat.end');

      if (!reply) return null;

      // normalizedChat short-circuits when this graph cycle has already
      // persisted an assistant response. That content is returned only so the
      // graph can close cleanly; it must never be emitted or logged again.
      if (reply.metadata.reusedAssistantMessage) {
        return reply.content || null;
      }

      // Emit text to the UI BEFORE tool execution so text appears before tool cards.
      // Dedup: skip if streaming already sent this content to the UI, or if 100%
      // identical to the immediately previous assistant message (AGENT_CONTINUE
      // causes a second LLM turn that regenerates identical text).
      const agentOutcome = this.extractAgentOutcome(reply.content);
      const userVisibleText = this.toUserVisibleAgentMessage(reply.content, agentOutcome, state);
      const producer = (reply.metadata as any).producer as ProducerIdentity | undefined;
      if (userVisibleText?.trim()) {
        const isDuplicate = lastAssistantText !== null &&
          lastAssistantText === userVisibleText.trim();
        const alreadyStreamed = !!reply.metadata.streamingEmitted;
        if (!isDuplicate && !alreadyStreamed) {
          await this.wsChatMessage(state, userVisibleText, 'assistant', 'text', {
            standaloneReply: true, // This provider call emitted no UI stream to reconcile.
            ...(producer ? { producer } : {}),
            replyAttribution: this.recordedReplyAttribution(state, reply.metadata.model),
            agentReporting: this.replyReporting(reply.content),
          });
        } else if (!isDuplicate) {
          // UI already has this text from streaming chunks (which are
          // excluded from conversation logging as noise) — still persist
          // the assembled text so the conversation log isn't blank.
          this.logConversationMessage(state, 'assistant', userVisibleText, producer ? { producer } : undefined);
        }
      }

      // Now execute tool calls — tool cards appear after text in the UI
      await this.processPendingToolCalls(state, reply);

      // return_result owns delegated completion. End this graph turn immediately
      // instead of asking the provider for a redundant final message after the
      // contract is already durable and delivered.
      if ((state.metadata as any).delegatedContractReturned) {
        return '<AGENT_DONE>\nContract returned to the parent.\n</AGENT_DONE>';
      }

      return reply.content || null;
    } catch (error) {
      // A valid returned contract wins over any later provider/container loss.
      // The result is already durable; publishing a failure banner here would
      // turn a successful child into a false failed request in the parent chat.
      if ((state.metadata as any).delegatedContractReturned) {
        console.warn('[AgentNode] Ignoring post-return execution error:', error instanceof Error ? error.message : String(error));
        return '<AGENT_DONE>\nContract returned to the parent.\n</AGENT_DONE>';
      }

      // Re-throw abort errors so they propagate to the graph loop
      if ((error as any)?.name === 'AbortError') throw error;
      // A vanished agent container is infrastructure loss. The conversation owner
      // rebuilds the container and retries this turn; a chat banner here hid that retry.
      if (isContainerLifecycleLost(error)) throw error;

      const errorMsg = error instanceof Error ? error.message : String(error);
      console.error('[AgentNode] Execution failed:', errorMsg);

      // The model diagnostics layer records the provider wait before this
      // catch. Surface it as a durable parked state, not a generic retry hint.
      const quotaWaitPolicy = new QuotaWaitParkingPolicy();
      const quotaWait = quotaWaitPolicy.hasActiveWaitRefusal(error)
        ? await quotaWaitPolicy.recordRefusal(state, error)
        : undefined;
      if (quotaWait) {
        const statusText = quotaWait.statusText;
        const resetTime = statusText.slice(statusText.lastIndexOf(' at ') + 4);
        const unblockText = `Sulla will resume this agent automatically after the provider wait clears. Next eligible time: ${ resetTime }.`;
        quotaWaitPolicy.recordWaitState(state, quotaWait);
        state.metadata.cycleComplete = true;
        state.metadata.waitingForUser = !(state.metadata as any).isSubAgent;
        if (!quotaWait.quiet) {
          state.messages.push({ role: 'assistant', content: statusText, metadata: {
            nodeId: this.id, nodeName: this.name, kind: 'quota_wait', timestamp: Date.now(),
          } } as ChatMessage);
          await this.wsChatMessage(state, statusText, 'assistant');
        }
        return `<AGENT_BLOCKED><BLOCKER_REASON>${ statusText }</BLOCKER_REASON><UNBLOCK_REQUIREMENTS>${ unblockText }</UNBLOCK_REQUIREMENTS></AGENT_BLOCKED>`;
      }

      // Surface the error to the user instead of silently dying
      const userMessage = `${ AGENT_ERROR_MESSAGE_PREFIX }: ${ errorMsg }. Please try again or switch to a different model.`;

      // Push error as assistant message so user sees it in the chat
      state.messages.push({
        role:     'assistant',
        content:  userMessage,
        metadata: {
          nodeId:    this.id,
          nodeName:  this.name,
          kind:      'agent_error',
          timestamp: Date.now(),
        },
      } as ChatMessage);

      // Send error via WebSocket so user sees it immediately
      await this.wsChatMessage(state, userMessage, 'assistant');

      // Mark as blocked so graph takes the clean exit path (not the ambiguous in_progress path)
      (state.metadata as any).agent = {
        ...((state.metadata as any).agent || {}),
        status:         'blocked',
        blocker_reason: errorMsg,
        updatedAt:      Date.now(),
      };

      return userMessage;
    }
  }

  // ======================================================================
  // OUTCOME EXTRACTION
  // ======================================================================

  private extractAgentOutcome(resultText: string): {
    status:              'done' | 'blocked' | 'continue' | 'in_progress';
    summary:             string | null;
    statusReport:        string | null;
    blockerReason:       string | null;
    unblockRequirements: string | null;
  } {
    // Check BLOCKED first
    const blockedMatch = AGENT_BLOCKED_XML_REGEX.exec(resultText);
    if (blockedMatch) {
      const blockedBlock = String(blockedMatch[1] || '').trim();
      const blockerReasonMatch = BLOCKER_REASON_XML_REGEX.exec(blockedBlock);
      const unblockRequirementsMatch = UNBLOCK_REQUIREMENTS_XML_REGEX.exec(blockedBlock);
      const blockerReason = String(blockerReasonMatch?.[1] || '').trim() || null;
      const unblockRequirements = String(unblockRequirementsMatch?.[1] || '').trim() || null;
      const fallbackSummary = blockedBlock
        .split('\n')
        .map(line => line.trim())
        .find(Boolean) || null;

      return {
        status:       'blocked',
        summary:      blockerReason || fallbackSummary,
        statusReport: null,
        blockerReason,
        unblockRequirements,
      };
    }

    // Check DONE
    const doneMatch = AGENT_DONE_XML_REGEX.exec(resultText);
    if (doneMatch) {
      const doneBlock = String(doneMatch[1] || '').trim();
      // Strip the "Needs user input: yes/no" line to get the summary
      const summary = doneBlock
        .replace(NEEDS_USER_INPUT_REGEX, '')
        .trim()
        .split('\n').map(l => l.trim()).filter(Boolean).join(' ') || null;

      return {
        status:              'done',
        summary,
        statusReport:        null,
        blockerReason:       null,
        unblockRequirements: null,
      };
    }

    // Check CONTINUE
    const continueMatch = AGENT_CONTINUE_XML_REGEX.exec(resultText);
    if (continueMatch) {
      const continueBlock = String(continueMatch[1] || '').trim();
      const statusReportMatch = STATUS_REPORT_XML_REGEX.exec(continueBlock);
      const statusReport = statusReportMatch
        ? String(statusReportMatch[1] || '').trim() || null
        : continueBlock.split('\n').map(l => l.trim()).find(Boolean) || null;

      return {
        status:              'continue',
        summary:             statusReport,
        statusReport,
        blockerReason:       null,
        unblockRequirements: null,
      };
    }

    // No wrapper found — treat as in_progress (legacy fallback)
    return {
      status:              'in_progress',
      summary:             null,
      statusReport:        null,
      blockerReason:       null,
      unblockRequirements: null,
    };
  }

  protected override replyReporting(content: string): 'brief' | 'standard' | undefined {
    // The explicit agent outcome protocol, not reply prose, determines intent.
    const status = this.extractAgentOutcome(content).status;
    if (status === 'done' || status === 'blocked') return 'brief';
    if (status === 'continue') return 'standard';
    return undefined;
  }

  private toUserVisibleAgentMessage(
    rawResultText: string,
    outcome: {
      status:              'done' | 'blocked' | 'continue' | 'in_progress';
      summary:             string | null;
      statusReport:        string | null;
      blockerReason:       string | null;
      unblockRequirements: string | null;
    },
    state?: BaseThreadState,
  ): string {
    if (!rawResultText) {
      return '';
    }

    const visibleProse = stripProtocolTagsForUi(rawResultText).trim();
    const isOverheard = isOverheardProtocolTurn(rawResultText);

    // Voice silent turns stay completely invisible even when <AGENT_DONE> carries
    // a non-empty technical summary.
    if (this.overheardPolicy.allowsSilentOverheard(state) && isOverheard && !visibleProse) {
      return '';
    }

    const extractedOverheard = !visibleProse && isOverheard
      ? this.overheardPolicy.extractOverheardText(rawResultText)
      : '';
    const sanitizedSummary = outcome.summary ? stripProtocolTagsForUi(outcome.summary).trim() : '';
    const sanitizedStatusReport = outcome.statusReport ? stripProtocolTagsForUi(outcome.statusReport).trim() : '';
    const sanitizedBlockerReason = outcome.blockerReason ? stripProtocolTagsForUi(outcome.blockerReason).trim() : '';
    const sanitizedUnblockRequirements = outcome.unblockRequirements ? stripProtocolTagsForUi(outcome.unblockRequirements).trim() : '';

    let visibleMessage: string;
    if (outcome.status === 'done') {
      const formattedReply = unwrapFormattedDoneReply(rawResultText);
      visibleMessage = formattedReply !== null
        ? stripProtocolTagsForUi(formattedReply)
        : visibleProse || extractedOverheard || sanitizedSummary || '';
    } else if (outcome.status === 'continue') {
      visibleMessage = visibleProse || extractedOverheard;
    } else if (outcome.status === 'blocked') {
      // Preserve any prose the agent wrote before the AGENT_BLOCKED wrapper —
      // this is the agent's explanation or question to the user, critical for
      // training data and user context.
      const parts = [
        visibleProse || extractedOverheard,
        sanitizedBlockerReason,
        sanitizedUnblockRequirements,
      ]
        .filter((part): part is string => Boolean(part && part.trim()))
        .map(part => part.trim());
      if (parts.length > 0) {
        visibleMessage = parts.join('\n\n');
      } else {
        visibleMessage = 'Blocked.';
      }
    } else {
      visibleMessage = visibleProse || extractedOverheard;
    }

    return this.isNoResponseRequestedText(visibleMessage) ? '' : visibleMessage;
  }

  private toOneLineStatusNote(value: string): string | null {
    const normalized = String(value || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
    return normalized || null;
  }

  private getReplyTurnStartIndex(state: BaseThreadState): number | null {
    for (let index = state.messages.length - 1; index >= 0; index--) {
      const message = state.messages[index] as any;
      if (message?.role !== 'user') continue;

      const isToolResult = message.metadata?.kind === 'tool_result'
        || (Array.isArray(message.content) && message.content.some((block: any) => block?.type === 'tool_result'));
      if (isToolResult) continue;
      const userTurnId = typeof message.id === 'string' ? message.id.trim() : '';
      return userTurnId ? index + 1 : null;
    }
    return null;
  }

  private requiresVisibleInteractiveReply(
    state: BaseThreadState,
    currentTurnId: string | null,
    replyTurnMessage?: any,
  ): boolean {
    const metadata = state.metadata as any;
    const inputSource = String(metadata.inputSource || '').trim().toLowerCase();
    const isInteractiveSource = inputSource === 'keyboard'
      || this.overheardPolicy.isDesktopChatHeartbeatTurn(state, replyTurnMessage);
    const activeWorkflow = metadata.activeWorkflow;
    const workflowStatus = String(activeWorkflow?.status || '').trim().toLowerCase();
    const completedWorkflowStatuses = ['completed', 'done', 'failed', 'cancelled', 'stopped'];
    const workflowIsActive = !!activeWorkflow && !completedWorkflowStatuses.includes(workflowStatus);
    const workflowAwaitingInput = !!activeWorkflow?.humanInputWait
      || !!activeWorkflow?.pendingDecision
      || ['waiting', 'waiting_for_input', 'waiting_for_user', 'awaiting_input', 'awaiting_user'].includes(workflowStatus);

    return metadata.isSubAgent === false
      && !!currentTurnId
      && metadata.desktopChatVisible === true
      && !!String(metadata.threadId || '').trim()
      && !!String(metadata.wsChannel || '').trim()
      && isInteractiveSource
      && !metadata.workflowNodeId
      && !metadata.scopedWorkflowId
      && !metadata.workflowExecutionId
      && !workflowIsActive
      && !workflowAwaitingInput
      && metadata.waitingForUser !== true
      && !metadata.delegatedJobId
      && metadata.delegatedContractReturned !== true
      && metadata._muteWsChat !== true
      && metadata.subconsciousSilent !== true;
  }

  private hasDeliveredInlineFileReferenceForCurrentTurn(state: BaseThreadState, currentTurnId: string | null): boolean {
    if (!currentTurnId) return false;
    return (state.metadata as any).deliveredInlineFileReferenceTurnId === currentTurnId;
  }

  private hasCurrentTurnAssistantReply(state: BaseThreadState, startIndex: number | null): boolean {
    if (startIndex === null) return true;

    return state.messages.slice(startIndex).some((message: any) => {
      if (message?.role !== 'assistant') return false;
      if (['thinking', 'progress'].includes(String(message.metadata?.kind || ''))) return false;

      const content = Array.isArray(message.content)
        ? message.content
          .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
          .map((block: any) => block.text)
          .join('\n')
        : typeof message.content === 'string' ? message.content : '';
      const visibleText = stripProtocolTags(content).trim();
      if (visibleText && !this.isNoResponseRequestedText(visibleText)) return true;
      return Array.isArray(message.content) && message.content.some((block: any) => block?.type === 'image');
    });
  }

  private hasExplicitAlternateDisposition(
    state: BaseThreadState,
    resultText: string,
  ): boolean {
    const metadata = state.metadata as any;
    const doneBlock = AGENT_DONE_XML_REGEX.exec(resultText)?.[1] || resultText;
    const needsUserInput = /^Needs user input:\s*yes\s*$/im.test(doneBlock);
    if (needsUserInput || (this.overheardPolicy.allowsSilentOverheard(state) && isOverheardProtocolTurn(resultText))) return true;
    if (metadata.waitingForUser === true || metadata.delegatedContractReturned === true || metadata.delegatedJobId) return true;
    if (metadata.activeWorkflow?.humanInputWait || metadata.activeWorkflow?.status === 'running') return true;
    return false;
  }

  private isNoResponseRequestedText(content: string): boolean {
    return /^no response requested\.?$/i.test(stripProtocolTags(content).trim());
  }

  private async updateAgentStatusNote(state: BaseThreadState, statusNote: string): Promise<void> {
    const channel = String(state.metadata.wsChannel || '').trim();
    if (!channel || !statusNote) return;

    try {
      const { getActiveAgentsRegistry } = await import('../services/ActiveAgentsRegistry');
      const registry = getActiveAgentsRegistry();
      await registry.updateStatusNoteByChannel(channel, statusNote);
    } catch (error) {
      console.warn('[AgentNode] Failed to update active-agent status note:', error);
    }
  }
}
