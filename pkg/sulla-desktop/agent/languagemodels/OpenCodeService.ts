// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CliAgentService, type CliAgentEventResult, type CliAgentRunContext } from './CliAgentService';
import type { ModelCliErrorDiagnostics } from './ModelCliErrorDiagnostics';

function opencodeArgs(context: CliAgentRunContext): string[] {
  const args = ['opencode', 'run', '--format', 'json', '--auto', '--agent', 'sulla'];
  if (context.existingSession) args.push('--session', context.existingSession);
  if (context.model) args.push('--model', context.model);
  return args;
}

function opencodeEnv(context: CliAgentRunContext): Record<string, string> {
  const config: Record<string, any> = {
    agent: {
      sulla: {
        description: 'Sulla Desktop coding worker',
        mode:        'primary',
        prompt:      context.systemPrompt,
      },
    },
  };
  if (context.mcpSession) {
    config.mcp = {
      'sulla-native': {
        type:    'remote',
        url:     context.mcpSession.url,
        headers: { Authorization: context.mcpSession.header },
      },
    };
  }
  return { OPENCODE_CONFIG_CONTENT: JSON.stringify(config) };
}

export function parseOpenCodeEvent(event: any): CliAgentEventResult {
  const part = event?.part ?? {};
  const sessionId = event?.sessionID ?? part?.sessionID;
  if (event?.type === 'text' && typeof part.text === 'string') {
    return { text: part.text, sessionId, modelRequestStarted: true };
  }
  if (event?.type === 'tool_use') {
    const state = part.state ?? {};
    const title = state.title || part.tool || 'tool';
    const output = typeof state.output === 'string' ? state.output : JSON.stringify(state.output ?? '');
    return {
      sessionId,
      modelRequestStarted: true,
      activity:  state.status === 'completed' ? `Completed ${ title }` : `Using ${ title }`,
      toolState: {
        toolUseId: String(part.callID ?? part.id ?? title),
        toolName:  String(part.tool ?? title),
        status:    state.status === 'completed' || state.status === 'error' ? 'completed' : 'started',
      },
      toolEvent: state.status === 'completed' || state.status === 'error'
        ? {
          toolUseId:   String(part.callID ?? part.id ?? ''),
          toolName:    String(part.tool ?? 'tool'),
          input:       state.input,
          resultChars: output.length,
          isError:     state.status === 'error' || state.metadata?.exit > 0,
        }
        : undefined,
    };
  }
  if (event?.type === 'step_finish') {
    const tokens = part.tokens ?? {};
    return {
      sessionId,
      terminal: true,
      modelRequestStarted: true,
      usage:    {
        input_tokens:        tokens.input,
        output_tokens:       tokens.output,
        cached_input_tokens: tokens.cache?.read,
        cache_write:         tokens.cache?.write,
        cost_usd:            part.cost,
      },
    };
  }
  if (event?.type === 'error') {
    const detail = event.error?.data && typeof event.error.data === 'object' ? event.error.data : event.error ?? {};
    return {
      sessionId,
      error: event.error?.data?.message ?? event.error?.message ?? 'OpenCode failed.',
      failureEvidence: {
        status: detail.status ?? detail.statusCode ?? event.status,
        code: detail.code ?? detail.type ?? event.error?.type,
        retryAfterSeconds: detail.retryAfterSeconds ?? detail.retry_after_seconds,
        resetAfterSeconds: detail.resetAfterSeconds ?? detail.reset_after_seconds ?? detail.resets_in_seconds,
      },
    };
  }
  if (event?.type === 'step_start') return { sessionId, activity: 'OpenCode is working…', modelRequestStarted: true };
  return { sessionId };
}

export class OpenCodeService extends CliAgentService {
  constructor(diagnostics?: ModelCliErrorDiagnostics, startDependencies: ConstructorParameters<typeof CliAgentService>[2] = {}) {
    super({
      id:              'opencode',
      name:            'OpenCode',
      autoModel:       'opencode',
      missingMessage:  'OpenCode CLI is not installed in the VM. Run: npm install --prefix /mnt/data/npm-global -g opencode-ai',
      contextWindow:   200_000,
      accumulateUsage: true,
      buildArgs:       opencodeArgs,
      buildEnv:        opencodeEnv,
      parseEvent:      parseOpenCodeEvent,
      isResumeFailure: message => /(?:failed|unable) to (?:load|resume|find).*session|session.*(?:not found|does not exist|invalid|expired)/i.test(message),
    }, diagnostics, startDependencies);
  }
}

let instance: OpenCodeService | null = null;
export function getOpenCodeService(): OpenCodeService {
  instance ??= new OpenCodeService();
  return instance;
}
export function createOpenCodeService(model: string): OpenCodeService {
  const service = new OpenCodeService();
  service.setModel(model);
  return service;
}
export function resetOpenCodeService(): void { instance = null }
