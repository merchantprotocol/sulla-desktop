// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  getProviderExecutionTransport,
  requireBrokeredContainerAuth,
  requireContainerToolConfig,
  type ProviderExecutionTransport,
  type ProviderName,
} from './ProviderExecutionTransport';
import { BaseLanguageModel, type ChatMessage, type NormalizedResponse, type StreamCallbacks, FinishReason, usageTokenTotal } from './BaseLanguageModel';
import { ModelCliStartAdmission } from './ModelCliStartAdmission';
import { buildRemoteKillCommand, buildRemotePidRecordCommand, newRemotePidFile } from './claudeLaunchCommand';
import { CliFaultError, isPermanentCliFailure, recoveryMessages, runWithCliFaultRecovery, terminateCliChild, waitForKillHelper } from './cliFaultRecovery';
import { CandidateIncompatible } from './failures';
import { InfrastructureFailure } from './providerRecovery';
import { ConversationLoggerModelCliLifecycleTraceWriter, ModelCliErrorDiagnostics, type ModelCliDiagnosticRun, type ModelCliId, type ModelCliProviderEvidence } from './ModelCliErrorDiagnostics';
import { truncateToolPayload } from './cliTranscriptToolPayload';
import { systemPromptFromMessages } from './cliSystemPromptFile';
import { providerSessionStore } from './providerSessionStore';
import { NativeSubagentToolClassifier } from './NativeSubagentToolClassifier';
import { NativeSubagentTurnTracker } from './NativeSubagentTurnTracker';
import { NativeSubagentActivity } from '../app/Services/NativeSubagentActivityRegistry';
import { prepareWorkerTurnPrompt } from '../tools/agents/workerMessaging';
import { isSystemSteer, onSteer, reofferPendingSteers, steerText } from '../utils/steerChannel';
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
  /** True when the provider begins a new response segment (for example after a live steer). */
  messageBoundary?: boolean;
  /** True when the protocol just entered a safe boundary to re-offer deferred steers. */
  reofferSteers?: boolean;
  text?:      string;
  finalText?: string;
  terminal?:  boolean;
  sessionId?: string;
  usage?:     Record<string, unknown>;
  activity?:  string;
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
    /** Set only on the start of a native sub-agent call the provider's policy allows: label fields, never prompts. */
    subagent?: Record<string, string>;
  };
  error?: string;
  failureEvidence?: ModelCliProviderEvidence;
}

export interface CliAgentRunContext {
  existingSession?:           string;
  mcpSession:                 RegisteredSession | null;
  mcpConfigPath?:             string;
  systemPrompt:               string;
  model?:                     string;
  effort?:                    string;
  allowNativeContainerTools?: boolean;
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
  /** Deliver a mid-turn steer into the live session; returns true if accepted. */
  steer?(message: ChatMessage, text: string): boolean;
  /** Close steering on turn end/failure; when handBack is true, unconsumed steers return to pending. */
  closeSteering?(handBack: boolean): void;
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

function contentText(content: ChatMessage['content'], boundToolPayloads = false): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return String(content ?? '');
  return content.map((block: any) => {
    if (block?.type === 'text') return String(block.text ?? '');
    if (block?.type === 'tool_result') {
      const text = typeof block.content === 'string' ? block.content : contentText(block.content, boundToolPayloads);
      return boundToolPayloads ? truncateToolPayload(text, block) : text;
    }
    if (block?.type === 'tool_use') {
      const text = JSON.stringify(block.input ?? {});
      return `[tool_use ${ block.name ?? 'tool' } ${ boundToolPayloads ? truncateToolPayload(text, block.input) : text }]`;
    }
    if (block?.type === 'image') return '[Image attachment is present in the Sulla conversation.]';
    return '';
  }).filter(Boolean).join('\n');
}

function transcriptEntry(message: ChatMessage, boundToolPayloads = false): string {
  if (message.role === 'system') return '';
  let text = contentText(message.content, boundToolPayloads).trim();
  if (message.role === 'tool' && boundToolPayloads) text = truncateToolPayload(text, message.content);
  if (!text) return '';
  const label = message.role === 'assistant' ? 'Assistant' : message.role === 'user' ? 'User' : 'Tool';
  return `${ label }:\n${ text }`;
}

