// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { resolveAntigravityModelAndEffort } from './AntigravityModelCatalog';
import { CliAgentService, type CliAgentEventResult, type CliAgentRunContext } from './CliAgentService';
import {
  ANTIGRAVITY_COMMAND,
  ANTIGRAVITY_CONTAINER_BIN,
  ANTIGRAVITY_MODEL,
  isDesktopAntigravityThread,
  withAntigravityProfile,
} from './antigravityCliConfig';
import { antigravityConversationKey } from './antigravityProfile';
import { antigravityToolProtocol } from './antigravityToolProtocol';
import { CandidateIncompatible, QuotaExceeded } from './failures';
import { InfrastructureFailure } from './providerRecovery';
import { ModelCliQuotaGateService } from './quota/ModelCliQuotaGateService';
import { agentContainerOwnerStamp } from '../services/AgentContainerOwnership';
import { agentContainerRuntimeRegistry } from '../services/AgentContainerRuntimeRegistry';

import type { ChatMessage, StreamCallbacks } from './BaseLanguageModel';

function antigravityArgs({ existingSession, model, effort, mcpSession, containerRuntime, allowNativeContainerTools }: CliAgentRunContext): string[] {
  if (containerRuntime) {
    const args = ['acp'];
    if (allowNativeContainerTools === false) args.push('--include-default-customizations=false');
    return args;
  }
  if (mcpSession) return [...ANTIGRAVITY_COMMAND, 'acp', '--sandbox'];
  const args = [...ANTIGRAVITY_COMMAND, '--input-format', 'stream-json', '--output-format', 'stream-json', '--sandbox'];
  if (existingSession) args.push('--conversation', existingSession);
  const resolved = resolveAntigravityModelAndEffort(model, effort);
  if (resolved.modelId) args.push('--model', resolved.modelId);
  if (resolved.thoughtLevel) args.push('--effort', resolved.thoughtLevel);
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

/**
 * agy reports an exhausted plan ("⚠ Individual quota reached. Please upgrade
 * your subscription to increase your limits. Resets in 16h8m49s.") as an
 * ordinary agent reply and still ends the turn cleanly. Left alone, that
 * notice is accepted as the model's answer: the worker "completes" in seconds
 * with no work done and the quota gate never cools the provider. This turns a
 * reply that is only that notice into a typed QuotaExceeded with its reset.
 */
export class AntigravityQuotaNotice {
  private static readonly MAX_CHARS = 400;
  private static readonly NOTICE = /^(?:\u26a0\ufe0f?\s*)?(?:individual |team |workspace )?quota (?:reached|exceeded)\b/i;
  private static readonly RESET = /resets? in\s+((?:\d+\s*[dhms]\s*)+)/i;

  failureFor(text: unknown): QuotaExceeded | undefined {
    if (typeof text !== 'string') return undefined;
    const reply = text.trim();
    if (!reply || reply.length > AntigravityQuotaNotice.MAX_CHARS || !AntigravityQuotaNotice.NOTICE.test(reply)) return undefined;
    const retryAfterSeconds = this.resetSeconds(reply);
    const message = `Google Antigravity quota reached${ retryAfterSeconds === undefined ? '' : `; resets in ${ reply.match(AntigravityQuotaNotice.RESET)?.[1].trim() }` }.`;
    return new QuotaExceeded('antigravity', retryAfterSeconds === undefined ? undefined : { retryAfterSeconds }, message);
  }

  private resetSeconds(reply: string): number | undefined {
    const span = reply.match(AntigravityQuotaNotice.RESET)?.[1];
    if (!span) return undefined;
    const unit: Record<string, number> = { d: 86_400, h: 3_600, m: 60, s: 1 };
    let total = 0;
    for (const [, amount, key] of span.matchAll(/(\d+)\s*([dhms])/gi)) total += Number(amount) * unit[key.toLowerCase()];
    return total > 0 ? total : undefined;
  }
}

export class AntigravityService extends CliAgentService {
  private readonly quotaGate = new ModelCliQuotaGateService();
  private readonly quotaNotice = new AntigravityQuotaNotice();

  constructor(model?: string, effort?: string, startDependencies: ConstructorParameters<typeof CliAgentService>[2] = {}) {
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
    }, undefined, startDependencies);
    const resolved = resolveAntigravityModelAndEffort(model, effort);
    if (resolved.modelId) this.setModel(resolved.modelId);
    else if (model) this.setModel(model);
    if (resolved.thoughtLevel) this.setEffort(resolved.thoughtLevel);
  }

  override getAccountId(): Promise<undefined> { return Promise.resolve(undefined) }

  protected override sendRawRequest(): Promise<never> {
    return Promise.reject(new InfrastructureFailure('Google Antigravity requires a Sulla agent conversation.'));
  }

  override async chatStream(messages: ChatMessage[], callbacks: StreamCallbacks, options: Parameters<CliAgentService['chatStream']>[2] = {}) {
    const metadata = options.state?.metadata;
    const isContainer = this.transportProvider().runtime === 'container';
    if (metadata?.mcpOnlyTools === true && !isContainer) {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    const authorized = Boolean(metadata?.threadId) && !metadata?.directApiTurn && (
      isContainer
        ? agentContainerRuntimeRegistry.ownsCurrentContainer(metadata.threadId, agentContainerOwnerStamp.ownerOf(metadata))
        : isDesktopAntigravityThread(metadata) && agentContainerRuntimeRegistry.ownsCurrentDesktopChat(metadata.threadId)
    );
    if (!authorized) {
      throw new CandidateIncompatible('antigravity', 'runtime_unavailable', 'Google Antigravity requires an active Sulla Desktop chat or agent container.');
    }
    const quota = await this.quotaGate.check('antigravity', options.state);
    if (quota.decision.blocked) {
      const source = typeof metadata?.source === 'string' ? metadata.source
        : typeof metadata?.wakeSource === 'string' ? metadata.wakeSource
          : typeof metadata?.inputSource === 'string' ? metadata.inputSource : undefined;
      this.quotaGate.logRefusal(quota.decision, source, line => console.warn(line));
      throw this.quotaGate.refusal(quota.decision);
    }
    // Container runs execute unmodified `agy acp` inside the isolated agent container,
    // talking directly to Google with native OAuth refresh (no bridge or endpoint override).
    try {
      const result = await withAntigravityProfile(async() => {
        const baseKey = await antigravityConversationKey(metadata.threadId);
        const conversationId = isContainer
          ? `container:${ baseKey }`
          : baseKey;
        const effectiveMessages = isContainer
          ? this.withContainerOrchestrationNotice(messages)
          : messages;
        return super.chatStream(effectiveMessages, callbacks, { ...options, conversationId });
      });
      const quotaFailure = this.quotaNotice.failureFor(result?.content);
      if (quotaFailure) throw quotaFailure;
      this.quotaGate.recordSuccess('antigravity', quota.accountKey);
      return result;
    } catch (error) {
      this.quotaGate.recordFailure('antigravity', quota.accountKey, error);
      throw error;
    }
  }

  /**
   * agy 1.5.x executes built-in `invoke_subagent` without an ACP permission prompt.
   * Reinforce in container runs that delegation, questions, and scheduling must use
   * Sulla's durable `sulla-native` MCP / `sulla` CLI tools instead of built-in agy tools.
   */
  private withContainerOrchestrationNotice(messages: ChatMessage[]): ChatMessage[] {
    const notice = 'Never invoke built-in Antigravity orchestration tools (invoke_subagent, define_subagent, manage_subagents, send_message, swarm, schedule, ask_question); always use Sulla\'s `sulla-native` MCP tools or `sulla` CLI (`spawn_agent`, `ask_user_question`, `report_progress`, `return_result`) so Sulla tracks the work.';
    const idx = messages.findIndex(message => message.role === 'system' && typeof message.content === 'string');
    if (idx < 0) return [{ role: 'system', content: notice }, ...messages];
    const current = messages[idx];
    if (typeof current.content === 'string' && current.content.includes('Never invoke built-in Antigravity orchestration tools')) {
      return messages;
    }
    return messages.map((message, i) => i === idx ? { ...message, content: `${ message.content }\n\n${ notice }` } : message);
  }
}

export function createAntigravityService(model?: string, effort?: string): AntigravityService {
  return new AntigravityService(model, effort);
}
