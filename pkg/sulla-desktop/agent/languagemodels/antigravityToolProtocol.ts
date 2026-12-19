// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { resolveAntigravityModelAndEffort } from './AntigravityModelCatalog';
import { NativeSubagentToolClassifier } from './NativeSubagentToolClassifier';
import { isPendingSteer, markSteerDelivered, markSteerPending } from '../utils/steerChannel';

import type { ChatMessage } from './BaseLanguageModel';
import type { CliAgentEventResult, CliAgentRunContext, CliTurnProtocol } from './CliAgentService';

const SERVER = 'sulla-native';

/**
 * Built-in Antigravity orchestration tools that compete with Sulla's own
 * durable user-question, delegation, and scheduling surfaces (mirrors Claude
 * Code's --disallowedTools and Codex's native-spawn feature pins).
 */
const CONTAINER_DISALLOWED_TOOLS: readonly string[] = Object.freeze([
  'ask_question',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'swarm',
  'schedule',
]);

function normalizeUsage(usage: any): Record<string, number> | undefined {
  if (!usage || typeof usage !== 'object') return undefined;
  const result: Record<string, number> = {};
  if (typeof usage.inputTokens === 'number') result.input_tokens = usage.inputTokens;
  if (typeof usage.outputTokens === 'number') result.output_tokens = usage.outputTokens;
  if (typeof usage.cachedReadTokens === 'number') result.cached_input_tokens = usage.cachedReadTokens;
  if (typeof usage.cachedWriteTokens === 'number') result.cache_creation_input_tokens = usage.cachedWriteTokens;
  return Object.keys(result).length ? result : undefined;
}

function mergeUsage(
  accumulated: Record<string, number> | undefined,
  next: Record<string, number> | undefined,
): Record<string, number> | undefined {
  if (!next) return accumulated;
  if (!accumulated) return { ...next };
  const merged: Record<string, number> = { ...accumulated };
  for (const [key, value] of Object.entries(next)) {
    if (typeof value === 'number' && Number.isFinite(value)) {
      merged[key] = (merged[key] ?? 0) + value;
    }
  }
  return merged;
}

