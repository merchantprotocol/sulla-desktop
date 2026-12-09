// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { CliAgentEventResult, CliAgentRunContext, CliTurnProtocol } from './CliAgentService';

const SERVER = 'sulla-native';

/** One ACP process and one Sulla MCP lease per turn. Loading a session never sends a prompt. */
export function antigravityToolProtocol(
  { existingSession, mcpSession }: CliAgentRunContext,
  prompt: string,
  send: (message: object) => void,
  end: () => void,
): CliTurnProtocol {
  let sessionId: string | undefined;
  let prompting = false;
  const request = (id: number, method: string, params: object) => send({ jsonrpc: '2.0', id, method, params });
  const fail = (error: string) => {
    queueMicrotask(end);
    return { error };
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
          const options = message.params?.options;
          // Approval applies only to the server bound to this Sulla turn.
          // Sulla's MCP host still enforces authorization on every operation.
          const allow = prompting && message.params?.sessionId === sessionId &&
            call?.name === 'call_mcp_tool' && call.rawInput?.ServerName === SERVER &&
            Array.isArray(options) && options.find(option => option.kind === 'allow_once');
          send({ jsonrpc: '2.0', id: message.id, result: { outcome: allow ?
            { outcome: 'selected', optionId: allow.optionId } : { outcome: 'cancelled' } } });
        } else {
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client method unavailable' } });
        }
        return {};
      }

      if (message.id === 1) {
        if (message.error || !message.result?.agentCapabilities?.mcpCapabilities?.http || !mcpSession) {
          return fail('Antigravity CLI does not support scoped HTTP tools. Update the CLI and try again.');
        }
        request(2, existingSession ? 'session/load' : 'session/new', {
          cwd: '/tmp',
          ...(existingSession ? { sessionId: existingSession } : {}),
          mcpServers: [{
            name: SERVER,
            type: 'http',
            url: mcpSession.url,
            headers: [{ name: 'Authorization', value: mcpSession.header }],
          }],
        });
        return {};
      }
      if (message.id === 2) {
        sessionId = message.result?.sessionId;
        if (typeof sessionId !== 'string' || !sessionId) {
          return fail('Antigravity could not open the conversation with scoped tools.');
        }
        prompting = true;
        request(3, 'session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
        return { sessionId, activity: 'Antigravity is working…' };
      }
      if (message.id === 3) {
        if (message.error || message.result?.stopReason !== 'end_turn') {
          return fail('Antigravity stopped before completing the turn.');
        }
        queueMicrotask(end);
        return { terminal: true };
      }

      // session/load can emit historical updates. Only the new turn can reach
      // the transcript, liveness callbacks and uncertain-outcome tracking.
      if (!prompting || message.method !== 'session/update' || message.params?.sessionId !== sessionId) return {};
      const update = message.params.update;
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
        return { text: update.content.text };
      }
      if (update?.sessionUpdate !== 'tool_call' && update?.sessionUpdate !== 'tool_call_update') return {};
      if (typeof update.toolCallId !== 'string') return {};
      const toolUseId = update.toolCallId;
      const toolName = update.rawInput?.ToolName ?? update.name ?? update.title ?? 'tool';
      const status = update.status === 'completed' || update.status === 'failed' ? update.status : 'started';
      return {
        toolState: { toolUseId, toolName, status },
        toolEvent: status === 'started' ? undefined : {
          toolUseId, toolName, resultChars: typeof update.rawOutput === 'string' ? update.rawOutput.length : 0,
          isError: status === 'failed',
        },
      };
    },
  };
}
