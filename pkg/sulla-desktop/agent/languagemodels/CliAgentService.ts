// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'child_process';
import crypto from 'node:crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  getProviderExecutionTransport,
  requireBrokeredContainerAuth,
  requireContainerToolConfig,
  type ProviderFileRef,
  type ProviderName,
} from './ProviderExecutionTransport';
import { stageImagePaths, type ImageStager } from './providerImageStaging';
import { BaseLanguageModel, type ChatMessage, type NormalizedResponse, type StreamCallbacks, FinishReason, usageTokenTotal } from './BaseLanguageModel';
import { ModelCliMemoryWaitActivity, ModelCliStartAdmission } from './ModelCliStartAdmission';
import { buildRemoteKillCommand, buildRemotePidRecordCommand, newRemotePidFile } from './claudeLaunchCommand';
import { CliFaultError, isPermanentCliFailure, recoveryMessages, runWithCliFaultRecovery, terminateCliChild, waitForKillHelper } from './cliFaultRecovery';
import { ConversationLoggerModelCliLifecycleTraceWriter, ModelCliErrorDiagnostics, type ModelCliDiagnosticRun, type ModelCliId, type ModelCliProviderEvidence } from './ModelCliErrorDiagnostics';
import { truncateToolPayload } from './cliTranscriptToolPayload';
import { systemPromptFromMessages } from './cliSystemPromptFile';
import { providerSessionStore } from './providerSessionStore';
import { prepareWorkerTurnPrompt } from '../tools/agents/workerMessaging';
import * as providerUsage from '../usage/providerUsage';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import { getMCPServerHost, type RegisteredSession } from '@pkg/main/MCPServerHost';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { LONG_TOOL_CEILING_MS, RunLivenessClock, describeHungTool } from '../services/RunLivenessClock';

const log = Logging.background;
const MCP_SESSION_TTL_MS = 4 * 60 * 60_000 + 30 * 60_000;
const STALL_TIMEOUT_MS = 15 * 60_000;

export interface CliAgentEventResult {
  /** Provider-specific evidence that a model step received the submitted prompt. */
  modelRequestStarted?: boolean;
  text?:      string;
  finalText?: string;
  terminal?:  boolean;
  sessionId?: string;
  usage?:     Record<string, unknown>;
  activity?:        string;
  messageBoundary?: boolean;
  toolEvent?: {
    toolUseId:   string;
    toolName:    string;
    input?:      unknown;
    resultChars: number;
    isError?:    boolean;
  };
  toolState?: {
    toolUseId: string;
    toolName:  string;
    /** Anything but 'started' means the call is over (succeeded, failed or was cancelled). */
    status:    'started' | 'completed' | 'failed' | 'error' | 'cancelled';
  };
  error?: string;
  failureEvidence?: ModelCliProviderEvidence;
}

export interface CliAgentRunContext {
  existingSession?:  string;
  mcpSession:        RegisteredSession | null;
  mcpConfigPath?:    string;
  systemPrompt:      string;
  model?:            string;
  effort?:           string;
  containerRuntime?: {
    workspaceRoot: string;
    bridgeBaseUrl: string;
    mcpUrl?:       string;
  };
}

export interface CliTurnProtocol {
  start(): void;
  mayHaveExecutedWork?(): boolean;
  receive(message: unknown): CliAgentEventResult;
}

export interface CliAgentSpec {
  id:                         ModelCliId;
  name:                       string;
  autoModel:                  string;
  missingMessage:             string;
  contextWindow:              number;
  systemPromptInUserMessage?: boolean;
  /** True when each event reports one step rather than a cumulative turn total. */
  accumulateUsage?:           boolean;
  useGuestHome?:              boolean;
  avoidReplayAfterTools?:     boolean;
  containerProvider?:         ProviderName;
  containerBinary?:           string;
  buildArgs(context: CliAgentRunContext): string[];
  createToolProtocol?(context: CliAgentRunContext, prompt: string, send: (message: object) => void, end: () => void): CliTurnProtocol;
  buildEnv?(context: CliAgentRunContext): Record<string, string>;
  encodePrompt?(prompt: string): string;
  maxEncodedPromptBytes?:     number;
  parseEvent(event: any): CliAgentEventResult;
  writeMcpConfig?(session: RegisteredSession): string;
  isResumeFailure?(message: string): boolean;
}

function shq(value: string): string {
  return `'${ value.replace(/'/g, "'\\''") }'`;
}

