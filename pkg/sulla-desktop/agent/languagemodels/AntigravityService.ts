// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { CliAgentService, type CliAgentEventResult, type CliAgentRunContext } from './CliAgentService';
import { getProviderExecutionTransport } from './ProviderExecutionTransport';
import {
  ANTIGRAVITY_COMMAND,
  ANTIGRAVITY_CONTAINER_BIN,
  ANTIGRAVITY_CONTAINER_GEMINI_DIR,
  ANTIGRAVITY_MODEL,
  isDesktopAntigravityThread,
  withAntigravityProfile,
} from './antigravityCliConfig';
import { antigravityConversationKey } from './antigravityProfile';
import { antigravityToolProtocol } from './antigravityToolProtocol';
import { InfrastructureFailure } from './providerRecovery';
import { agentContainerRuntimeRegistry } from '../services/AgentContainerRuntimeRegistry';

import type { ChatMessage, StreamCallbacks } from './BaseLanguageModel';

function antigravityArgs({ existingSession, model, mcpSession, containerRuntime }: CliAgentRunContext): string[] {
  if (containerRuntime) {
    return [
      'acp',
      '--gemini-dir', ANTIGRAVITY_CONTAINER_GEMINI_DIR,
      '--cloud_code_endpoint', containerRuntime.bridgeBaseUrl,
      '--disable-telemetry',
    ];
  }
  if (mcpSession) return [...ANTIGRAVITY_COMMAND, 'acp', '--sandbox'];
  const args = [...ANTIGRAVITY_COMMAND, '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox'];
  if (existingSession) args.push('--conversation', existingSession);
  if (model) args.push('--model', model);
  return args;
}

function parseAntigravityEvent(event: any): CliAgentEventResult {
  if (event?.event === 'init') return { sessionId: event.conversation_id, activity: 'Antigravity is working…' };
  if (event?.event === 'step_update') {
    const step = event.step_update;
    if (step?.step_type === 'agent_response' && typeof step.text_delta === 'string') return { text: step.text_delta };
    if (step?.step_type !== 'tool') return {};
    const toolName = typeof step.tool_name === 'string' ? step.tool_name : 'tool';
    const toolUseId = String(step.step_index ?? toolName);
    const completed = step.state === 'DONE';
    return {
      activity:  completed ? undefined : `Using ${ toolName }`,
      toolState: { toolUseId, toolName, status: completed ? 'completed' : 'started' },
      toolEvent: completed ? { toolUseId, toolName, resultChars: 0 } : undefined,
    };
  }
  if (event?.event === 'result') {
    const result = event.result;
    if (result?.status !== 'SUCCESS') {
      return { error: result?.error || `Antigravity ended with status ${ result?.status ?? 'unknown' }.` };
    }
    return {
      terminal:  true,
      sessionId: result.conversation_id,
      finalText: result.response,
      usage:     {
        input_tokens:        result.usage?.input_tokens,
        output_tokens:       result.usage?.output_tokens,
        cached_input_tokens: result.usage?.cache_read_tokens,
      },
    };
  }
  return {};
}

export class AntigravityService extends CliAgentService {
  constructor(model?: string) {
    super({
      id:                        ANTIGRAVITY_MODEL.id,
      name:                      'Google Antigravity',
      autoModel:                 ANTIGRAVITY_MODEL.id,
      missingMessage:            'Open the Google Antigravity integration in Sulla and choose Connect Google Antigravity.',
      contextWindow:             128_000,
      maxEncodedPromptBytes:     128 * 1024,
      systemPromptInUserMessage: true,
      useGuestHome:              true,
      avoidReplayAfterTools:     true,
      containerProvider:         'antigravity',
      containerBinary:           ANTIGRAVITY_CONTAINER_BIN,
      buildArgs:                 antigravityArgs,
      createToolProtocol:        antigravityToolProtocol,
      encodePrompt:              prompt => `${ JSON.stringify({ event: 'user', message: { content: prompt } }) }\n`,
      parseEvent:                parseAntigravityEvent,
      isResumeFailure:           message => /(?:no|unknown) conversation|conversation.*(?:not found|does not exist)|could not open the conversation|failed to load session|session.*not found/i.test(message),
    });
    if (model) this.setModel(model);
  }

  override getAccountId(): Promise<undefined> { return Promise.resolve(undefined) }

  protected override sendRawRequest(): Promise<never> {
    return Promise.reject(new InfrastructureFailure('Google Antigravity requires a Sulla agent conversation.'));
  }

  override async chatStream(messages: ChatMessage[], callbacks: StreamCallbacks, options: Parameters<CliAgentService['chatStream']>[2] = {}) {
    const metadata = options.state?.metadata;
    if (!metadata?.threadId || !isDesktopAntigravityThread(metadata) ||
        !agentContainerRuntimeRegistry.ownsCurrentDesktopChat(metadata.threadId)) {
      throw new InfrastructureFailure('Google Antigravity is available in Sulla Desktop chat.');
    }
    // Container runs execute `agy acp` inside the isolated agent container using
    // an opaque bridge capability; the real Google OAuth token stays on the host/VM.
    return withAntigravityProfile(async() => {
      const baseKey = await antigravityConversationKey(metadata.threadId);
      const conversationId = getProviderExecutionTransport().runtime === 'container'
        ? `container:${ baseKey }`
        : baseKey;
      return super.chatStream(messages, callbacks, { ...options, conversationId });
    });
  }
}
