// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * ToolExecutor — extracted from BaseNode.ts
 *
 * Handles all tool execution concerns:
 *  - Policy checking (access control, category filtering, agent config allowlists)
 *  - WebSocket event emission (tool_call / tool_result progress events)
 *  - Result formatting & state message persistence
 *  - Bounded tool run deduplication history
 *  - Conversation logging
 *
 * BaseNode delegates to this via `processPendingToolCalls()` and `executeToolCalls()`.
 */

import { DeferredStallInput } from '../app/Services/DeferredStallInput';
import { createHash } from 'node:crypto';

import { extensionHooks } from '../extensions/HookRegistry';
import { AgentAwarenessPolicy } from '../services/AgentAwarenessPolicy';
import { throwIfAborted } from '../services/AbortService';
import { RunActivity } from '../services/RunActivity';
import { TurnToolActivity } from '../services/TurnToolActivity';
import { WebsiteMetadataContextIssuer } from '../services/WebsiteMetadataContextIssuer';
import { getWebSocketClientService } from '../services/WebSocketClientService';
import { BaseTool } from '../tools/base';
import { toolRegistry } from '../tools/registry';
import { stripProtocolTags } from '../utils/stripProtocolTags';

import type { ChatMessage } from '../languagemodels/BaseLanguageModel';
import { TurnOutputCounter } from '../services/TurnOutputCounter';
import { ToolStepRecorder, type ToolStepProvider, type ToolStepSource, type ToolStepTimingSink } from '../services/ToolStepRecorder';
import type { ChatStallTraceFields, ChatStallTraceProvider } from '../services/ChatStallTraceRecorder';
import type { NodeRunContext } from '../nodes/BaseNode';
import type { BaseThreadState } from '../nodes/Graph';
import type { ToolResult } from '../types';

// ============================================================================
// Constants
// ============================================================================

const DEFAULT_WS_CHANNEL = 'heartbeat';

// Model-bound tool results stay bounded to protect the next request's
// context window. The separate WebSocket transcript event remains complete.
const MAX_INLINE_SCREENSHOT_BYTES = 500_000;

// The loop detector only needs enough history to prove that the same call was
// made seven times in a row. Keep fixed-size hashes instead of retaining raw
// arguments and results in thread metadata (the durable conversation log owns
// the full tool transcript).
const TOOL_LOOP_THRESHOLD = 7;
const TOOL_DEDUPE_HISTORY_LIMIT = TOOL_LOOP_THRESHOLD;
const TOOL_DEDUPE_HASH_PATTERN = /^sha256:[a-f0-9]{64}$/;

// ============================================================================
// Context interface — everything the executor needs from the calling node
// ============================================================================

export interface ToolExecutorContext {
  /** Node identity */
  nodeId:   string;
  nodeName: string;

  /** Current node run context (null when not inside an LLM call) */
  currentNodeRunContext: NodeRunContext | null;

  /** When true, all tool calls in one LLM reply are invoked concurrently and
   *  their results appended in the original call order. Enabled for
   *  subconscious agents (read-only search tools) where batch latency should
   *  be max(tool) rather than sum(tools). */
  parallelToolCalls?: boolean;

  /** Send a chat message over WebSocket. `extras` is merged into the WS
   *  event `data` alongside content/role/kind — used to ride structured
   *  payloads (citations, workflow documents) on the same event. */
  wsChatMessage(state: BaseThreadState, content: string, role?: 'assistant' | 'system', kind?: string, extras?: Record<string, unknown>): Promise<boolean>;

  /** Bump state version (currently a no-op but part of the contract) */
  bumpStateVersion(state: BaseThreadState): void;

  /** Payload-free diagnostics adapter supplied by BaseNode; optional in isolated test contexts. */
  recordChatStallTrace?(state: BaseThreadState, fields: ChatStallTraceFields): void;
}

// ============================================================================
// ToolExecutor
// ============================================================================

export class ToolExecutor {
  constructor(
    private readonly ctx: ToolExecutorContext,
    private readonly agentAwarenessPolicy: AgentAwarenessPolicy = new AgentAwarenessPolicy(),
    private readonly clock: { now(): number } = { now: () => Date.now() },
    private readonly websiteContexts = new WebsiteMetadataContextIssuer(),
  ) {}

  // --------------------------------------------------------------------------
  // Public API
  // --------------------------------------------------------------------------

  /**
   * Process pending tool calls from an LLM reply.
   * Wrapper so callers of normalizedChat can control when tool execution
   * happens relative to other work (e.g. emitting text to the UI first).
   */
  async processPendingToolCalls(
    state: BaseThreadState,
    reply: { metadata: { tool_calls?: { name: string; id?: string; args: any }[] } },
  ): Promise<void> {
    const toolCalls = reply.metadata.tool_calls || [];
    if (toolCalls.length) {
      console.log(`[${ this.ctx.nodeName }] Processing ${ toolCalls.length } tool calls via executeToolCalls`);
      await this.executeToolCalls(state, toolCalls);
    }
  }