function fullTranscript(messages: ChatMessage[]): string {
  return messages.map(message => transcriptEntry(message)).filter(Boolean).join('\n\n');
}

/** Keep the complete current request and replay only the recent history that fits the provider input. */
function boundedTranscript(messages: ChatMessage[], fits: (prompt: string) => boolean): string {
  const omitted = '[Earlier Sulla conversation history omitted for this provider session.]';
  const entries = messages.map(message => transcriptEntry(message, true));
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

function latestTurn(messages: ChatMessage[]): string {
  const turns: string[] = [];
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message.role !== 'user') {
      if (turns.length) break;
      continue;
    }
    const text = contentText(message.content).trim();
    if (text) turns.unshift(`User:\n${ text }`);
  }
  return turns.join('\n\n') || fullTranscript(messages);
}

function numeric(source: any, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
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
  private readonly spawnAdmission: ModelCliStartAdmission;
  protected readonly transportProvider: () => ProviderExecutionTransport;
  protected effort = '';

  constructor(
    protected readonly spec: CliAgentSpec,
    private readonly diagnostics = new ModelCliErrorDiagnostics(line => log.warn(line), undefined, undefined, new ConversationLoggerModelCliLifecycleTraceWriter()),
    startDependencies: {
      spawnAdmission?: ModelCliStartAdmission;
      transportProvider?: () => ProviderExecutionTransport;
    } = {},
  ) {
    super({ id: spec.id, model: spec.autoModel, baseUrl: 'local-vm' });
    this.spawnAdmission = startDependencies.spawnAdmission ?? new ModelCliStartAdmission();
    this.transportProvider = startDependencies.transportProvider ?? getProviderExecutionTransport;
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

  override supportsContainerTransport(): boolean {
    return Boolean(this.spec.containerProvider && this.spec.containerBinary);
  }

  override requiredContainerBinary(): string | null {
    return this.spec.containerBinary ?? null;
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
    let pendingBoundaryBreak = false;
    guardedCallbacks.onMessageBoundary = () => {
      if (streamedText) pendingBoundaryBreak = true;
      callbacks.onMessageBoundary?.();
    };
    guardedCallbacks.onToken = (token: string) => {
      if (token) {
        if (pendingBoundaryBreak && streamedText && !streamedText.endsWith('\n\n')) {
          streamedText += '\n\n';
        }
        pendingBoundaryBreak = false;
      }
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
  private isStatelessConversation(conversationId: string): boolean {
    return conversationId === '__default__';
  }

  private async getSession(conversationId: string): Promise<string | undefined> {
    if (this.isStatelessConversation(conversationId)) return undefined;
    try {
      const stored = await providerSessionStore.get(`${ this.spec.id }_session:${ conversationId }`);
      if (stored) this.sessions.set(conversationId, stored);
      else this.sessions.delete(conversationId);
      return stored || undefined;
    } catch { /* Durable store unavailable — fall back to this process's copy */ }
    return this.sessions.get(conversationId);
  }

  private async setSession(conversationId: string, sessionId: string): Promise<void> {
    if (this.isStatelessConversation(conversationId)) return;
    this.sessions.set(conversationId, sessionId);
    try { await providerSessionStore.set(`${ this.spec.id }_session:${ conversationId }`, sessionId) } catch { /* memory-only fallback */ }
  }

  private async deleteSession(conversationId: string): Promise<void> {
    if (this.isStatelessConversation(conversationId)) return;
    this.sessions.delete(conversationId);
    try { await providerSessionStore.delete(`${ this.spec.id }_session:${ conversationId }`) } catch { /* non-fatal */ }
  }

  private acquireMcpSession(
    state?: BaseThreadState,
    useContainerTransport = false,
  ): { session: RegisteredSession; persistent: boolean; reused: boolean } | null {
    if (!state) return null;
    try {
      const host = getMCPServerHost();
      if (!host.running) return null;
      if (useContainerTransport && typeof host.acquireContainerSession === 'function') {
        return host.acquireContainerSession(state, MCP_SESSION_TTL_MS);
      }
      return { session: host.registerSession(state, MCP_SESSION_TTL_MS), persistent: false, reused: false };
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

    const preparedWorkerPrompt = await prepareWorkerTurnPrompt(options.state, rawPrompt);
    if (options.signal?.aborted) {
      const error = new Error(`${ this.spec.name } run aborted`);
      error.name = 'AbortError';
      throw error;
    }
    const prompt = format(preparedWorkerPrompt.prompt);
    if (maxPromptBytes && Buffer.byteLength(encode(preparedWorkerPrompt.prompt), 'utf8') > maxPromptBytes) {
      throw new CandidateIncompatible(
        this.spec.id,
        'input_limit',
        `${ this.spec.name } cannot send this turn within its input limit. Shorten the latest message or start a new chat with less context.`,
      );
    }
    const mcpOnlyTools = options.state?.metadata?.mcpOnlyTools === true;
    const transport = this.spec.containerProvider && this.spec.containerBinary ? this.transportProvider() : null;
    const useContainerTransport = transport?.runtime === 'container';
    if (mcpOnlyTools && !useContainerTransport) {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    const acquiredMcp = this.spec.buildEnv || this.spec.writeMcpConfig || this.spec.createToolProtocol
      ? this.acquireMcpSession(options.state, useContainerTransport)
      : null;
    const mcpSession = acquiredMcp?.session ?? null;
    const mcpSessionPersistent = acquiredMcp?.persistent ?? false;
    const mcpSessionReused = acquiredMcp?.reused ?? false;
    const context: CliAgentRunContext = {
      existingSession,
      mcpSession,
      systemPrompt,
      model:                     this.model && this.model !== this.spec.autoModel ? this.model : undefined,
      effort:                    this.effort || undefined,
      allowNativeContainerTools: mcpOnlyTools ? false : undefined,
    };
    let mcpConfigPath: string | null = null;
    let transportContext: Awaited<ReturnType<NonNullable<typeof transport>['context']>> | null = null;
    let proc: childProcess.ChildProcessWithoutNullStreams;
    const spawnPriority = options.state?.metadata?.isSubAgent === false && messages.at(-1)?.metadata?.source === 'user'
      ? 'human' : 'automatic';
    const pidFile = newRemotePidFile(`sulla-${ this.spec.id }`);
    let cliLeasePrepared = !mcpSession?.prepareCliLease;
    try {
      if (mcpSession?.prepareCliLease) {
        await mcpSession.prepareCliLease();
        cliLeasePrepared = true;
      }
      if (useContainerTransport && transport && this.spec.containerProvider && this.spec.containerBinary) {
        transportContext = await transport.context({
          provider:          this.spec.containerProvider,
          model:             context.model,
          conversationId,
          state:             options.state,
          providerSessionId: existingSession,
          toolSessionId:     mcpSession?.id,
        });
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
        }, options.state);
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
        }, options.state);
      }
    } catch (error) {
      if (!mcpSessionPersistent || !mcpSessionReused || !cliLeasePrepared) {
        try { mcpSession?.revoke() } catch { /* already revoked */ }
      }
      if (mcpConfigPath) {
        try {
          const stat = fs.statSync(mcpConfigPath);
          if (stat.isDirectory()) fs.rmSync(mcpConfigPath, { recursive: true });
          else fs.unlinkSync(mcpConfigPath);
        } catch { /* already gone */ }
      }
      throw error;
    }
    const nativeSubagents = new NativeSubagentTurnTracker(NativeSubagentActivity.shared, new NativeSubagentToolClassifier(),
      this.spec.id === 'antigravity' ? 'antigravity' : 'cli', String(options.state?.metadata?.threadId ?? options.conversationId ?? '') || undefined);
    return await nativeSubagents.run(options.signal, new Promise<{ text: string; usage?: any }>((resolve, reject) => {
      const started = Date.now();
      let stdoutBuffer = '';
      let stderrBuffer = '';
      let text = '';
      let pendingBoundaryBreak = false;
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
      let stopSteerNotice: () => void = () => {};
      let protocol: CliTurnProtocol | undefined;
      const safeToReplay = () => !protocol?.mayHaveExecutedWork?.() && liveness.toolsInFlight === 0 && !unresolvedTool && !(this.spec.avoidReplayAfterTools && (sawToolExecution || text));

      const cleanup = (handBackSteers = true, revokePersistent = false) => {
        if (!mcpSessionPersistent || revokePersistent) {
          try { mcpSession?.revoke() } catch { /* already revoked */ }
        }
        if (mcpConfigPath) {
          try {
            const stat = fs.statSync(mcpConfigPath);
            if (stat.isDirectory()) fs.rmSync(mcpConfigPath, { recursive: true });
            else fs.unlinkSync(mcpConfigPath);
          } catch { /* already gone */ }
        }
        options.signal?.removeEventListener('abort', abort);
        if (watchdog) clearInterval(watchdog);
        stopSteerNotice();
        protocol?.closeSteering?.(handBackSteers);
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
        protocol?.closeSteering?.(true);
        try { mcpSession?.revoke() } catch { /* already revoked */ }
        terminationPromise = terminateCliChild(proc, remoteKill);
        return terminationPromise;
      };
      const rejectOnce = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup(true);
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

      protocol = mcpSession ? this.spec.createToolProtocol?.(
        context, prompt, message => proc.stdin.write(`${ JSON.stringify(message) }\n`), () => proc.stdin.end(),
      ) : undefined;

      // Steers already in this prompt are not late; only later ones are offered.
      // Protocols with live steering (e.g. Antigravity ACP) accept steers at safe
      // boundaries; one-shot stdin CLIs decline them and announce next-step delivery.
      const promptMeta = new Set(messages.map(message => message.metadata).filter(Boolean));
      stopSteerNotice = onSteer(options.state, (steer) => {
        if (promptMeta.has(steer.metadata)) return false;
        if (protocol?.steer) {
          const steerBody = steerText(steer);
          if (!steerBody.trim()) return false;
          const taken = protocol.steer(steer, steerBody);
          if (taken) {
            try {
              callbacks.onActivity?.(isSystemSteer(steer)
                ? `Delivering update to ${ this.spec.name }…`
                : `Steering ${ this.spec.name } with your message…`);
            } catch { /* UI callback */ }
            return true;
          }
          if (!isSystemSteer(steer)) {
            try { callbacks.onActivity?.(`Your message will reach ${ this.spec.name } after its current step`) } catch { /* UI callback */ }
          }
          return false;
        }
        if (isSystemSteer(steer)) return false;
        try { callbacks.onActivity?.(`Your message will reach ${ this.spec.name } after its current step`) } catch { /* UI callback */ }
        return false;
      });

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
        if (event.messageBoundary) {
          if (text) pendingBoundaryBreak = true;
          try { callbacks.onMessageBoundary?.() } catch { /* UI callback */ }
        }
        if (event.toolState?.toolUseId) {
          if (this.spec.avoidReplayAfterTools) sawToolExecution = true;
          // A failed, errored or cancelled call is over too; only 'started' holds the run open.
          if (event.toolState.status === 'started') { if (event.toolState.subagent) nativeSubagents.onStart(event.toolState.toolUseId, event.toolState.toolName, event.toolState.subagent) }
          else nativeSubagents.onEnd(event.toolState.toolUseId, event.toolState.status !== 'completed');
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
        if (event.activity) {
          try { callbacks.onActivity?.(event.activity) } catch { /* UI callback */ }
        }
        if (event.toolEvent) {
          try { callbacks.onToolEvent?.(event.toolEvent) } catch { /* UI callback */ }
        }
        const delta = event.text || (!text ? event.finalText : undefined);
        if (delta) {
          if (pendingBoundaryBreak && text && !text.endsWith('\n\n')) {
            text += '\n\n';
          }
          pendingBoundaryBreak = false;
          text += delta;
          try { callbacks.onToken?.(delta) } catch { /* UI callback */ }
        }
        if (protocol?.steer && !event.terminal && !event.error && (
          (event.toolState?.status && event.toolState.status !== 'started' && liveness.toolsInFlight === 0)
          || (event.reofferSteers && liveness.toolsInFlight === 0)
        )) {
          reofferPendingSteers(options.state);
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
          stopSteerNotice();
          protocol?.closeSteering?.(true);
          try { mcpSession?.revoke() } catch { /* already revoked */ }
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
        const cleanTerminal = !options.signal?.aborted && !errorMessage && code === 0 && sawTerminalResult && Boolean(text.trim());
        cleanup(!cleanTerminal);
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
        const isContainerExecError = /OCI runtime exec failed|chdir to cwd/i.test(combinedError);
        if (code === 127 && !isContainerExecError) {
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
    }));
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