function contentText(content: ChatMessage['content'], boundToolPayloads = false, stage?: ImageStager): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content.map((block: any) => {
    if (block?.type === 'text') return String(block.text ?? '');
    if (block?.type === 'tool_result') {
      const text = typeof block.content === 'string' ? block.content : contentText(block.content, boundToolPayloads, stage);
      return boundToolPayloads ? truncateToolPayload(text, block) : text;
    }
    if (block?.type === 'tool_use') {
      const text = JSON.stringify(block.input ?? {});
      return `[tool_use ${ block.name ?? 'tool' } ${ boundToolPayloads ? truncateToolPayload(text, block.input) : text }]`;
    }
    if (block?.type === 'image') {
      if (block?.source?.type === 'base64' && stage) {
        const savedPath = stage(block);
        return savedPath ? `[Image attached — read it at: ${ savedPath }]` : '';
      }
      return '[Image attachment is present in the Sulla conversation.]';
    }
    return '';
  }).filter(Boolean).join('\n');
}

function hasBase64Image(messages: ChatMessage[]): boolean {
  const inspect = (content: unknown): boolean => {
    if (!Array.isArray(content)) return false;
    return content.some((block: any) => {
      if (block?.type === 'image' && block?.source?.type === 'base64' && typeof block?.source?.data === 'string' && block.source.data.length > 0) return true;
      if (block?.type === 'tool_result' && Array.isArray(block.content)) return inspect(block.content);
      return false;
    });
  };
  return messages.some(message => inspect(message.content));
}

function transcriptEntry(message: ChatMessage, boundToolPayloads = false, stage?: ImageStager): string {
  if (message.role === 'system') return '';
  let text = contentText(message.content, boundToolPayloads, stage).trim();
  if (message.role === 'tool' && boundToolPayloads) text = truncateToolPayload(text, message.content);
  if (!text) return '';
  const label = message.role === 'assistant' ? 'Assistant' : message.role === 'user' ? 'User' : 'Tool';
  return `${ label }:\n${ text }`;
}

function fullTranscript(messages: ChatMessage[], stage?: ImageStager): string {
  return messages.map(message => transcriptEntry(message, false, stage)).filter(Boolean).join('\n\n');
}

/** Keep the complete current request and replay only the recent history that fits the provider input. */
function boundedTranscript(messages: ChatMessage[], fits: (prompt: string) => boolean, stage?: ImageStager): string {
  const omitted = '[Earlier Sulla conversation history omitted for this provider session.]';
  const entries = messages.map(message => transcriptEntry(message, true, stage));
  const full = entries.filter(Boolean).join('\n\n');
  if (fits(full)) return full;
  const latest = messages.findLastIndex((message, index) => message.role === 'user' && entries[index]);
  if (latest < 0) return '';
  const request = entries[latest];
  let prompt = request;
  for (let i = latest - 1; i >= 0; i--) {
    const entry = entries[i];
    if (!entry) continue;
    const next = `${ entry }\n\n${ prompt }`;
    if (!fits(`${ omitted }\n\n${ next }`)) {
      const notice = `${ omitted }\n\n${ prompt }`;
      return fits(notice) ? notice : prompt;
    }
    prompt = next;
  }
  return prompt;
}

function latestTurn(messages: ChatMessage[], stage?: ImageStager): string {
  const turns: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'user') {
      if (turns.length) break;
      continue;
    }
    const text = contentText(message.content, false, stage).trim();
    if (text) turns.unshift(`User:\n${ text }`);
  }
  return turns.join('\n\n') || fullTranscript(messages, stage);
}