  /**
   * Execute multiple tool calls, append results as 'tool' messages, return results array.
   * - Appends each result immediately after execution (LLM sees sequential feedback)
   * - Uses role: 'tool' + name/tool_call_id for API compatibility
   * - Failed tools include help info
   */
  async executeToolCalls(
    state: BaseThreadState,
    toolCalls: { name: string; id?: string; args: any }[],
    allowedTools?: string[],
  ): Promise<{ toolName: string; success: boolean; result?: unknown; error?: string }[]> {
    if (!toolCalls?.length) return [];

    state.metadata.hadToolCalls = true;
    new TurnOutputCounter(state.metadata as any).record();
    state.metadata.lastActivityMs = Date.now();
    RunActivity.touch(state.metadata);
    if (this.ctx.currentNodeRunContext) {
      this.ctx.currentNodeRunContext.hadToolCalls = true;
    }

    throwIfAborted(state, 'Tool execution aborted');

    if (this.ctx.parallelToolCalls && toolCalls.length > 1) {
      return this.executeToolCallsParallel(state, toolCalls, allowedTools);
    }

    const results: { toolName: string; success: boolean; result?: unknown; error?: string }[] = [];

    for (const call of toolCalls) {
      throwIfAborted(state, `Tool execution aborted before ${ call.name }`);

      const toolRunId = call.id || `${ call.name }_${ Date.now() }_${ Math.random().toString(36).substr(2, 9) }`;
      const toolName = call.name;
      const beforeHook = await extensionHooks.runFilter('before_tool_call', { toolName, args: call.args, toolRunId });
      const args = (beforeHook.value as any).args;
      if (beforeHook.denied) {
        const error = `Extension denied tool call: ${ beforeHook.reason || toolName }`;
        await this.emitToolCallEvent(state, toolRunId, toolName, args);
        await this.emitToolResultEvent(state, toolRunId, false, error);
        await this.appendToolResultMessage(state, toolName, { toolName, success: false, error, toolCallId: toolRunId });
        results.push({ toolName, success: false, error });
        continue;
      }

      // --- Consecutive loop detection ---
      // Block only after the same exact call has been made LOOP_THRESHOLD times
      // in a row. A single retry is normal (e.g. transient failure, corrected
      // context); only sustained repetition signals a real loop.
      const dedupeKey = this.buildToolRunDedupeKey(toolName, args);
      const toolRuns = this.getToolRunDedupeHistory(state);
      let consecutiveCount = 0;
      if (toolRuns?.length) {
        for (let i = toolRuns.length - 1; i >= 0; i--) {
          if (toolRuns[i] === dedupeKey) {
            consecutiveCount++;
          } else {
            break;
          }
        }
      }
      if (consecutiveCount >= TOOL_LOOP_THRESHOLD) {
        const loopMsg = `Loop detected: this exact tool call ("${ toolName }" with the same arguments) was executed ${ consecutiveCount } times consecutively. Use the previous result instead of calling it again.`;
        await this.emitToolCallEvent(state, toolRunId, toolName, args);
        await this.emitToolResultEvent(state, toolRunId, false, loopMsg);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: false, error: loopMsg, toolCallId: toolRunId,
        });
        results.push({ toolName, success: false, error: loopMsg });
        this.pushToTranscript(toolName, false, loopMsg);
        continue;
      }