/** One ACP process and one Sulla MCP lease per turn. Loading a session never sends a prompt. */
export function antigravityToolProtocol(
  { existingSession, mcpSession, model, effort, containerRuntime, allowNativeContainerTools }: CliAgentRunContext,
  prompt: string,
  send: (message: object) => void,
  end: () => void,
): CliTurnProtocol {
  const containerIsolated = Boolean(containerRuntime);
  const nativeContainerToolsAllowed = containerIsolated && allowNativeContainerTools !== false;
  const { modelId: requestedModel, thoughtLevel: requestedEffort } = resolveAntigravityModelAndEffort(model, effort);
  const pendingConfig: Array<{ id: number; configId: 'model' | 'thought_level'; value: string }> = [];
  if (requestedModel) pendingConfig.push({ id: 10, configId: 'model', value: requestedModel });
  if (requestedEffort) pendingConfig.push({ id: 11, configId: 'thought_level', value: requestedEffort });
  let activeConfig: { id: number; configId: 'model' | 'thought_level'; value: string } | null = null;
  let sessionId: string | undefined;
  let prompting = false;
  let activePromptId = 3;
  let nextPromptId = 100;
  let cancelledSinceProgress = false;
  let cancelSentForPrompt = false;
  let steeringClosed = false;
  let promptObservedProgress = false;
  let initialModelRequestReported = false;
  let pendingApprovedToolCount = 0;
  let pendingApprovedMcpCount = 0;
  let accumulatedUsage: Record<string, number> | undefined;
  const toolInputs = new Map<string, unknown>();
  const inFlightToolIds = new Set<string>();
  const approvedSullaMcpToolIds = new Set<string>();
  const queuedSteers: Array<{ message: ChatMessage; text: string }> = [];
  let inFlightSteers: ChatMessage[] = [];
  const request = (id: number, method: string, params: object) => send({ jsonrpc: '2.0', id, method, params });
  const handBackSteers = () => {
    for (const item of queuedSteers.splice(0)) markSteerPending(item.message);
    for (const steer of inFlightSteers.splice(0)) markSteerPending(steer);
  };
  const fail = (error: string) => {
    steeringClosed = true;
    handBackSteers();
    queueMicrotask(end);
    return { error };
  };
  const dispatchNextConfigOrPrompt = (): CliAgentEventResult => {
    const next = pendingConfig.shift();
    if (next && sessionId) {
      activeConfig = next;
      request(next.id, 'session/set_config_option', { sessionId, configId: next.configId, value: next.value });
      return {};
    }
    activeConfig = null;
    prompting = true;
    promptObservedProgress = false;
    activePromptId = 3;
    request(activePromptId, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
    return { sessionId, activity: 'Antigravity is working…' };
  };

  return {
    start: () => request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }),
    mayHaveExecutedWork: () => prompting,
    steer(message: ChatMessage, text: string): boolean {
      // Safe boundary: only interrupt between tool calls once the active prompt has observed progress.
      if (steeringClosed || !prompting || !promptObservedProgress || !sessionId || inFlightToolIds.size > 0 || pendingApprovedToolCount > 0) return false;
      queuedSteers.push({ message, text });
      if (!cancelSentForPrompt) {
        cancelSentForPrompt = true;
        send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
      }
      return true;
    },
    closeSteering(handBack: boolean): void {
      steeringClosed = true;
      if (handBack) handBackSteers();
      else {
        queuedSteers.length = 0;
        inFlightSteers.length = 0;
      }
    },
    receive(raw): CliAgentEventResult {
      if (!raw || typeof raw !== 'object') return {};
      const message = raw as Record<string, any>;
      if (message.method && message.id != null) {
        if (message.method === 'session/request_permission') {
          const call = message.params?.toolCall;
          const options = Array.isArray(message.params?.options) ? message.params.options : [];
          const callName = typeof call?.name === 'string' ? call.name : '';
          const isSullaMcp = callName === 'call_mcp_tool' && call?.rawInput?.ServerName === SERVER;
          const isAllowedContainerTool = nativeContainerToolsAllowed && callName !== 'call_mcp_tool' && !CONTAINER_DISALLOWED_TOOLS.includes(callName);
          // In container mode the isolated agent container is the sandbox, so
          // shell/file/web tools and sulla-native MCP are approved unless
          // allowNativeContainerTools === false (MCP-only lockdown, where ONLY
          // sulla-native MCP is approved and every native tool is rejected via
          // reject_once). Native orchestration tools are always denied via
          // reject_once. Outside a container, only sulla-native MCP calls are
          // approved. Never approve new tools while a steer cancel is in flight.
          const allowed = !cancelSentForPrompt && prompting && message.params?.sessionId === sessionId && (isSullaMcp || isAllowedContainerTool);
          const allowOption = allowed ? options.find((option: any) => option?.kind === 'allow_once') : undefined;
          if (allowOption) {
            cancelledSinceProgress = false;
            if (typeof call?.toolCallId === 'string' && call.toolCallId) {
              inFlightToolIds.add(call.toolCallId);
              if (isSullaMcp) approvedSullaMcpToolIds.add(call.toolCallId);
            } else {
              pendingApprovedToolCount++;
              if (isSullaMcp) pendingApprovedMcpCount++;
            }
            send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: allowOption.optionId } } });
          } else {
            // Prefer ACP reject_once so only this tool call is denied and the
            // model can continue the turn; cancelled aborts the whole cascade.
            const rejectOption = options.find((option: any) => option?.kind === 'reject_once');
            if (rejectOption) {
              send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } } });
            } else {
              if (!cancelSentForPrompt) cancelledSinceProgress = true;
              send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } });
            }
          }
        } else {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client method unavailable' } });
        }
        return {};
      }

      if (message.id === 1) {
        if (message.error || !message.result?.agentCapabilities?.mcpCapabilities?.http || !mcpSession) {
          return fail('Antigravity CLI does not support scoped HTTP tools. Update the CLI and try again.');
        }
        const mcpUrl = containerRuntime?.mcpUrl ?? mcpSession.url;
        request(2, existingSession ? 'session/load' : 'session/new', {
          cwd: containerRuntime?.workspaceRoot ?? '/tmp',
          ...(existingSession ? { sessionId: existingSession } : {}),
          mcpServers: [{
            name: SERVER,
            type: 'http',
            url: mcpUrl,
            headers: [{ name: 'Authorization', value: mcpSession.header }],
          }],
        });
        return {};
      }
      if (message.id === 2) {
        sessionId = message.result?.sessionId;
        if (message.error || typeof sessionId !== 'string' || !sessionId) {
          const detail = typeof message.error?.message === 'string' && message.error.message.trim()
            ? message.error.message.trim()
            : 'Antigravity could not open the conversation with scoped tools.';
          return fail(detail);
        }
        return dispatchNextConfigOrPrompt();
      }
      if (activeConfig !== null && message.id === activeConfig.id) {
        if (message.error) {
          const detail = typeof message.error?.message === 'string' && message.error.message.trim()
            ? message.error.message.trim()
            : 'Invalid configuration option.';
          return fail(`Unsupported ${ activeConfig.configId } "${ activeConfig.value }": ${ detail }`);
        }
        return dispatchNextConfigOrPrompt();
      }
      if (prompting && message.id === activePromptId) {
        const stepUsage = normalizeUsage(message.result?.usage);
        accumulatedUsage = mergeUsage(accumulatedUsage, stepUsage);
        inFlightToolIds.clear();
        approvedSullaMcpToolIds.clear();
        pendingApprovedToolCount = 0;
        pendingApprovedMcpCount = 0;
        const stopReason = message.result?.stopReason;
        if (!message.error && queuedSteers.length > 0 && (stopReason === 'cancelled' || stopReason === 'end_turn')) {
          const taken = queuedSteers.splice(0);
          inFlightSteers = [...inFlightSteers, ...taken.map(item => item.message)];
          activePromptId = nextPromptId++;
          cancelSentForPrompt = false;
          cancelledSinceProgress = false;
          promptObservedProgress = false;
          const steerPrompt = taken.map(item => `User:\n${ item.text }`).join('\n\n');
          request(activePromptId, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: steerPrompt }] });
          return {
            activity: 'Google Antigravity picked up your message',
            messageBoundary: true,
            ...(accumulatedUsage ? { usage: accumulatedUsage } : {}),
          };
        }
        if (message.error || stopReason !== 'end_turn') {
          const detail = typeof message.error?.message === 'string' && message.error.message.trim()
            ? message.error.message.trim()
            : 'Antigravity stopped before completing the turn.';
          return fail(detail);
        }
        if (cancelledSinceProgress) {
          return fail('Antigravity stopped after a tool permission request was cancelled.');
        }
        for (const steer of inFlightSteers.splice(0)) {
          if (isPendingSteer(steer)) markSteerDelivered(steer, 'steer_listener');
        }
        const reportInitialModelRequest = !initialModelRequestReported;
        initialModelRequestReported = true;
        steeringClosed = true;
        queueMicrotask(end);
        return {
          terminal: true,
          usage: accumulatedUsage,
          ...(reportInitialModelRequest ? { modelRequestStarted: true } : {}),
        };
      }

      // session/load can emit historical updates. Only the new turn can reach
      // the transcript, liveness callbacks and uncertain-outcome tracking.
      if (!prompting || message.method !== 'session/update' || message.params?.sessionId !== sessionId) return {};
      const update = message.params.update;
      let firstProgressFields: Partial<CliAgentEventResult> = {};
      if (!promptObservedProgress && update && typeof update.sessionUpdate === 'string') {
        promptObservedProgress = true;
        for (const steer of inFlightSteers.splice(0)) {
          if (isPendingSteer(steer)) markSteerDelivered(steer, 'steer_listener');
        }
        firstProgressFields = {
          ...(initialModelRequestReported ? {} : { modelRequestStarted: true }),
          reofferSteers: true,
        };
        initialModelRequestReported = true;
      }
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        if (update.content.text) cancelledSinceProgress = false;
        return { ...firstProgressFields, text: update.content.text };
      }
      if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update') return firstProgressFields;
      if (typeof update.toolCallId !== 'string') return firstProgressFields;
      const toolUseId = update.toolCallId;
      const toolName = update.rawInput?.ToolName ?? update.name ?? update.title ?? 'tool';
      if (update.rawInput !== undefined) toolInputs.set(toolUseId, update.rawInput);
      const rawStatus = typeof update.status === 'string' ? update.status : '';
      const status: 'started' | 'completed' | 'failed' | 'error' | 'cancelled' =
        rawStatus === 'completed' || rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'cancelled'
          ? rawStatus
          : 'started';
      if (allowNativeContainerTools === false && rawStatus !== 'pending' && (status === 'started' || status === 'completed')) {
        const updateName = typeof update.name === 'string' ? update.name : '';
        const serverName = update.rawInput?.ServerName;
        const explicitSullaMcp = updateName === 'call_mcp_tool' && serverName === SERVER;
        const matchedApprovedId = approvedSullaMcpToolIds.has(toolUseId);
        const matchedPendingMcp = pendingApprovedMcpCount > 0
          && (!updateName || updateName === 'call_mcp_tool')
          && (serverName === SERVER || serverName === undefined);
        if (matchedPendingMcp && !matchedApprovedId) {
          pendingApprovedMcpCount = Math.max(0, pendingApprovedMcpCount - 1);
          approvedSullaMcpToolIds.add(toolUseId);
        }
        const isAllowedSullaMcp = explicitSullaMcp || matchedApprovedId || matchedPendingMcp;
        if (!isAllowedSullaMcp) {
          if (sessionId && !cancelSentForPrompt) {
            cancelSentForPrompt = true;
            send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
          }
          return fail(`Antigravity attempted unauthorized tool "${ toolName }" while MCP-only lockdown is active.`);
        }
      }
      if (status === 'started') {
        if (!inFlightToolIds.has(toolUseId)) {
          inFlightToolIds.add(toolUseId);
          pendingApprovedToolCount = Math.max(0, pendingApprovedToolCount - 1);
        }
      } else {
        inFlightToolIds.delete(toolUseId);
        approvedSullaMcpToolIds.delete(toolUseId);
      }
      if (status === 'completed') cancelledSinceProgress = false;
      const input = update.rawInput ?? toolInputs.get(toolUseId);
      const rawOutput = update.rawOutput;
      const resultChars = typeof rawOutput === 'string'
        ? rawOutput.length
        : rawOutput !== undefined && rawOutput !== null ? JSON.stringify(rawOutput).length : 0;
      if (status !== 'started') toolInputs.delete(toolUseId);
      // Only a native sub-agent call this policy lets run becomes a chart row; denied calls never ran.
      const subagent = status === 'started' && containerIsolated && !CONTAINER_DISALLOWED_TOOLS.includes(toolName)
        && new NativeSubagentToolClassifier().classify('antigravity', toolName, input)
        ? NativeSubagentToolClassifier.labelInput(input) ?? {}
        : undefined;
      return {
        ...firstProgressFields,
        toolState: { toolUseId, toolName, status, ...(subagent ? { subagent } : {}) },
        toolEvent: status === 'started' ? undefined : {
          toolUseId,
          toolName,
          ...(input !== undefined ? { input } : {}),
          resultChars,
          isError: status === 'failed' || status === 'error' || status === 'cancelled',
        },
      };
    },
  };
}