function numeric(source: any, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

async function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined, createAbortError: () => Error): Promise<T> {
  if (!signal) return await promise;
  if (signal.aborted) {
    promise.catch(() => {});
    throw createAbortError();
  }
  return await new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(createAbortError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function recordEngineUsage(providerId: string, usage: any, model: string, durationMs: number): Promise<void> {
  if (!usage || typeof usage !== 'object') return;
  await providerUsage.recordCliUsage(providerId, {
    duration_ms:                 numeric(usage, 'duration_ms') ?? durationMs,
    input_tokens:                numeric(usage, 'input_tokens', 'input'),
    output_tokens:               numeric(usage, 'output_tokens', 'output'),
    cached_input_tokens:         numeric(usage, 'cached_input_tokens', 'cached'),
    cache_creation_input_tokens: numeric(usage, 'cache_creation_input_tokens', 'cache_write'),
    cache_read_input_tokens:     numeric(usage, 'cache_read_input_tokens', 'cache_read'),
    cost_usd:                    numeric(usage, 'cost_usd', 'cost'),
    model,
  });
}

/**
 * Shared process/session lifecycle for JSON-streaming coding CLIs.
 * Provider subclasses only describe argv/env and normalize one JSONL event.
 */
export class CliAgentService extends BaseLanguageModel {
  private readonly sessions = new Map<string, string>();
  private readonly spawnAdmission = new ModelCliStartAdmission();
  protected effort = '';

  constructor(
    protected readonly spec: CliAgentSpec,
    private readonly diagnostics = new ModelCliErrorDiagnostics(line => log.warn(line), undefined, undefined, new ConversationLoggerModelCliLifecycleTraceWriter()),
  ) {
    super({ id: spec.id, model: spec.autoModel, baseUrl: 'local-vm' });
  }

  setEffort(effort?: string): void {
    this.effort = typeof effort === 'string' ? effort.trim() : '';
  }

  override getEffort(): string {
    return this.effort;
  }

  override managesOwnLoop(): boolean {
    return true;
  }

  override getProviderName(): string {
    return this.spec.name;
  }

  override getModel(): string {
    return this.model || this.spec.autoModel;
  }

  override getContextWindow(): number {
    return this.spec.contextWindow;
  }

  protected async healthCheck(): Promise<boolean> {
    return true;
  }

  protected async sendRawRequest(messages: ChatMessage[], options: any): Promise<any> {
    const diagnostics = this.diagnostics.start(this.spec.id, options.state);
    return diagnostics.execute(run => runWithCliFaultRecovery(this.spec.name, attempt => {
      run.beginAttempt(attempt);
      return this.runCli(attempt === 1 ? messages : recoveryMessages(messages), {}, { ...options, diagnosticRun: run });
    }, {
      signal:   options.signal,
      canRetry: () => true,
      onRetry:  (error, attempt) => run.retry(error, attempt),
    }));
  }

  protected normalizeResponse(raw: any): NormalizedResponse {
    return this.toResponse(raw, 0);
  }

  override async chatStream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options: { signal?: AbortSignal; conversationId?: string; profileId?: string; usageEventId?: string; state?: BaseThreadState | any } = {},
  ): Promise<NormalizedResponse | null> {
    const started = performance.now();
    const diagnostics = this.diagnostics.start(this.spec.id, options.state);
    const guardedCallbacks: StreamCallbacks = {
      ...callbacks,
      onToken: (token: string) => {
        callbacks.onToken?.(token);
      },
      onToolEvent: (event) => {
        callbacks.onToolEvent?.(event);
      },
    };
    let streamedText = '';
    guardedCallbacks.onToken = (token: string) => {
      streamedText += token;
      callbacks.onToken?.(token);
    };
    const result = await diagnostics.execute(run => runWithCliFaultRecovery(this.spec.name, attempt => {
      run.beginAttempt(attempt);
      return this.runCli(attempt === 1 ? messages : recoveryMessages(messages), guardedCallbacks, { ...options, diagnosticRun: run });
    }, {
      signal:   options.signal,
      canRetry: () => true,
      onRetry:  (error, attempt) => run.retry(error, attempt),
    }));
    if (streamedText) result.text = streamedText;
    const response = this.toResponse(result, Math.round(performance.now() - started));
    await this.recordMeterableTokens(response, options.profileId, options.usageEventId, this.usageEventId(messages, options, this.getModel()));
    return response;
  }

  private toResponse(raw: any, durationMs: number): NormalizedResponse {
    const usage = raw?.usage ?? {};
    const normalizedUsage = {
      input_tokens:        numeric(usage, 'input_tokens', 'input') ?? 0,
      output_tokens:       numeric(usage, 'output_tokens', 'output') ?? 0,
      cached_input_tokens: numeric(usage, 'cached_input_tokens', 'cached') ?? 0,
    };
    return {
      content:  raw?.text ?? '',
      metadata: {
        tokens_used:       usageTokenTotal(normalizedUsage),
        time_spent:        durationMs,
        prompt_tokens:     normalizedUsage.input_tokens,
        completion_tokens: normalizedUsage.output_tokens,
        model:             this.getModel(),
        finish_reason:     FinishReason.Stop,
      },
    };
  }

  /**
   * The durable store is authoritative: the container launcher drops a stored id when a
   * container starts with an empty CLI home, and this cached, long-lived service must not
   * keep resuming that id from memory. The in-memory copy is only a fallback when the
   * store is unavailable.
   */
  private async getSession(conversationId: string): Promise<string | undefined> {
    try {
      const stored = await providerSessionStore.get(`${ this.spec.id }_session:${ conversationId }`);
      if (stored) this.sessions.set(conversationId, stored);
      else this.sessions.delete(conversationId);
      return stored || undefined;
    } catch { /* Durable store unavailable — fall back to this process's copy */ }
    return this.sessions.get(conversationId);
  }

  private async setSession(conversationId: string, sessionId: string): Promise<void> {
    this.sessions.set(conversationId, sessionId);
    try { await providerSessionStore.set(`${ this.spec.id }_session:${ conversationId }`, sessionId) } catch { /* memory-only fallback */ }
  }

  private async deleteSession(conversationId: string): Promise<void> {
    this.sessions.delete(conversationId);
    try { await providerSessionStore.delete(`${ this.spec.id }_session:${ conversationId }`) } catch { /* non-fatal */ }
  }

  private registerMcpSession(state?: BaseThreadState): RegisteredSession | null {
    if (!state) return null;
    try {
      const host = getMCPServerHost();
      return host.running ? host.registerSession(state, MCP_SESSION_TTL_MS) : null;
    } catch (err) {
      log.warn(`[${ this.spec.name }] MCP session unavailable: ${ (err as Error)?.message ?? err }`);
      return null;
    }
  }

  private async runCli(
    messages: ChatMessage[],
    callbacks: Partial<StreamCallbacks>,
    options: { signal?: AbortSignal; conversationId?: string; state?: BaseThreadState; diagnosticRun?: ModelCliDiagnosticRun },
    retryWithoutSession = false,
  ): Promise<{ text: string; usage?: any }> {
    if (options.state?.metadata?.supportSessionId) {
      throw new Error('This provider’s native tools are unavailable in remote support chat. Select a provider with scoped support tools.');
    }
    if (process.platform === 'win32') {
      throw new Error(`${ this.spec.name } requires the Sulla VM, which is not available on Windows yet.`);
    }

    const conversationId = options.conversationId ?? '__default__';
    const existingSession = retryWithoutSession ? undefined : await this.getSession(conversationId);
    const systemPrompt = systemPromptFromMessages(messages);
    const format = (text: string) => this.spec.systemPromptInUserMessage && systemPrompt
      ? `<system_instructions>\n${ systemPrompt }\n</system_instructions>\n\n${ text }`
      : text;
    const encode = (text: string) => this.spec.encodePrompt?.(format(text)) ?? format(text);
    const maxPromptBytes = this.spec.maxEncodedPromptBytes;
    const fits = (text: string) => !maxPromptBytes || Buffer.byteLength(encode(text), 'utf8') <= maxPromptBytes;
    const rawPrompt = existingSession ? latestTurn(messages)
      : maxPromptBytes ? boundedTranscript(messages, fits) : fullTranscript(messages);
    if (!rawPrompt.trim()) throw new Error(`${ this.spec.name } received no extractable prompt.`);

    const abortError = () => {
      const error = new Error(`${ this.spec.name } run aborted`);
      error.name = 'AbortError';
      return error;
    };
    const preparedWorkerPrompt = await prepareWorkerTurnPrompt(options.state, rawPrompt);
    if (options.signal?.aborted) throw abortError();
    let prompt = format(preparedWorkerPrompt.prompt);
    if (maxPromptBytes && Buffer.byteLength(encode(preparedWorkerPrompt.prompt), 'utf8') > maxPromptBytes) {
      const { InfrastructureFailure } = await import('./providerRecovery');
      throw new InfrastructureFailure(`${ this.spec.name } cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.`);
    }
    const mcpSession = this.spec.buildEnv || this.spec.writeMcpConfig || this.spec.createToolProtocol ? this.registerMcpSession(options.state) : null;
    const transport = this.spec.containerProvider && this.spec.containerBinary ? getProviderExecutionTransport() : null;
    const useContainerTransport = transport?.runtime === 'container';
    const context: CliAgentRunContext = {
      existingSession,
      mcpSession,
      systemPrompt,
      model:  this.model && this.model !== this.spec.autoModel ? this.model : undefined,
      effort: this.effort || undefined,
    };
    let mcpConfigPath: string | null = null;
    const attachmentRefs: ProviderFileRef[] = [];
    const disposeAttachments = () => {
      for (const ref of attachmentRefs.splice(0)) {
        try { void ref.dispose() } catch { /* already gone */ }
      }
    };
    const cleanupMcpResources = () => {
      try { mcpSession?.revoke() } catch { /* already revoked */ }
      if (mcpConfigPath) {
        const configPath = mcpConfigPath;
        mcpConfigPath = null;
        try {
          const stat = fs.statSync(configPath);
          if (stat.isDirectory()) fs.rmSync(configPath, { recursive: true });
          else fs.unlinkSync(configPath);
        } catch { /* already gone */ }
      }
    };
    let transportContext: Awaited<ReturnType<NonNullable<typeof transport>['context']>> | null = null;
    let proc: childProcess.ChildProcessWithoutNullStreams;
    const spawnPriority = options.state?.metadata?.isSubAgent === false && messages.at(-1)?.metadata?.source === 'user'
      ? 'human' : 'automatic';
    const pidFile = newRemotePidFile(`sulla-${ this.spec.id }`);
    try {
      if (mcpSession?.prepareCliLease) {
        await awaitWithAbort(mcpSession.prepareCliLease(), options.signal, abortError);
      }
      if (options.signal?.aborted) throw abortError();

      if (useContainerTransport && transport && this.spec.containerProvider && this.spec.containerBinary) {
        transportContext = await transport.context({
          provider:          this.spec.containerProvider,
          model:             context.model,
          conversationId,
          state:             options.state,
          providerSessionId: existingSession,
          toolSessionId:     mcpSession?.id,
        });
        if (hasBase64Image(messages) && transport.files?.write) {
          const activeContext = transportContext;
          const stagedRaw = await stageImagePaths(
            stage => (existingSession ? latestTurn(messages, stage)
              : maxPromptBytes ? boundedTranscript(messages, fits, stage) : fullTranscript(messages, stage)),
            async(block) => {
              const data = typeof block?.source?.data === 'string' ? block.source.data : '';
              if (!data) return null;
              const mediaType = typeof block?.source?.media_type === 'string' ? block.source.media_type : 'image/png';
              const rawExt = mediaType.split('/')[1]?.split('+')[0] || 'png';
              const ext = /^[a-zA-Z0-9]+$/.test(rawExt) ? rawExt : 'png';
              const suggestedName = `attachment-${ Date.now() }-${ crypto.randomBytes(4).toString('hex') }.${ ext }`;
              const ref = await transport.files.write({
                context: activeContext, purpose: 'attachment', suggestedName, data: Buffer.from(data, 'base64'), mode: 0o600,
              });
              attachmentRefs.push(ref);
              return ref.path;
            },
          );
          if (stagedRaw.trim()) {
            const prefixLen = preparedWorkerPrompt.prompt.length - rawPrompt.length;
            const prefix = prefixLen > 0 && preparedWorkerPrompt.prompt.endsWith(rawPrompt)
              ? preparedWorkerPrompt.prompt.slice(0, prefixLen)
              : '';
            prompt = format(`${ prefix }${ stagedRaw }`);
          }
        }
        const providerConfig = requireBrokeredContainerAuth(transportContext);
        const toolConfig = mcpSession ? requireContainerToolConfig(transportContext) : undefined;
        if (!providerConfig?.baseUrl || !transportContext.workspaceRoot) {
          throw new Error(`${ this.spec.name } container transport is missing a brokered endpoint or workspace.`);
        }
        context.containerRuntime = {
          workspaceRoot: transportContext.workspaceRoot,
          bridgeBaseUrl: providerConfig.baseUrl,
          mcpUrl:        toolConfig?.mcpUrl,
        };
        const containerEnv: Record<string, string> = {
          ...providerConfig.environment,
          ...toolConfig?.environment,
          ...(this.spec.buildEnv?.(context) ?? {}),
        };
        proc = await this.spawnAdmission.start(options.signal, spawnPriority, () => transport.spawn({
          context:         transportContext!,
          providerCommand: {
            executable: this.spec.containerBinary!,
            args:       this.spec.buildArgs(context),
            env:        containerEnv,
            cwd:        transportContext!.workspaceRoot,
          },
        }), () => {
          options.diagnosticRun?.runtimeExecStarted();
          try { callbacks.onModelRequestStart?.() } catch { /* renderer unavailable */ }
        }, new ModelCliMemoryWaitActivity(callbacks.onActivity).onMemoryWaitChange);
      } else {
        if (mcpSession && this.spec.writeMcpConfig) {
          mcpConfigPath = this.spec.writeMcpConfig(mcpSession);
          context.mcpConfigPath = mcpConfigPath;
        }

        const args = this.spec.buildArgs(context).map(shq).join(' ');
        const env = {
          HOME:               this.spec.useGuestHome ? '' : os.homedir(),
          PATH:               '$HOME/.local/bin:/mnt/data/npm-global/bin:$PATH',
          SULLA_TOOL_SESSION: this.spec.createToolProtocol ? '' : mcpSession?.id ?? '',
          ...(this.spec.buildEnv?.(context) ?? {}),
        };
        const envAssignments = Object.entries(env).filter(([, value]) => value !== '').map(([key, value]) => {
          if (key === 'PATH') return `${ key }=${ value }`;
          return `${ key }=${ shq(value) }`;
        }).join(' ');
        const innerCommand = `${ buildRemotePidRecordCommand(pidFile) }; export ${ envAssignments }; exec ${ args }`;
        proc = await this.spawnAdmission.start(options.signal, spawnPriority, () => childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', innerCommand], {
          env: { ...process.env, TERM: 'dumb' },
        }), () => {
          options.diagnosticRun?.runtimeExecStarted();
          try { callbacks.onModelRequestStart?.() } catch { /* renderer unavailable */ }
        }, new ModelCliMemoryWaitActivity(callbacks.onActivity).onMemoryWaitChange);
      }
    } catch (error) {
      cleanupMcpResources();
      disposeAttachments();
      throw error;
    }
    return await new Promise((resolve, reject) => {
      const started = Date.now();
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let text = '';
      let sessionId = existingSession;
      let usage: any = null;
      let errorMessage = '';
      let sawTerminalResult = false;
      // Whole-loop liveness (Jonathon, 2026-11-24): stream bytes, tool starts,
      // tool results, and tools still running all count as activity.
      const liveness = new RunLivenessClock(STALL_TIMEOUT_MS, LONG_TOOL_CEILING_MS);
      let stopped = false;
      let settled = false;
      let sawToolExecution = false;
      let unresolvedTool = false;
      let watchdog: ReturnType<typeof setInterval> | undefined;
      let terminationPromise: Promise<void> | undefined;
      const safeToReplay = () => !protocol?.mayHaveExecutedWork?.() && liveness.toolsInFlight === 0 && !unresolvedTool && !(this.spec.avoidReplayAfterTools && (sawToolExecution || text));

      const cleanup = () => {
        cleanupMcpResources();
        disposeAttachments();
        options.signal?.removeEventListener('abort', abort);
        if (watchdog) clearInterval(watchdog);
      };
      const remoteKill = async(signal: 'TERM' | 'KILL') => {
        if (useContainerTransport && transport && transportContext) {
          await transport.terminate({ context: transportContext, process: proc, signal });
          return;
        }
        const killer = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', buildRemoteKillCommand(pidFile, signal)], {
          env: { ...process.env, TERM: 'dumb' }, stdio: 'ignore', detached: true,
        });
        killer.unref();
        await waitForKillHelper(killer);
      };
      const stop = () => {
        if (terminationPromise) return terminationPromise;
        stopped = true;
        try { mcpSession?.revoke() } catch { /* already revoked */ }
        terminationPromise = terminateCliChild(proc, remoteKill);
        return terminationPromise;
      };
      const rejectOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const abort = () => {
        const rejectAbort = () => {
          const error = new Error(`${ this.spec.name } run aborted`);
          error.name = 'AbortError';
          rejectOnce(error);
        };
        void stop().then(rejectAbort, rejectAbort);
      };
      if (options.signal?.aborted) abort();
      else options.signal?.addEventListener('abort', abort);

      if (stopped) return;

      watchdog = setInterval(() => {
        const verdict = liveness.verdict();
        if (verdict.kind === 'alive') return;
        if (verdict.kind === 'tool_hung') {
          options.diagnosticRun?.timeout();
          unresolvedTool = true;
          errorMessage = `${ this.spec.name } ${ describeHungTool(verdict.tool) }, with no other activity.`;
          void stop().then(() => {
            proc.removeAllListeners('error');
            proc.on('error', () => { /* late child error after forced teardown */ });
            if (sessionId) this.setSession(conversationId, sessionId).catch(() => {});
            rejectOnce(new CliFaultError('stall', `${ errorMessage } Recovery was not attempted because replay could duplicate side effects.`, undefined, false, true));
          }, error => rejectOnce(error instanceof Error ? error : new CliFaultError('transport', String(error), error, false)));
          return;
        }
        options.diagnosticRun?.timeout();
        errorMessage = `${ this.spec.name } stalled with no stream activity and no tool running for 15 minutes.`;
        void stop().then(() => {
          proc.removeAllListeners('error');
          proc.on('error', () => { /* late child error after forced teardown */ });
          if (sessionId) this.setSession(conversationId, sessionId).catch(() => {});
          const retrySafe = safeToReplay();
          rejectOnce(new CliFaultError('stall', errorMessage, undefined, retrySafe, !retrySafe));
        }, error => rejectOnce(error instanceof Error ? error : new CliFaultError('transport', String(error), error, false)));
      }, 30_000);
      watchdog.unref?.();

      const protocol = mcpSession && this.spec.createToolProtocol?.(
        context, prompt, message => proc.stdin.write(`${ JSON.stringify(message) }\n`), () => proc.stdin.end(),
      );
      const processLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: any;
        try { parsed = JSON.parse(trimmed) } catch { return }
        const event = protocol ? protocol.receive(parsed) : this.spec.parseEvent(parsed);
        if (event.modelRequestStarted) {
          callbacks.onModelRequestStart?.();
          void preparedWorkerPrompt.acknowledge().catch(error =>
            log.warn(`[${ this.spec.name }] queued worker-message acknowledgement failed: ${ (error as Error)?.message ?? error }`));
        }
        if (event.toolState?.toolUseId) {
          if (this.spec.avoidReplayAfterTools) sawToolExecution = true;
          // A failed, errored or cancelled call is over too; only 'started' holds the run open.
          if (event.toolState.status !== 'started') liveness.toolFinished(event.toolState.toolUseId);
          else {
            sawToolExecution = true;
            if (liveness.toolStarted(event.toolState.toolUseId, event.toolState.toolName)) {
              try { callbacks.onToolStarted?.({ toolUseId: event.toolState.toolUseId, toolName: event.toolState.toolName }) } catch { /* UI callback */ }
            }
          }
        }
        if (event.sessionId) sessionId = event.sessionId;
        if (event.terminal) sawTerminalResult = true;
        if (event.usage) {
          if (this.spec.accumulateUsage) {
            usage ??= {};
            for (const [key, value] of Object.entries(event.usage)) {
              if (typeof value === 'number' && Number.isFinite(value)) {
                usage[key] = (typeof usage[key] === 'number' ? usage[key] : 0) + value;
              } else if (value !== undefined) {
                usage[key] = value;
              }
            }
          } else {
            usage = event.usage;
          }
        }
        if (event.error) {
          errorMessage = event.error;
          if (event.failureEvidence) options.diagnosticRun?.observeProviderEvidence(event.failureEvidence);
        }
        if (event.messageBoundary) {
          try { callbacks.onMessageBoundary?.() } catch { /* UI callback */ }
        }
        if (event.activity) {
          try { callbacks.onActivity?.(event.activity, event.toolState?.status === 'started' ? 'tool' : undefined) } catch { /* UI callback */ }
        }
        if (event.toolEvent) {
          try { callbacks.onToolEvent?.(event.toolEvent) } catch { /* UI callback */ }
        }
        const delta = event.text || (!text ? event.finalText : undefined);
        if (delta) {
          text += delta;
          try { callbacks.onToken?.(delta) } catch { /* UI callback */ }
        }
      };

      proc.stdout.on('data', chunk => {
        if (settled) return;
        options.diagnosticRun?.activity();
        liveness.touch();
        try { callbacks.onLiveness?.() } catch { /* liveness reporting is best-effort */ }
        stdoutBuffer += chunk.toString('utf8');
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      });
      proc.stderr.on('data', chunk => {
        if (settled) return;
        liveness.touch();
        stderrBuffer += chunk.toString('utf8');
      });
      proc.stdin.on('error', () => { /* early CLI exit */ });
      if (protocol) protocol.start();
      else proc.stdin.end(this.spec.encodePrompt?.(prompt) ?? prompt);

      proc.on('error', async(err) => {
        if (sessionId) {
          try { await this.setSession(conversationId, sessionId) } catch (error) {
            rejectOnce(new CliFaultError('transport', `${ this.spec.name } session state could not be persisted safely.`, error, false, true));
            return;
          }
        }
        const retrySafe = safeToReplay();
        const safety = retrySafe ? '' : ' Recovery was not attempted because a tool or approval was still unresolved.';
        rejectOnce(new CliFaultError('spawn', `${ this.spec.name } process error: ${ err.message }.${ safety }`, err, retrySafe, !retrySafe));
      });
      proc.on('close', async(code) => {
        options.diagnosticRun?.runtimeExecExited(options.signal?.aborted ? 'cancelled' : code === 0 ? 'completed' : 'failed');
        if (settled) return;
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
          stdoutBuffer = '';
        }
        if (terminationPromise && (options.signal?.aborted || errorMessage)) {
          options.signal?.removeEventListener('abort', abort);
          if (watchdog) clearInterval(watchdog);
          try { mcpSession?.revoke() } catch { /* already revoked */ }
          disposeAttachments();
          if (mcpConfigPath) {
            try {
              const stat = fs.statSync(mcpConfigPath);
              if (stat.isDirectory()) fs.rmSync(mcpConfigPath, { recursive: true });
              else fs.unlinkSync(mcpConfigPath);
            } catch { /* already gone */ }
          }
          proc.removeAllListeners('error');
          proc.on('error', () => { /* late child error after termination */ });
          if (sessionId) {
            try { await this.setSession(conversationId, sessionId) } catch (error) {
              rejectOnce(new CliFaultError('transport', `${ this.spec.name } session state could not be persisted safely.`, error, false, true));
            }
          }
          return;
        }
        settled = true;
        cleanup();
        if (options.signal?.aborted) {
          const error = new Error(`${ this.spec.name } run aborted`);
          error.name = 'AbortError';
          reject(error);
          return;
        }

        const combinedError = `${ errorMessage } ${ stderrBuffer.slice(-1_000) }`.trim();
        if (sessionId) {
          try { await this.setSession(conversationId, sessionId) } catch (error) {
            reject(new CliFaultError('transport', `${ this.spec.name } session state could not be persisted safely.`, error, false, true));
            return;
          }
        }
        if (existingSession && !retryWithoutSession && !sawToolExecution && !text && (code !== 0 || Boolean(errorMessage)) && this.spec.isResumeFailure?.(combinedError)) {
          options.diagnosticRun?.retry(new CliFaultError('process_exit', 'CLI session resume retry'));
          void this.deleteSession(conversationId).then(() => this.runCli(messages, callbacks, options, true)).then(resolve, reject);
          return;
        }
        if (code === 127) {
          const { InfrastructureFailure } = await import('./providerRecovery');
          reject(new InfrastructureFailure(this.spec.missingMessage));
          return;
        }
        if (errorMessage || code !== 0) {
          const message = `${ this.spec.name }: ${ combinedError || `exited with code ${ code }` }`;
          if (/unauthorized|invalid api key|credential|quota|usage balance|weekly limit|session limit|rate limit|too many requests|unsupported (?:model|thought_level)/i.test(combinedError)) {
            reject(new Error(message));
          } else {
            const retrySafe = safeToReplay() && !isPermanentCliFailure(combinedError);
            const safety = retrySafe ? '' : ' Recovery was not attempted because a tool or approval was still unresolved.';
            reject(new CliFaultError(errorMessage.includes('stalled') ? 'stall' : 'process_exit', `${ message }${ safety }`, undefined, retrySafe, !safeToReplay()));
          }
          return;
        }
        if (!sawTerminalResult) {
          const retrySafe = safeToReplay();
          reject(new CliFaultError('protocol', `${ this.spec.name } exited before emitting a terminal result event.`, undefined, retrySafe, !retrySafe));
          return;
        }
        if (!text.trim()) {
          const retrySafe = safeToReplay() && !isPermanentCliFailure(stderrBuffer);
          const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
          reject(new CliFaultError('protocol', `${ this.spec.name } returned no text. ${ stderrBuffer.trim().slice(-300) }${ safety }`, undefined, retrySafe, !safeToReplay()));
          return;
        }
        recordEngineUsage(this.spec.id, usage, this.getModel(), Date.now() - started).catch(() => {});
        const usageThreadId = options.state?.metadata?.threadId;
        if (this.spec.id === 'antigravity' && usage && usageThreadId) {
          try {
            const recordThreadUsage = providerUsage.recordAgentThreadTokenUsage;
            if (typeof recordThreadUsage === 'function') {
              recordThreadUsage({
                provider:              'antigravity',
                threadId:              String(usageThreadId),
                model:                 this.getModel(),
                sessionMode:           existingSession && !retryWithoutSession ? 'resume' : retryWithoutSession ? 'reseed' : 'new',
                inputTokens:           numeric(usage, 'input_tokens', 'input') ?? null,
                cachedInputTokens:     numeric(usage, 'cached_input_tokens', 'cached') ?? null,
                cacheWriteInputTokens: numeric(usage, 'cache_creation_input_tokens') ?? null,
                outputTokens:          numeric(usage, 'output_tokens', 'output') ?? null,
                reasoningTokens:       null,
              }).catch(() => {});
            }
          } catch { /* partial test mocks omit thread usage */ }
        }
        settled = true;
        resolve({ text, usage });
      });
    });
  }
}

/** A short-lived Cursor plugin is its supported per-process MCP config surface. */
export function writeCursorMcpPlugin(session: RegisteredSession): string {
  const dir = path.join(paths.sullaConfig, 'mcp-configs', `cursor-${ session.id }`);
  const manifestDir = path.join(dir, '.cursor-plugin');
  fs.mkdirSync(manifestDir, { recursive: true });
  fs.writeFileSync(path.join(manifestDir, 'plugin.json'), JSON.stringify({
    name:        'sulla-native',
    version:     '1.0.0',
    description: 'Sulla Desktop graph-bound tools',
  }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'mcp.json'), JSON.stringify({
    mcpServers: {
      'sulla-native': {
        url:     session.url,
        headers: { Authorization: session.header },
      },
    },
  }), { mode: 0o600 });
  return dir;
}
