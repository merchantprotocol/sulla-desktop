// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { resolveAntigravityModelAndEffort } from './AntigravityModelCatalog';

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

function describeAntigravityToolActivity(toolName: string): string {
  const normalized = toolName.trim().toLowerCase();
  if (!normalized || normalized === 'tool') return 'Using a tool';
  if (normalized === 'run_command' || normalized === 'bash' || normalized === 'command_execution') return 'Running a shell command';
  if (normalized === 'read_file' || normalized === 'view_file' || normalized === 'read') return 'Reading a file';
  if (normalized === 'edit_file' || normalized === 'write_file' || normalized === 'edit' || normalized === 'write') return 'Editing a file';
  if (normalized === 'grep_search' || normalized === 'find_by_name' || normalized === 'list_dir' || normalized === 'glob') return 'Searching files';
  if (normalized === 'search_web' || normalized === 'read_url_content') return 'Searching the web';
  if (normalized === 'call_mcp_tool') return 'Running a Sulla tool';
  const safeName = toolName.replace(/[^A-Za-z0-9_./:-]/g, '').slice(0, 48);
  return safeName ? `Running ${ safeName }` : 'Using a tool';
}

/** One ACP process and one Sulla MCP lease per turn. Loading a session never sends a prompt. */
export function antigravityToolProtocol(
  { existingSession, mcpSession, model, effort, containerRuntime }: CliAgentRunContext,
  prompt: string,
  send: (message: object) => void,
  end: () => void,
): CliTurnProtocol {
  const containerIsolated = Boolean(containerRuntime);
  const { modelId: requestedModel, thoughtLevel: requestedEffort } = resolveAntigravityModelAndEffort(model, effort);
  const pendingConfig: Array<{ id: number; configId: 'model' | 'thought_level'; value: string }> = [];
  if (requestedModel) pendingConfig.push({ id: 10, configId: 'model', value: requestedModel });
  if (requestedEffort) pendingConfig.push({ id: 11, configId: 'thought_level', value: requestedEffort });
  let activeConfig: { id: number; configId: 'model' | 'thought_level'; value: string } | null = null;
  let sessionId: string | undefined;
  let prompting = false;
  let cancelledSinceProgress = false;
  let emittedTextSinceTool = false;
  const toolInputs = new Map<string, unknown>();
  const request = (id: number, method: string, params: object) => send({ jsonrpc: '2.0', id, method, params });
  const fail = (error: string) => {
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
    request(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
    return { sessionId, activity: 'Antigravity is working…', modelRequestStarted: true };
  };

  return {
    start: () => request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} }),
    mayHaveExecutedWork: () => prompting,
    receive(raw): CliAgentEventResult {
      if (!raw || typeof raw !== 'object') return {};
      const message = raw as Record<string, any>;
      if (message.method && message.id != null) {
        if (message.method === 'session/request_permission') {
          const call = message.params?.toolCall;
          const options = Array.isArray(message.params?.options) ? message.params.options : [];
          const callName = typeof call?.name === 'string' ? call.name : '';
          const isSullaMcp = callName === 'call_mcp_tool' && call?.rawInput?.ServerName === SERVER;
          const isAllowedContainerTool = containerIsolated && callName !== 'call_mcp_tool' && !CONTAINER_DISALLOWED_TOOLS.includes(callName);
          // In container mode the isolated agent container is the sandbox, so
          // shell/file/web tools and sulla-native MCP are approved while native
          // orchestration tools are denied per-call via reject_once. Outside a
          // container, only sulla-native MCP calls are approved.
          const allowed = prompting && message.params?.sessionId === sessionId && (isSullaMcp || isAllowedContainerTool);
          const allowOption = allowed ? options.find((option: any) => option?.kind === 'allow_once') : undefined;
          if (allowOption) {
            cancelledSinceProgress = false;
            send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: allowOption.optionId } } });
          } else {
            // Prefer ACP reject_once so only this tool call is denied and the
            // model can continue the turn; cancelled aborts the whole cascade.
            const rejectOption = options.find((option: any) => option?.kind === 'reject_once');
            if (rejectOption) {
              send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'selected', optionId: rejectOption.optionId } } });
            } else {
              cancelledSinceProgress = true;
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
      if (message.id === 3) {
        if (message.error || message.result?.stopReason !== 'end_turn') {
          const detail = typeof message.error?.message === 'string' && message.error.message.trim()
            ? message.error.message.trim()
            : 'Antigravity stopped before completing the turn.';
          return fail(detail);
        }
        if (cancelledSinceProgress) {
          return fail('Antigravity stopped after a tool permission request was cancelled.');
        }
        queueMicrotask(end);
        return { terminal: true, usage: normalizeUsage(message.result?.usage) };
      }

      // session/load can emit historical updates. Only the new turn can reach
      // the transcript, liveness callbacks and uncertain-outcome tracking.
      if (!prompting || message.method !== 'session/update' || message.params?.sessionId !== sessionId) return {};
      const update = message.params.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        if (update.content.text) {
          cancelledSinceProgress = false;
          emittedTextSinceTool = true;
        }
        return { text: update.content.text };
      }
      if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update') return {};
      if (typeof update.toolCallId !== 'string') return {};
      const toolUseId = update.toolCallId;
      const toolName = update.rawInput?.ToolName ?? update.name ?? update.title ?? 'tool';
      if (update.rawInput !== undefined) toolInputs.set(toolUseId, update.rawInput);
      const status = update.status === 'completed' || update.status === 'failed' ? update.status : 'started';
      if (status === 'completed') cancelledSinceProgress = false;
      const input = update.rawInput ?? toolInputs.get(toolUseId);
      const rawOutput = update.rawOutput;
      const resultChars = typeof rawOutput === 'string'
        ? rawOutput.length
        : rawOutput !== undefined && rawOutput !== null ? JSON.stringify(rawOutput).length : 0;
      if (status !== 'started') toolInputs.delete(toolUseId);
      const startedNewBoundary = status === 'started' && emittedTextSinceTool;
      if (startedNewBoundary) emittedTextSinceTool = false;
      return {
        ...(startedNewBoundary ? { messageBoundary: true } : {}),
        ...(status === 'started' ? { activity: describeAntigravityToolActivity(String(toolName)) } : {}),
        toolState: { toolUseId, toolName, status },
        toolEvent: status === 'started' ? undefined : {
          toolUseId,
          toolName,
          ...(input !== undefined ? { input } : {}),
          resultChars,
          isError: status === 'failed',
        },
      };
    },
  };
}