      // --- Policy block check ---
      const policyBlockReason = await this.getToolPolicyBlockReason(state, toolName);
      if (policyBlockReason) {
        await this.emitToolCallEvent(state, toolRunId, toolName, args);
        await this.emitToolResultEvent(state, toolRunId, false, policyBlockReason);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: false, error: policyBlockReason, toolCallId: toolRunId,
        });
        this.persistStructuredToolRunRecord(state, {
          toolName, toolRunId, args, success: false, error: policyBlockReason,
        });
        results.push({ toolName, success: false, error: policyBlockReason });
        this.pushToTranscript(toolName, false, policyBlockReason);
        continue;
      }

      // --- Allowlist check ---
      if (allowedTools?.length && !allowedTools.includes(toolName)) {
        const err = `Tool not allowed in this node: ${ toolName }`;
        await this.emitToolCallEvent(state, toolRunId, toolName, args);
        await this.emitToolResultEvent(state, toolRunId, false, err);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: false, error: err, toolCallId: toolRunId,
        });
        this.persistStructuredToolRunRecord(state, {
          toolName, toolRunId, args, success: false, error: err,
        });
        results.push({ toolName, success: false, error: 'Not allowed' });
        this.pushToTranscript(toolName, false, err);
        continue;
      }

      try {
        const tool = await toolRegistry.createTool(toolName);

        await this.emitToolCallEvent(state, toolRunId, toolName, args);

        try {
          // Inject WebSocket capabilities into the tool
          if (tool instanceof BaseTool) {
            tool.setState(state);
            tool.toolCallId = toolRunId;
            tool.sendChatMessage = (content: string, kind = 'progress', extras?: Record<string, unknown>) =>
              this.ctx.wsChatMessage(state, content, 'assistant', kind, extras);
            tool.emitProgress = async(data: any) => {
              await this.dispatchToWebSocket(state.metadata.wsChannel || DEFAULT_WS_CHANNEL, {
                type:      'progress_update',
                data:      { ...data, kind: 'progress', thread_id: state.metadata.threadId },
                timestamp: Date.now(),
              });
            };
          }

          // A long tool (a build, a wait) is the agent working, not a silent agent.
          const toolActivity = new TurnToolActivity(state.metadata);
          toolActivity.started(toolRunId, toolName);
          const result = await Promise.resolve()
            .then(() => this.websiteContexts.invokeTool(tool, args, state))
            .finally(() => toolActivity.finished(toolRunId));
          // Long-running tools (scrape, LLM-heavy sub-calls) can take a
          // while — bump activity on return so the watchdog doesn't
          // mistake legitimate tool wait for an idle agent.
          state.metadata.lastActivityMs = Date.now();
          RunActivity.touch(state.metadata);
          const toolSuccess = result?.success === true;
          const toolError = typeof result?.error === 'string'
            ? result.error
            : (!toolSuccess && typeof result?.result === 'string' ? result.result : undefined);

          const payloadThreadId = await this.persistToolCallForPayload(state, toolRunId, toolName, args, result);
          await this.emitToolResultEvent(state, toolRunId, toolSuccess, toolError, result, payloadThreadId);
          await this.appendToolResultMessage(state, toolName, {
            toolName, success: toolSuccess, result, error: toolError, toolCallId: toolRunId,
          });
          this.persistStructuredToolRunRecord(state, {
            toolName, toolRunId, args, success: toolSuccess, result, error: toolError,
          });
          results.push({ toolName, success: toolSuccess, result, error: toolError });
          this.pushToTranscript(toolName, toolSuccess, toolError, result);
          await extensionHooks.runAction('after_tool_call', { toolName, args, toolRunId, success: toolSuccess, result, error: toolError });

          this.trackFailureSignature(state, toolName, toolSuccess, toolError, result);

        } catch (err: any) {
          const error = err.message || String(err);
          const payloadThreadId = await this.persistToolCallForPayload(state, toolRunId, toolName, args, { error });
          await this.emitToolResultEvent(state, toolRunId, false, error, undefined, payloadThreadId);
          await this.appendToolResultMessage(state, toolName, {
            toolName, success: false, error, toolCallId: toolRunId,
          });
          this.persistStructuredToolRunRecord(state, {
            toolName, toolRunId, args, success: false, error,
          });
          results.push({ toolName, success: false, error });

          this.trackFailureSignature(state, toolName, false, error, null);

          this.pushToTranscript(toolName, false, error);
        }
      } catch {
        await this.emitToolCallEvent(state, toolRunId, toolName, args);
        await this.emitToolResultEvent(state, toolRunId, false, `Unknown tool: ${ toolName }`);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: false, error: `Unknown tool: ${ toolName }`, toolCallId: toolRunId,
        });
        this.persistStructuredToolRunRecord(state, {
          toolName, toolRunId, args, success: false, error: `Unknown tool: ${ toolName }`,
        });
        results.push({ toolName, success: false, error: 'Unknown tool' });
        this.pushToTranscript(toolName, false, 'Unknown tool');
        continue;
      }
    }

    return results;
  }

  /**
   * Parallel variant of executeToolCalls: every invocation in the batch starts
   * together and results are appended in the original call order, so the
   * message stream and transcript look identical to the sequential path while
   * batch latency drops from sum(tools) to max(tools). Only reached when
   * ctx.parallelToolCalls is set (subconscious agents — their tools are
   * independent read-only searches; ordering between them carries no meaning).
   */
  private async executeToolCallsParallel(
    state: BaseThreadState,
    toolCalls: { name: string; id?: string; args: any }[],
    allowedTools?: string[],
  ): Promise<{ toolName: string; success: boolean; result?: unknown; error?: string }[]> {
    type Launched = {
      toolRunId: string;
      toolName:  string;
      args:      any;
      // Pre-flight rejections (loop/policy/allowlist/unknown-tool) settle
      // immediately; real invocations settle when the tool returns.
      outcome:   Promise<{ result?: ToolResult; error?: string; loopBlock?: boolean }>;
      started:   number;
    };
    const launched: Launched[] = [];

    // Phase 1 — pre-flight checks in call order, then fire every invocation
    // without awaiting it. Checks stay sequential: they're cheap, and loop
    // detection reads __toolRuns which phase 2 appends to.
    for (const call of toolCalls) {
      const toolRunId = call.id || `${ call.name }_${ Date.now() }_${ Math.random().toString(36).substr(2, 9) }`;
      const toolName = call.name;
      const beforeHook = await extensionHooks.runFilter('before_tool_call', { toolName, args: call.args, toolRunId });
      const args = (beforeHook.value as any).args;

      await this.emitToolCallEvent(state, toolRunId, toolName, args);
      if (beforeHook.denied) {
        launched.push({ toolRunId, toolName, args, outcome: Promise.resolve({ error: `Extension denied tool call: ${ beforeHook.reason || toolName }` }), started: Date.now() });
        continue;
      }

      // Loop detection — same rule as the sequential path.
      const dedupeKey = this.buildToolRunDedupeKey(toolName, args);
      const toolRuns = this.getToolRunDedupeHistory(state);
      let consecutiveCount = 0;
      if (toolRuns?.length) {
        for (let i = toolRuns.length - 1; i >= 0; i--) {
          if (toolRuns[i] === dedupeKey) consecutiveCount++;
          else break;
        }
      }
      if (consecutiveCount >= TOOL_LOOP_THRESHOLD) {
        const loopMsg = `Loop detected: this exact tool call ("${ toolName }" with the same arguments) was executed ${ consecutiveCount } times consecutively. Use the previous result instead of calling it again.`;
        launched.push({ toolRunId, toolName, args, outcome: Promise.resolve({ error: loopMsg, loopBlock: true }), started: Date.now() });
        continue;
      }

      const policyBlockReason = await this.getToolPolicyBlockReason(state, toolName);
      if (policyBlockReason) {
        launched.push({ toolRunId, toolName, args, outcome: Promise.resolve({ error: policyBlockReason }), started: Date.now() });
        continue;
      }

      if (allowedTools?.length && !allowedTools.includes(toolName)) {
        launched.push({ toolRunId, toolName, args, outcome: Promise.resolve({ error: `Tool not allowed in this node: ${ toolName }` }), started: Date.now() });
        continue;
      }

      let tool: any;
      try {
        tool = await toolRegistry.createTool(toolName);
      } catch {
        launched.push({ toolRunId, toolName, args, outcome: Promise.resolve({ error: `Unknown tool: ${ toolName }` }), started: Date.now() });
        continue;
      }

      if (tool instanceof BaseTool) {
        tool.setState(state);
        tool.toolCallId = toolRunId;
        tool.sendChatMessage = (content: string, kind = 'progress', extras?: Record<string, unknown>) =>
          this.ctx.wsChatMessage(state, content, 'assistant', kind, extras);
        tool.emitProgress = async(data: any) => {
          await this.dispatchToWebSocket(state.metadata.wsChannel || DEFAULT_WS_CHANNEL, {
            type:      'progress_update',
            data:      { ...data, kind: 'progress', thread_id: state.metadata.threadId },
            timestamp: Date.now(),
          });
        };
      }

      const started = Date.now();
      const toolActivity = new TurnToolActivity(state.metadata);
      toolActivity.started(toolRunId, toolName);
      launched.push({
        toolRunId,
        toolName,
        args,
        started,
        outcome: Promise.resolve()
          .then(() => this.websiteContexts.invokeTool(tool, args, state))
          .then((result: ToolResult) => ({ result }))
          .catch((err: any) => ({ error: err?.message || String(err) }))
          .finally(() => toolActivity.finished(toolRunId)),
      });
    }

    // Phase 2 — settle in call order and run the exact plumbing the
    // sequential path runs: emit result, append message, persist, transcript.
    const results: { toolName: string; success: boolean; result?: unknown; error?: string }[] = [];

    for (const entry of launched) {
      const { toolRunId, toolName, args } = entry;
      const settled = await entry.outcome;
      if (settled.result !== undefined) {
        const result = settled.result;
        state.metadata.lastActivityMs = Date.now();
        RunActivity.touch(state.metadata);

        const toolSuccess = result?.success === true;
        const toolError = typeof result?.error === 'string'
          ? result.error
          : (!toolSuccess && typeof result?.result === 'string' ? result.result : undefined);

        const payloadThreadId = await this.persistToolCallForPayload(state, toolRunId, toolName, args, result);
        await this.emitToolResultEvent(state, toolRunId, toolSuccess, toolError, result, payloadThreadId);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: toolSuccess, result, error: toolError, toolCallId: toolRunId,
        });
        this.persistStructuredToolRunRecord(state, {
          toolName, toolRunId, args, success: toolSuccess, result, error: toolError,
        });
        results.push({ toolName, success: toolSuccess, result, error: toolError });
        this.pushToTranscript(toolName, toolSuccess, toolError, result);
        await extensionHooks.runAction('after_tool_call', { toolName, args, toolRunId, success: toolSuccess, result, error: toolError });
        this.trackFailureSignature(state, toolName, toolSuccess, toolError, result);

      } else {
        const error = settled.error || 'Tool execution failed';
        const payloadThreadId = settled.loopBlock ? undefined : await this.persistToolCallForPayload(state, toolRunId, toolName, args, { error });

        await this.emitToolResultEvent(state, toolRunId, false, error, undefined, payloadThreadId);
        await this.appendToolResultMessage(state, toolName, {
          toolName, success: false, error, toolCallId: toolRunId,
        });
        // Mirror the sequential path: loop blocks are not persisted as
        // structured run records (a blocked call shouldn't extend the streak).
        if (!settled.loopBlock) {
          this.persistStructuredToolRunRecord(state, {
            toolName, toolRunId, args, success: false, error,
          });
          this.trackFailureSignature(state, toolName, false, error, null);
        }
        results.push({ toolName, success: false, error });
        this.pushToTranscript(toolName, false, error);

      }
    }

    return results;
  }

  // --------------------------------------------------------------------------
  // Policy
  // --------------------------------------------------------------------------

  async getToolPolicyBlockReason(state: BaseThreadState, toolName: string): Promise<string | null> {
    if (!this.agentAwarenessPolicy.allowsTool(state.metadata, toolName)) return `Tool not available to this agent: ${ toolName }`;
    const callPolicy = (state.metadata as any).__toolAccessPolicy as {
      allowedCategories: string[] | null;
      allowedToolNames:  string[] | null;
    } | undefined;
    const stateAllowedToolNames = (state.metadata as any).allowedToolNames;
    const policy = callPolicy ?? (
      Array.isArray(stateAllowedToolNames)
        ? { allowedCategories: null, allowedToolNames: stateAllowedToolNames }
        : undefined
    );

    if (!policy) return null;

    const allowedToolNames = policy.allowedToolNames;
    if (allowedToolNames?.length && !allowedToolNames.includes(toolName)) {
      return `Tool not allowed by name policy: ${ toolName }`;
    }

    let toolInstance: any;
    try {
      toolInstance = await toolRegistry.createTool(toolName);
    } catch {
      return null;
    }

    const category = String(toolInstance?.metadata?.category || '').trim();
    const allowedCategories = policy.allowedCategories;
    if (allowedCategories?.length && !allowedCategories.includes(category)) {
      return `Tool category not allowed in this node: ${ toolName } (category: ${ category || 'unknown' })`;
    }

    // Agent config tool allowlist (defense in depth)
    const agentTools = (state.metadata as any).agent?.tools;
    if (Array.isArray(agentTools) && agentTools.length > 0) {
      const metaNames = toolRegistry.getToolNamesForCategory('meta');
      if (!agentTools.includes(toolName) && !metaNames.includes(toolName)) {
        return `Tool not allowed by agent config: ${ toolName }`;
      }
    }

    return null;
  }

  buildToolAccessPolicyForCall(options: {
    allowedToolCategories?: string[];
    allowedToolNames?:      string[];
  }): {
      allowedCategories: string[] | null;
      allowedToolNames:  string[] | null;
    } {
    const allowedCategories = options.allowedToolCategories?.length
      ? [...new Set(options.allowedToolCategories)]
      : null;
    const allowedToolNames = options.allowedToolNames?.length
      ? [...new Set(options.allowedToolNames)]
      : null;

    return { allowedCategories, allowedToolNames };
  }

  async filterLLMToolsByAccessPolicy(
    llmTools: any[],
    options: { allowedToolCategories?: string[]; allowedToolNames?: string[] },
  ): Promise<{ tools: any[] }> {
    const hasRestrictions = Boolean(options.allowedToolCategories?.length || options.allowedToolNames?.length);
    if (!hasRestrictions) return { tools: llmTools };

    const allowedCategories = options.allowedToolCategories?.length
      ? new Set(options.allowedToolCategories)
      : null;
    const allowedNames = options.allowedToolNames?.length
      ? new Set(options.allowedToolNames)
      : null;

    const filtered: any[] = [];
    for (const tool of llmTools) {
      const name = tool.function?.name || tool.name;
      if (!name) continue;

      if (allowedNames && allowedNames.has(name)) {
        filtered.push(tool);
        continue;
      }

      let toolInstance: any;
      try {
        toolInstance = await toolRegistry.getTool(name);
      } catch {
        continue;
      }

      const category = String(toolInstance?.metadata?.category || '').trim();
      if (allowedCategories && category && allowedCategories.has(category)) {
        filtered.push(tool);
      }
    }

    return { tools: filtered };
  }

  // --------------------------------------------------------------------------
  // WebSocket event emission
  // --------------------------------------------------------------------------

  async emitToolCallEvent(
    state: BaseThreadState,
    toolRunId: string,
    toolName: string,
    args: unknown,
    kind?: string,
  ): Promise<boolean> {
    const recorder = this.toolStepRecorderFor(state);
    if (recorder) {
      const provider = this.toolStepProvider(state);
      const source = this.toolStepSource(provider, toolName, kind);
      const started = recorder.startToolStep({ toolRunId, toolName, args, source });
      if (!started) return recorder.hasOpenToolStep(toolRunId) || recorder.hasCompletedToolStep(toolRunId);
    }
    this.ctx.recordChatStallTrace?.(state, {
      phase: 'tool_started', callId: toolRunId, source: 'tool_start', status: 'started',
    });
    // Provider CLI tool starts are counted at BaseNode's onToolStarted
    // boundary with their provider-owned id. The transcript bridge passes
    // `provider` here only to publish the call; counting this scoped transcript
    // id too would double-count the same provider action.
    if (kind !== 'provider') RunActivity.recordActionForMetadata(state.metadata, 'tool_start', toolName, toolRunId);
    const connectionId = (state.metadata.wsChannel) || DEFAULT_WS_CHANNEL;
    const sent = await this.dispatchToWebSocket(connectionId, {
      type: 'progress',
      data: {
        modelStatus: (state.metadata as any).resolvedModelStatus,
        phase:       'tool_call',
        toolRunId,
        toolName,
        args,
        kind,
        thread_id:   state.metadata.threadId,
      },
      timestamp: Date.now(),
    });

    // Mirror to parent channel so subconscious tool calls appear in the UI
    const parentChannel = (state.metadata as any).parentWsChannel;
    if (parentChannel) {
      const parentThreadId = (state.metadata as any).parentConversationId || state.metadata.threadId;
      await this.dispatchToWebSocket(parentChannel, {
        type: 'progress',
        data: {
          modelStatus: (state.metadata as any).resolvedModelStatus,
          phase:       'tool_call',
          toolRunId,
          toolName,
          args,
          kind,
          thread_id:   parentThreadId, payloadThreadId: state.metadata.threadId,
        },
        timestamp: Date.now(),
      });
    }

    // Mirror to the workflow's orchestrator channel as a workflow_execution_
    // event so the routine canvas (AgentRoutines.vue) can render tool calls
    // on the emitting node's card, next to its thinking bubbles. Without
    // this a sub-agent would go "quiet" in the routine console during tool
    // work — visible only on its own (unsubscribed) channel.
    const workflowParentChannel = (state.metadata as any).workflowParentChannel;
    const workflowNodeId = (state.metadata as any).workflowNodeId;
    if (workflowParentChannel && workflowNodeId) {
      await this.dispatchToWebSocket(workflowParentChannel, {
        type: 'workflow_execution_event',
        data: {
          type:      'node_tool_call',
          nodeId:    workflowNodeId,
          toolRunId,
          toolName,
          args,
          timestamp: new Date().toISOString(),
        },
        timestamp: Date.now(),
      });
    }

    return sent;
  }

  private async persistToolCallForPayload(
    state: BaseThreadState,
    toolRunId: string,
    toolName: string,
    args: unknown,
    result?: unknown,
  ): Promise<string | undefined> {
    const conversationId = (state.metadata as any).conversationId;
    if (typeof conversationId !== 'string' || !conversationId.trim()) return undefined;
    try {
      const { getConversationLogger: getLogger } = require('../services/ConversationLogger');
      const confirmed = await getLogger().logToolCall(conversationId, toolName, args, result, toolRunId);
      return confirmed ? conversationId : undefined;
    } catch {
      return undefined;
    }
  }

  async emitToolResultEvent(
    state: BaseThreadState,
    toolRunId: string,
    success: boolean,
    error?: string,
    result?: any,
    payloadThreadId?: string,
    kind?: string,
  ): Promise<boolean> {
    const recorder = this.toolStepRecorderFor(state);
    if (recorder?.hasCompletedToolStep(toolRunId)) return true;
    if (recorder?.hasOpenToolStep(toolRunId)) recorder.finishToolStep(toolRunId, success);
    // Provider CLI completions are recorded by BaseNode's ProviderToolActionRecorder
    // under the provider-owned id; this transcript id never started an action.
    if (kind !== 'provider') RunActivity.recordActionForMetadata(state.metadata, 'tool_end', 'tool', toolRunId);
    (state.metadata as any).lastAgentActivityAt = Date.now();
    RunActivity.touch(state.metadata);
    const traceProvider = kind === 'provider' ? this.chatStallTraceProvider(state) : undefined;
    this.ctx.recordChatStallTrace?.(state, {
      phase: 'executor_completed', callId: toolRunId, source: kind === 'provider' ? 'cli_output' : 'tool_result',
      ...(traceProvider ? { provider: traceProvider } : {}),
      success, status: success ? 'completed' : 'failed',
    });
    const connectionId = (state.metadata.wsChannel) || DEFAULT_WS_CHANNEL;
    const sent = await this.dispatchToWebSocket(connectionId, {
      type: 'progress',
      data: {
        phase:     'tool_result',
        toolRunId,
        success,
        error,
        result,
        thread_id: state.metadata.threadId,
        ...(payloadThreadId ? { payloadThreadId, payloadPersisted: true } : {}),
      },
      timestamp: Date.now(),
    });
    this.ctx.recordChatStallTrace?.(state, {
      phase: sent ? 'ui_result_sent' : 'ui_result_not_sent', callId: toolRunId,
      source: 'tool_result', ...(traceProvider ? { provider: traceProvider } : {}),
      success, status: sent ? 'ok' : 'error',
    });

    // Mirror to parent channel so subconscious tool results appear in the UI
    const parentChannel = (state.metadata as any).parentWsChannel;
    if (parentChannel) {
      const parentThreadId = (state.metadata as any).parentConversationId || state.metadata.threadId;
      await this.dispatchToWebSocket(parentChannel, {
        type: 'progress',
        data: {
          phase:     'tool_result',
          toolRunId,
          success,
          thread_id: parentThreadId,
          ...(payloadThreadId
            ? { payloadThreadId, payloadPersisted: true }
            : { error, result }),
        },
        timestamp: Date.now(),
      });

    }

    // Workflow-orchestrator mirror — pairs with the tool_call emit above.
    // AgentRoutines.vue renders these as stream lines and pushes them into
    // the node's turn log for the output drawer. Keep the payload slim:
    // the full result already went through the sub-agent's own channel and
    // state.messages; the routine view just needs enough to label the card.
    const workflowParentChannel = (state.metadata as any).workflowParentChannel;
    const workflowNodeId = (state.metadata as any).workflowNodeId;
    if (workflowParentChannel && workflowNodeId) {
      await this.dispatchToWebSocket(workflowParentChannel, {
        type: 'workflow_execution_event',
        data: {
          type:      'node_tool_result',
          nodeId:    workflowNodeId,
          toolRunId,
          success,
          error,
          timestamp: new Date().toISOString(),
        },
        timestamp: Date.now(),
      });
    }

    return sent;
  }

  private toolStepRecorderFor(state: BaseThreadState): ToolStepRecorder | null {
    const metadata = state.metadata as any;
    const timing = ((state as any).__turnTiming ?? metadata.turnTiming) as ToolStepTimingSink | undefined;
    const runId = typeof (timing as any)?.runId === 'string'
      ? (timing as any).runId as string
      : typeof metadata.runId === 'string' ? metadata.runId : undefined;
    if (!runId) return null;
    const provider = this.toolStepProvider(state);
    return ToolStepRecorder.attachedTo(metadata, runId, provider) ?? new ToolStepRecorder({
      runId,
      provider,
      clock: this.clock,
      timing,
      signal: metadata.options?.abort?.signal,
    }).attachTo(metadata);
  }

  private toolStepProvider(state: BaseThreadState): ToolStepProvider {
    const metadata = state.metadata as any;
    const value = String(metadata.toolStepProvider ?? metadata.resolvedModelStatus?.provider ?? metadata.provider ?? '').toLowerCase();
    if (value.includes('codex')) return 'codex';
    if (value.includes('claude')) return 'claude';
    if (value.includes('api') || value.includes('openai') || value.includes('anthropic')) return 'api';
    return 'native';
  }

  private toolStepSource(provider: ToolStepProvider, toolName: string, kind?: string): ToolStepSource {
    if (kind === 'provider') {
      if (toolName.startsWith('mcp__') || toolName.includes('/')) return 'mcp';
      if (provider === 'claude') return 'claude_cli';
      if (provider === 'codex') return 'codex_cli';
    }
    return toolName.startsWith('mcp__') ? 'mcp' : 'native';
  }

  // --------------------------------------------------------------------------
  // Result formatting & state persistence
  // --------------------------------------------------------------------------

  async appendToolResultMessage(
    state: BaseThreadState,
    action: string,
    result: ToolResult,
  ): Promise<void> {
    (state.metadata as any).lastAgentActivityAt = Date.now();
    RunActivity.touch(state.metadata);
    if (action === 'emit_chat_message') return;

    const formatPayload = (payload: unknown, maxLen?: number): string => {
      if (payload == null) return 'null';

      let parsed = payload;
      if (typeof parsed === 'string') {
        const trimmed = parsed.trim();
        if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
          try { parsed = JSON.parse(trimmed) } catch { /* keep as string */ }
        }
      }

      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const record = parsed as Record<string, any>;
        if ('result' in record && ('toolName' in record || 'tool' in record || 'success' in record || 'toolCallId' in record)) {
          parsed = record.result;
        }
      }

      const serialized = typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2) ?? String(parsed);
      if (maxLen && serialized.length > maxLen) {
        return `${ serialized.substring(0, maxLen) }...`;
      }
      return serialized;
    };

    const contentText = formatPayload(result.result, 5000);
    const errorText = String(result.error || 'unknown error').trim();
    const showDetails = contentText.trim().length > 0 && contentText.trim() !== errorText;

    const resultContent = result.success
      ? `tool: ${ action }\nresult:\n${ contentText }`
      : `tool: ${ action }\nerror: ${ errorText }${ showDetails ? `\nresult:\n${ contentText }` : '' }`;

    const toolCallId = result.toolCallId || `${ action }_${ Date.now() }`;

    // Check if the tool result contains a screenshot (from visual tools)
    const toolResult = result.result as any;
    const screenshotBase64 = toolResult?.screenshotBase64 ||
      toolResult?.result?.screenshotBase64;
    const screenshotMediaType = toolResult?.screenshotMediaType ||
      toolResult?.result?.screenshotMediaType ||
      'image/jpeg';

    // 1. Node run context (current LLM turn visibility) — text only
    if (this.ctx.currentNodeRunContext) {
      this.ctx.currentNodeRunContext.messages.push({
        role:         'tool',
        content:      resultContent,
        name:         action,
        tool_call_id: toolCallId,
        metadata:     {
          nodeId:    this.ctx.nodeId,
          nodeName:  this.ctx.nodeName,
          kind:      'tool_result',
          toolName:  action,
          success:   result.success,
          timestamp: Date.now(),
        },
      } as ChatMessage);
    }

    // 2. Persist the model-bounded result to state.messages as native
    // tool_result. The full result was already sent to the independent chat
    // transcript event in emitToolResultEvent above.
    let toolResultContent: string | any[];
    if (screenshotBase64 && screenshotBase64.length <= MAX_INLINE_SCREENSHOT_BYTES) {
      toolResultContent = [
        { type: 'image', source: { type: 'base64', media_type: screenshotMediaType, data: screenshotBase64 } },
        { type: 'text', text: resultContent },
      ];
    } else if (screenshotBase64) {
      console.warn(`[ToolExecutor] Dropped inline screenshot (${ screenshotBase64.length } bytes > ${ MAX_INLINE_SCREENSHOT_BYTES } cap) for tool "${ action }" — tool should use screenshot_store.saveScreenshot and return a path reference`);
      toolResultContent = `${ resultContent }\n\n[screenshot dropped: ${ screenshotBase64.length } bytes exceeds inline cap; tool should return a path reference instead]`;
    } else {
      toolResultContent = resultContent;
    }

    const newToolResultBlock = {
      type:        'tool_result',
      tool_use_id: toolCallId,
      content:     toolResultContent,
    };

    const lastMsg = state.messages[state.messages.length - 1];
    const secondToLast = state.messages.length >= 2 ? state.messages[state.messages.length - 2] : null;

    const lastIsToolResult = lastMsg?.role === 'user' &&
      Array.isArray(lastMsg.content) &&
      lastMsg.content.some((b: any) => b?.type === 'tool_result');

    const prevAssistantHasOurToolUse = secondToLast?.role === 'assistant' &&
      Array.isArray(secondToLast.content) &&
      secondToLast.content.some((b: any) => b?.type === 'tool_use' && b?.id === toolCallId);

    if (lastIsToolResult && prevAssistantHasOurToolUse) {
      (lastMsg.content as unknown as any[]).push(newToolResultBlock);
      DeferredStallInput.markActionable(state, lastMsg);
    } else {
      DeferredStallInput.appendActionable(state, {
        role:     'user',
        content:  [newToolResultBlock],
        metadata: {
          nodeId:    this.ctx.nodeId,
          nodeName:  this.ctx.nodeName,
          kind:      'tool_result',
          toolName:  action,
          success:   result.success,
          timestamp: Date.now(),
        },
      } as any);
    }

    this.ctx.bumpStateVersion(state);
    this.ctx.recordChatStallTrace?.(state, {
      phase: 'result_queued', callId: toolCallId, source: 'tool_result',
      provider: this.chatStallTraceProvider(state),
      success: result.success, status: result.success ? 'completed' : 'failed',
    });
  }

  // --------------------------------------------------------------------------
  // Private helpers
  // --------------------------------------------------------------------------

  private async dispatchToWebSocket(connectionId: string, message: unknown): Promise<boolean> {
    const wsService = getWebSocketClientService();
    return await wsService.send(connectionId, message);
  }

  private chatStallTraceProvider(state: BaseThreadState): ChatStallTraceProvider {
    switch ((state.metadata as any).toolStepProvider) {
      case 'codex': return 'codex';
      case 'claude':
      case 'claude-code': return 'claude-code';
      case 'cursor': return 'cursor';
      case 'opencode': return 'opencode';
      case 'api': return 'api';
      default: return 'unknown';
    }
  }

  private persistStructuredToolRunRecord(
    state: BaseThreadState,
    payload: {
      toolName:  string;
      toolRunId: string;
      args:      unknown;
      success:   boolean;
      result?:   unknown;
      error?:    string;
    },
  ): void {
    const dedupeKey = this.buildToolRunDedupeKey(payload.toolName, payload.args);
    const toolRuns = this.getToolRunDedupeHistory(state);

    toolRuns.push(dedupeKey);
    if (toolRuns.length > TOOL_DEDUPE_HISTORY_LIMIT) {
      toolRuns.splice(0, toolRuns.length - TOOL_DEDUPE_HISTORY_LIMIT);
    }
    this.ctx.bumpStateVersion(state);
  }

  private buildToolRunDedupeKey(toolName: string, args: unknown): string {
    const hash = createHash('sha256');
    hash.update(toolName);
    hash.update('\0');
    hash.update(this.stableStringify(args ?? {}));

    return `sha256:${ hash.digest('hex') }`;
  }

  private getToolRunDedupeHistory(state: BaseThreadState): string[] {
    const metadataAny = state.metadata as any;

    // __toolRunIndex was write-only and duplicated every full record. Remove it
    // as soon as an existing thread executes another tool.
    delete metadataAny.__toolRunIndex;

    const history = metadataAny.__toolRuns;
    const isCompactHistory = Array.isArray(history) &&
      history.every(item => typeof item === 'string' && TOOL_DEDUPE_HASH_PATTERN.test(item));

    if (!isCompactHistory && Array.isArray(history)) {
      const legacyTail = history.slice(-TOOL_DEDUPE_HISTORY_LIMIT);
      const isMigratableLegacyHistory = legacyTail.every(item => item &&
        typeof item === 'object' &&
        typeof item.toolName === 'string' &&
        Object.prototype.hasOwnProperty.call(item, 'args'));

      if (isMigratableLegacyHistory) {
        metadataAny.__toolRuns = legacyTail.map(item =>
          this.buildToolRunDedupeKey(item.toolName, item.args));
        return metadataAny.__toolRuns;
      }
    }

    // Invalid legacy entries cannot safely participate in loop detection. Drop
    // them rather than retaining raw payloads or comparing incompatible keys.
    if (!isCompactHistory) {
      metadataAny.__toolRuns = [];
    } else if (history.length > TOOL_DEDUPE_HISTORY_LIMIT) {
      metadataAny.__toolRuns = history.slice(-TOOL_DEDUPE_HISTORY_LIMIT);
    }

    return metadataAny.__toolRuns;
  }

  /**
   * Track repeated failure signatures across tool calls and inject a
   * forceful course-correction message when the same error hits 3×
   * consecutively.
   *
   * Why: pure same-tool-same-args dedupe (LOOP_THRESHOLD above) misses the
   * common failure where the LLM invents a CLI subcommand name (e.g.
   * `sulla browser/action`) and retries it via `exec` with different
   * selectors/payloads every time — the args differ so the dedupe doesn't
   * fire, but the inner error is identical on every attempt. This tracker
   * looks at the ERROR shape of the last N results, catches the loop, and
   * drops a directive hint into the conversation with "Did you mean?"
   * suggestions pulled from the real registry. Fires once per thread to
   * avoid spamming the transcript when the model already got the message.
   */
  private trackFailureSignature(
    state: BaseThreadState,
    toolName: string,
    success: boolean,
    error: string | undefined,
    result: unknown,
  ): void {
    const THRESHOLD = 3;
    const metadataAny = state.metadata as any;

    const signature = this.extractFailureSignature(success, error, result);
    if (!signature) {
      // A successful call clears the streak — otherwise a mix of successes
      // and the same intermittent failure would eventually look like a
      // loop to this tracker.
      metadataAny.__lastFailureSignatures = [];
      return;
    }

    const sigs: string[] = Array.isArray(metadataAny.__lastFailureSignatures)
      ? metadataAny.__lastFailureSignatures
      : (metadataAny.__lastFailureSignatures = []);
    sigs.push(signature);
    if (sigs.length > 5) sigs.shift();

    if (sigs.length < THRESHOLD) return;
    const tail = sigs.slice(-THRESHOLD);
    if (!tail.every(s => s === signature)) return;

    // Fire at most once per signature per thread — if the agent hits a new
    // distinct failure loop later with a different signature, it still
    // gets a hint. Without this scope the flag would mask later loops.
    const fired: Record<string, boolean> = metadataAny.__loopBreakerFired &&
      typeof metadataAny.__loopBreakerFired === 'object'
      ? metadataAny.__loopBreakerFired
      : (metadataAny.__loopBreakerFired = {});
    if (fired[signature]) return;
    fired[signature] = true;

    this.injectLoopBreakerHint(state, toolName, signature);
  }

  /**
   * Extract a normalized failure "shape" from a tool result so repeated
   * failures cluster to the same signature. Two layers:
   *   1. Direct tool failure — `result.error` or `toolError`
   *   2. `exec`-style wrapper — the command succeeded shelling out, but
   *      stdout contains `{"success":false,"error":"..."}`; the real
   *      failure is inside that JSON string.
   * Returns null for anything that can't be interpreted as a failure.
   */
  private extractFailureSignature(
    success: boolean,
    error: string | undefined,
    result: unknown,
  ): string | null {
    const normalize = (err: string): string => {
      // "Internal tool \"X\" or \"Y\" not found" → not_found:X — collapses
      // every variation of the fake-name attempt into one bucket.
      const m = err.match(/Internal tool "([^"]+)"(?:\s+or\s+"[^"]+")?\s+not found/);
      if (m) return `not_found:${ m[1] }`;
      return err.trim().slice(0, 120);
    };

    if (!success && error) return normalize(error);

    if (success && result && typeof result === 'object') {
      const r = result as { result?: unknown };
      const inner = typeof r.result === 'string' ? r.result : null;
      if (inner && inner.includes('"success":false')) {
        try {
          const parsed = JSON.parse(inner);
          if (parsed && parsed.success === false && typeof parsed.error === 'string') {
            return normalize(parsed.error);
          }
        } catch { /* not JSON — fall through */ }
        // Even without clean JSON, a substring match on the not-found
        // pattern is worth catching.
        const m = inner.match(/Internal tool \\?"([^"\\]+)\\?"(?:\s+or\s+\\?"[^"\\]+\\?")?\s+not found/);
        if (m) return `not_found:${ m[1] }`;
      }
    }

    return null;
  }

  /**
   * Append a directive message nudging the agent out of a failure loop.
   * When the signature is `not_found:X`, ask the registry for the closest
   * real tool names so the hint carries concrete alternatives rather than
   * a generic "try something else". For non-not-found loops, tell the
   * agent to stop and call `browse_tools`.
   */
  private injectLoopBreakerHint(
    state: BaseThreadState,
    toolName: string,
    signature: string,
  ): void {
    let content: string;
    if (signature.startsWith('not_found:')) {
      const fakeName = signature.slice('not_found:'.length);
      const suggestions = toolRegistry.findSimilarToolNames(fakeName, 3);
      const didYouMean = suggestions.length
        ? ` Did you mean: ${ suggestions.join(', ') }?`
        : '';
      content = `[loop breaker] You've tried \`${ fakeName }\` three times and it doesn't exist — the Sulla CLI has no such tool.${ didYouMean } Stop retrying \`${ fakeName }\`. If you need the full catalog, call \`browse_tools\` (or \`sulla meta/browse_tools\`) and pick an actual entry from the returned list. Do not invent tool names.`;
    } else {
      content = `[loop breaker] The last three \`${ toolName }\` calls have all failed with the same error. Stop retrying — the repeated attempt will not succeed. Call \`browse_tools\` to review the real tool catalog, then try a different approach. If the task cannot be accomplished with the available tools, report that back and stop.`;
    }

    state.messages.push({ role: 'user', content });
    console.warn(`[ToolExecutor] Loop breaker fired — signature="${ signature }", tool="${ toolName }"`);
  }

  private stableStringify(value: unknown): string {
    const normalize = (input: unknown): unknown => {
      if (Array.isArray(input)) {
        return input.map(item => normalize(item));
      }
      if (!input || typeof input !== 'object') {
        return input;
      }
      const record = input as Record<string, unknown>;
      const sortedKeys = Object.keys(record).sort((a, b) => a.localeCompare(b));
      const normalized: Record<string, unknown> = {};
      for (const key of sortedKeys) {
        normalized[key] = normalize(record[key]);
      }
      return normalized;
    };

    return JSON.stringify(normalize(value));
  }

  private pushToTranscript(toolName: string, success: boolean, error?: string, result?: unknown): void {
    if (this.ctx.currentNodeRunContext) {
      this.ctx.currentNodeRunContext.toolTranscript.push({
        toolName,
        success,
        ...(result !== undefined && { result }),
        ...(error && { error }),
      });
    }
  }
}
