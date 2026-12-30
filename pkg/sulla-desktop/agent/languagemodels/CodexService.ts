// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'child_process';
import * as crypto from 'crypto';

import { BaseLanguageModel, type ChatMessage, type NormalizedResponse, type StreamCallbacks, FinishReason, usageTokenTotal } from './BaseLanguageModel';
import { ModelCliStartAdmission } from './ModelCliStartAdmission';
import { VM_EXEC_ROUTE } from '../prompts/vmExecutionRoute';
import {
  getProviderExecutionTransport,
  requireBrokeredContainerAuth,
  requireContainerToolConfig,
  type ProviderExecutionTransport,
  type ProviderFileRef,
  type ProviderTransportContext,
} from './ProviderExecutionTransport';
import { buildRemotePidRecordCommand, newRemotePidFile } from './claudeLaunchCommand';
import { truncateToolPayload } from './cliTranscriptToolPayload';
import { CliFaultError, isPermanentCliFailure, recoveryMessages, runWithCliFaultRecovery, terminateCliChild } from './cliFaultRecovery';
import { legacyProviderFailure } from './failures';
import { InfrastructureFailure } from './providerRecovery';
import { systemPromptFromMessages } from './cliSystemPromptFile';
import { AgentAwarenessPolicy } from '../services/AgentAwarenessPolicy';
import { stageImagePaths, type ImageStager } from './providerImageStaging';
import { providerSessionStore } from './providerSessionStore';
import { bindCodexMcpSession, buildCodexMcpOverrides, CODEX_MCP_SESSION_TTL_MS, CODEX_MCP_TOKEN_ENV } from './codexMcpConfig';
import { currentAgentContainerRuntime } from '../services/AgentContainerRuntimeRegistry';
import { agentContainerOwnershipGuard } from '../services/AgentContainerOwnership';
import { providerBridgeActivity } from '../../vault-broker/ProviderBridgeActivity';
import { LONG_TOOL_CEILING_MS, RunLivenessClock, type RunToolInFlight } from '../services/RunLivenessClock';
import { CliStallEvidenceRecorder, durableCliStallEvidenceWriter, type CliStallEvidenceWriter } from '../services/CliStallEvidenceRecorder';
import { CliStallRecoveryPolicy } from './CliStallRecoveryPolicy';
import { SuspendAwareClockFactory } from '../services/SuspendAwareClock';
import { ConversationLoggerModelCliLifecycleTraceWriter, ModelCliErrorDiagnostics, type ModelCliDiagnosticRun } from './ModelCliErrorDiagnostics';
import { CODEX_SAFE_DEFAULT_MODEL, CodexModelResolver } from './CodexModelResolver';
import { codexSandboxArgs, CODEX_MCP_ONLY_CONFIG_OVERRIDES, CODEX_MEMORY_CONFIG_OVERRIDES, CODEX_NATIVE_SPAWN_FEATURE_PINS } from './codexSandboxPolicy';
import { CodexToolEventEmitter } from './codexToolEvents';
import { ProviderToolActivityReporter } from './ProviderToolActivityReporter';
import { CodexTurnOutcome } from './codexTurnOutcome';
import { prepareWorkerTurnPrompt } from '../tools/agents/workerMessaging';
import { normalizeCodexLimitSnapshot, recordAgentThreadTokenUsage, recordCliLimitSnapshot, recordCliUsage } from '../usage/providerUsage';
import type { UsageLimitSnapshot } from '../usage/providerUsage';
import { resolveCodexExecutionAuth, type CodexExecutionAuth } from './codexExecutionAuth';
import { graphBrowserControllerContext } from '../utils/graphBrowserController';
import { RecallDedupe } from '../utils/recallDedupe';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { markSteerDelivered, markSteerPending, markSteersInPrompt, onSteer } from '../utils/steerChannel';
import { UsageRecorder } from './UsageRecorder';
import { CodexUsageAccounting, type CodexUsage } from './CodexUsageAccounting';
import { CliTranscriptRecorder, type CliTranscriptLogger } from './CliTranscriptRecorder';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import { getMCPServerHost, type RegisteredSession } from '@pkg/main/MCPServerHost';
import Logging from '@pkg/utils/logging';
import { getSullaLogger } from '../services/SullaLogger';
import { TurnHopTiming } from '../utils/turnHopTiming';
import paths from '@pkg/utils/paths';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { PROVIDER_CLI_PINS } from '@pkg/shared/providerCliSelection';

const log = Logging.background;
const perf = Logging.perf;

/** Bridges Codex's deltas and completed agent_message items into provider message boundaries within one reply. */
export class CodexAssistantMessageStream {
  private collectedText = '';
  private awaitingCompletedMessage = false;
  private hasCompletedMessage = false;
  private messageStarted = false;

  constructor(private readonly callbacks: Partial<StreamCallbacks>) {}

  get text(): string { return this.collectedText; }

  appendDelta(delta: string): void {
    if (!delta) return;
    this.startMessage();
    this.awaitingCompletedMessage = true;
    this.collectedText += delta;
    try { this.callbacks.onToken?.(delta) } catch { /* observer callback */ }
  }

  completeAgentMessage(text: string, markFirstText: () => void): void {
    if (!text && !this.awaitingCompletedMessage) return;
    if (text) markFirstText();
    if (this.awaitingCompletedMessage) {
      this.awaitingCompletedMessage = false;
      this.finishBoundary();
      return;
    }

    this.startMessage();
    this.collectedText += text;
    try { this.callbacks.onToken?.(text) } catch { /* observer callback */ }
    this.finishBoundary();
  }

  finishPendingMessage(): void {
    if (!this.awaitingCompletedMessage) return;
    this.awaitingCompletedMessage = false;
    this.finishBoundary();
  }

  private finishBoundary(): void {
    if (this.messageStarted) this.hasCompletedMessage = true;
    this.messageStarted = false;
    try { this.callbacks.onMessageBoundary?.() } catch { /* observer callback */ }
  }

  private startMessage(): void {
    if (this.messageStarted) return;
    if (this.hasCompletedMessage && this.collectedText.trim()) this.collectedText += '\n\n';
    this.messageStarted = true;
  }
}

/** stderr prefix carrying the in-VM PID of the codex process (see buildSpawnArgs). */
const CODEX_PID_MARKER = 'SULLA_CODEX_PID=';

/** After SIGINT for a steer, how long codex gets to save its thread and exit before SIGTERM. */
const STEER_INTERRUPT_GRACE_MS = 10_000;
/** Quiet-only Codex runs are hard-stalled only after 15 minutes without real progress. */
export const CODEX_STALL_TIMEOUT_MS = 15 * 60 * 1_000;
/** Rollout logs can grow without bound; quota capture reads only this tail. */
const CODEX_ROLLOUT_TAIL_BYTES = 256 * 1024;
const CODEX_ROLLOUT_READ_TIMEOUT_MS = 2_500;
const CODEX_ROLLOUT_NOT_FOUND_MARKER = '__SULLA_CODEX_ROLLOUT_NOT_FOUND__';

/** Opening line of the resume prompt that delivers a steer to an interrupted codex turn. */
const STEER_RESUME_NOTE = '[Steering message] The user sent the message below while you were working. Your turn was paused to deliver it. Take it into account and carry on with the task. Do not start over or repeat work that is already done.';

/**
 * CodexService — runs `codex exec` inside the Sulla VM and streams the
 * --json JSONL output back into Sulla's agent loop.
 *
 * The codex sibling of ClaudeCodeService: codex already owns its own agent
 * loop, tool execution, and context management inside the CLI process, so
 * from Sulla's perspective it behaves as a "one-shot completion" peer. Tool
 * work happens internally (shell, file edits, and the `sulla` CLI which is
 * on PATH in the VM). State-mutating Sulla tools are supplied through the
 * same short-lived, graph-bound MCP bridge used by Claude Code.
 *
 * Auth: by default the ChatGPT sign-in lives in Sulla's vault. Each spawn
 * gets only a provider-bridge capability (SULLA_PROVIDER_BRIDGE_TOKEN) and a
 * model_providers.sulla override pointing at the bridge, which injects and
 * refreshes the real token upstream. Legacy non-vault mode copies Sulla's
 * own auth.json into the guest $CODEX_HOME. The Mac home folder is not
 * shared into the VM, and the user's own ~/.codex is never used. With
 * ChatGPT sign-in, usage draws from the user's ChatGPT Plus/Pro plan, not
 * API billing.
 *
 * Token strategy — hybrid (first-turn seed + `exec resume` thereafter):
 *   - First turn for a conversation: serialize the full curated
 *     state.messages[] as a transcript so codex catches up to wherever
 *     Sulla is.
 *   - Subsequent turns: `codex exec resume <threadId>` with ONLY the latest
 *     user message; codex's own session state keeps prior context warm.
 *   - Resume failures (expired/missing thread): drop the cached id and
 *     retry once with a fresh session (full history).
 *
 * Process lifetime: one `codex exec` process per turn. It is spawned when
 * the turn starts and exits when the turn ends (`codex exec` reads exactly
 * one prompt, runs to `task_complete`, and exits). Nothing is booted ahead
 * of a turn and no idle process is kept between turns, to keep VM memory low.
 */
export class CodexService extends BaseLanguageModel {
  private readonly toolEventEmitter = new CodexToolEventEmitter();
  private readonly spawnAdmission: ModelCliStartAdmission;
  private readonly transportProvider: () => ProviderExecutionTransport;
  private readonly agentAwarenessPolicy: AgentAwarenessPolicy;
  private readonly usageAccounting = new CodexUsageAccounting(providerSessionStore);
  private readonly usageRecorder = new UsageRecorder(line => perf.log(line), recordAgentThreadTokenUsage);
  override managesOwnLoop(): boolean {
    return true;
  }

  override supportsContainerTransport(): boolean {
    return true;
  }

  override requiredContainerBinary(): string | null {
    return null;
  }

  // conversationId → codex thread_id — in-memory cache backed by Redis.
  private sessions = new Map<string, string>();
  private readonly recallDedupe = new RecallDedupe();

  /**
   * Tracks the hash of the stable <sulla_context> payload last sent per
   * conversation so we only re-send it when it actually changes — same
   * dedup as ClaudeCodeService (each send becomes permanent history).
   */
  private lastStableContextHash = new Map<string, string>();

  private readonly SESSION_KEY_PREFIX = 'codex_session:';
  /**
   * Codex records the model in its thread and refuses to resume it with a different
   * one ("This session was recorded with model X but is resuming with Y"). Fallback
   * routing can run several Codex models on one conversation, so each model keeps its
   * own thread: the key is conversation + model.
   */
  private sessionKey(convId: string): string {
    return `${ convId }@${ this.launchModel() }`;
  }

  /**
   * The durable store is authoritative: the container launcher drops a stored id when a
   * container starts with an empty ~/.codex, and this long-lived service must not keep
   * resuming that id from memory. The in-memory copy is only a fallback when the store
   * is unavailable.
   */
  private isStatelessConversation(convId: string): boolean {
    return convId === '__default__';
  }

  private async getSession(convId: string): Promise<string | undefined> {
    if (this.isStatelessConversation(convId)) return undefined;
    const key = this.sessionKey(convId);
    try {
      const stored = await providerSessionStore.get(`${ this.SESSION_KEY_PREFIX }${ key }`);
      if (stored) this.sessions.set(key, stored);
      else this.sessions.delete(key);
      return stored || undefined;
    } catch { /* Durable store unavailable — fall back to this process's copy */ }
    return this.sessions.get(key);
  }

  private async setSession(convId: string, sessionId: string): Promise<void> {
    if (this.isStatelessConversation(convId)) return;
    const key = this.sessionKey(convId);
    this.sessions.set(key, sessionId);
    try {
      await providerSessionStore.set(`${ this.SESSION_KEY_PREFIX }${ key }`, sessionId);
    } catch { /* Durable store unavailable — session persists in memory only this run */ }
  }

  private async deleteSession(convId: string): Promise<void> {
    if (this.isStatelessConversation(convId)) return;
    const key = this.sessionKey(convId);
    this.sessions.delete(key);
    this.recallDedupe.reset(convId);
    try {
      await providerSessionStore.delete(`${ this.SESSION_KEY_PREFIX }${ key }`);
    } catch { /* Durable store unavailable — non-fatal */ }
  }

  /**
   * Build the `sulla-runtime exec` argv that launches `codex exec` in the VM.
   * The prompt is never baked into this argv — `codex exec`'s positional
   * PROMPT arg is always omitted (trailing `-`) so the CLI reads its prompt
   * from stdin once runCodex writes it (see `codex exec --help`: "If not
   * provided as an argument (or if `-` is used), instructions are read from
   * stdin"). A large transcript on the command line would overflow
   * sulla-runtime's SSH multiplexing channel.
   */
  private buildSpawnArgs(p: {
    existingSession?:  string;
    mcpSession?:       RegisteredSession | null;
    readOnly?:         boolean;
    /**
     * Per-run instructions file (cliSystemPromptFile) holding the caller-built
     * Sulla prompt, passed as -c model_instructions_file on every spawn. It
     * replaces Codex's base instructions. No AGENTS.md is written or read.
     */
    instructionsPath?: string | null;
    /** VM-side pidfile the launched codex records its PID in. */
    pidFile:           string;
    /** ContainerBrokerLease / PendingMemoryBridge capability, exported before `exec codex …`. Omitted for guest-auth-file. */
    environment?:          Readonly<Record<string, string>>;
    codexConfigOverrides?: readonly string[];
    mcpOnlyTools?:         boolean;
  }): string[] {
    const shq = (s: string) => `'${ s.replace(/'/g, "'\\''") }'`;

    const codexArgs = ['codex', 'exec'];
    // Sulla workers need their graph-bound SULLA_TOOL_SESSION to survive
    // Codex's shell environment filtering. Keep this process-local so the
    // user's shared ~/.codex/config.toml remains unchanged; Codex still
    // applies its KEY/SECRET/TOKEN exclusions when inheriting the shell.
    codexArgs.push('-c', shq('shell_environment_policy.inherit=all'));
    if (p.existingSession) {
      codexArgs.push('resume', shq(p.existingSession));
    }
    codexArgs.push('--json');
    codexArgs.push(...codexSandboxArgs(!!p.readOnly));
    codexArgs.push('--skip-git-repo-check');
    // Structurally disallow codex's native sub-agent spawning — delegation
    // goes through `sulla agents/spawn_agent` so completions durably wake the
    // parent graph (zj21). See CODEX_NATIVE_SPAWN_FEATURE_PINS.
    for (const pin of CODEX_NATIVE_SPAWN_FEATURE_PINS) {
      codexArgs.push('-c', shq(pin));
    }
    // ContainerBrokerLease / PendingMemoryBridge route this spawn through an
    // opaque bridge instead of a raw auth.json — see codexExecutionAuth.ts.
    for (const override of p.codexConfigOverrides ?? []) {
      codexArgs.push('-c', shq(override));
    }
    if (p.mcpSession) {
      for (const override of buildCodexMcpOverrides(p.mcpSession)) {
        codexArgs.push('-c', shq(override));
      }
    }
    if (p.instructionsPath) {
      codexArgs.push('-c', shq(`model_instructions_file=${ JSON.stringify(p.instructionsPath) }`));
    }
    codexArgs.push('--model', shq(this.launchModel()));
    if (this.effort) codexArgs.push('-c', shq(`model_reasoning_effort=${ JSON.stringify(this.effort) }`));
    for (const override of CODEX_MEMORY_CONFIG_OVERRIDES) {
      codexArgs.push('-c', shq(override));
    }
    if (p.mcpOnlyTools) {
      for (const override of CODEX_MCP_ONLY_CONFIG_OVERRIDES) {
        codexArgs.push('-c', shq(override));
      }
    }
    codexArgs.push('-'); // read the prompt from stdin

    // `exec` replaces the inner sh with codex so there's no shell layer
    // between the SSH session and the CLI — best chance of signal
    // propagation when we kill sulla-runtime on the host side.
    const mcpTokenExport = p.mcpSession
      ? ` ${ CODEX_MCP_TOKEN_ENV }=${ shq(p.mcpSession.id) } SULLA_TOOL_SESSION=${ shq(p.mcpSession.id) }`
      : '';
    const bridgeEnvExport = p.environment
      ? Object.entries(p.environment).map(([key, value]) => ` ${ key }=${ shq(value) }`).join('')
      : '';
    // The pidfile lets an abort kill exactly this run; the PID line (stderr,
    // before exec — same PID after) lets a steer interrupt it. Neither
    // touches any other codex in the VM.
    const pluginPolicySetup = `export CODEX_HOME="$HOME/.codex"${ bridgeEnvExport }${ mcpTokenExport }; ` +
      `codex features disable plugins >/dev/null && codex features disable remote_plugin >/dev/null; `;
    const innerCmd = `${ buildRemotePidRecordCommand(p.pidFile) }; ${ pluginPolicySetup }echo ${ CODEX_PID_MARKER }$$ >&2; exec ${ codexArgs.join(' ') }`;
    return ['exec', '--', 'sh', '-c', innerCmd];
  }

  /** Canonical argv used by container transports; JSONL parsing stays here. */
  private buildProviderCommand(p: {
    existingSession?:  string;
    readOnly?:         boolean;
    instructionsPath?: string | null;
    environment?:      Readonly<Record<string, string>>;
    configOverrides?:  readonly string[];
    mcpOnlyTools?:     boolean;
  }): { executable: string; args: string[]; env?: NodeJS.ProcessEnv } {
    const args = ['exec', '-c', 'shell_environment_policy.inherit=all'];
    if (p.existingSession) args.push('resume', p.existingSession);
    args.push('--json', ...codexSandboxArgs(!!p.readOnly), '--skip-git-repo-check');
    for (const pin of CODEX_NATIVE_SPAWN_FEATURE_PINS) args.push('-c', pin);
    for (const override of p.configOverrides ?? []) args.push('-c', override);
    if (p.instructionsPath) args.push('-c', `model_instructions_file=${ JSON.stringify(p.instructionsPath) }`);
    args.push('--model', this.launchModel());
    if (this.effort) args.push('-c', `model_reasoning_effort=${ JSON.stringify(this.effort) }`);
    for (const override of CODEX_MEMORY_CONFIG_OVERRIDES) args.push('-c', override);
    if (p.mcpOnlyTools) {
      for (const override of CODEX_MCP_ONLY_CONFIG_OVERRIDES) args.push('-c', override);
    }
    args.push('-');

    return { executable: 'codex', args, env: p.environment ? { ...p.environment } : undefined };
  }

  /**
   * Best-effort quota fallback for Codex's rollout-only rate-limit data. The
   * helper runs through the active provider transport, in the same guest or
   * container as Codex, and emits only the bounded file tail (never logs it).
   */
  private async captureRolloutLimitSnapshot(
    transport: ProviderExecutionTransport,
    context: ProviderTransportContext,
    runtimePath: string,
    threadId: string,
    state?: BaseThreadState,
  ): Promise<void> {
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(threadId)) return;
    const quotedThreadId = `'${ threadId }'`;
    const command = [
      'export CODEX_HOME="${CODEX_HOME:-$HOME/.codex}"',
      `thread_id=${ quotedThreadId }`,
      'sessions="$CODEX_HOME/sessions"',
      `[ -d "$sessions" ] || { printf '${ CODEX_ROLLOUT_NOT_FOUND_MARKER }\\n'; exit 0; }`,
      'rollout=$(find "$sessions" -type f -name "rollout-*-$thread_id.jsonl" -print0 2>/dev/null | xargs -0 -r ls -1t 2>/dev/null | head -n 1)',
      `[ -n "$rollout" ] || { printf '${ CODEX_ROLLOUT_NOT_FOUND_MARKER }\\n'; exit 0; }`,
      `tail -c ${ CODEX_ROLLOUT_TAIL_BYTES } "$rollout" 2>/dev/null || true`,
    ].join('; ');
    const launch = {
      context,
      providerCommand: {
        executable: '/bin/sh',
        args:       ['-c', command],
        ...(context.workspaceRoot ? { cwd: context.workspaceRoot } : {}),
      },
      ...(context.runtime === 'guest'
        ? { guestCommand: { executable: runtimePath, args: ['exec', '--', 'sh', '-c', command], env: { ...process.env, TERM: 'dumb' } } }
        : {}),
      stdio: ['pipe', 'pipe', 'pipe'] as childProcess.StdioOptions,
    };
    let reader: childProcess.ChildProcessWithoutNullStreams | undefined;
    try {
      reader = await this.spawnAdmission.start(
        AbortSignal.timeout(CODEX_ROLLOUT_READ_TIMEOUT_MS),
        'automatic',
        () => transport.spawn(launch),
        undefined,
        state,
      );
      const tail = await new Promise<string>((resolve) => {
        let settled = false;
        let byteCount = 0;
        const chunks: Buffer[] = [];
        let timeout: NodeJS.Timeout | undefined;
        const finish = (value: string) => {
          if (settled) return;
          settled = true;
          if (timeout) clearTimeout(timeout);
          resolve(value);
        };
        reader!.stdout.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (byteCount + buffer.length > CODEX_ROLLOUT_TAIL_BYTES) {
            finish('');
            try { reader!.kill('SIGTERM') } catch { /* best-effort helper cleanup */ }
            return;
          }
          chunks.push(buffer);
          byteCount += buffer.length;
        });
        reader!.stderr.resume();
        reader!.stdin.on('error', () => { /* read helper does not consume input */ });
        reader!.once('error', () => finish(''));
        reader!.once('close', () => finish(Buffer.concat(chunks, byteCount).toString('utf8')));
        timeout = setTimeout(() => {
          finish('');
        }, CODEX_ROLLOUT_READ_TIMEOUT_MS);
        reader!.stdin.end();
      });
      if (tail.trim() === CODEX_ROLLOUT_NOT_FOUND_MARKER) {
        log.info('[CodexService] No Codex rollout file found for the active thread.');
        return;
      }
      const snapshot = this.latestRolloutLimitSnapshot(tail);
      if (snapshot) await recordCliLimitSnapshot('codex', snapshot).catch(() => {});
    } catch {
      // Quota capture is never allowed to affect the Codex turn.
    } finally {
      if (reader && reader.exitCode === null && reader.signalCode === null) {
        try { await transport.terminate({ context, process: reader, signal: 'TERM' }) } catch { /* best-effort helper cleanup */ }
        try { reader.kill('SIGTERM') } catch { /* already closed */ }
      }
    }
  }

  private latestRolloutLimitSnapshot(tail: string): UsageLimitSnapshot | null {
    const lines = tail.split(/\r?\n/);
    for (let index = lines.length - 1; index >= 0; index--) {
      let event: unknown;
      try { event = JSON.parse(lines[index]) } catch { continue }
      if (!this.isRolloutTokenCountEvent(event)) continue;
      const snapshot = normalizeCodexLimitSnapshot(event);
      if (snapshot) return snapshot;
    }
    return null;
  }

  private isRolloutTokenCountEvent(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const event = value as Record<string, any>;
    const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload) ? event.payload : undefined;
    const msg = event.msg && typeof event.msg === 'object' && !Array.isArray(event.msg) ? event.msg : undefined;
    return event.type === 'token_count' || payload?.type === 'token_count' || msg?.type === 'token_count';
  }

  private cleanupGuestCodexPluginTemp(): void {
    const cleanup = [
      'if pgrep -x codex >/dev/null 2>&1; then exit 0; fi',
      'd="$HOME/.codex/.tmp"',
      '[ ! -d "$d" ] || find "$d" -mindepth 1 -maxdepth 1 \\(',
      "  -name 'plugins-clone-*' -o -name plugins -o -name 'git-*'",
      '\\) -exec rm -rf -- {} +',
    ].join('\n');
    const janitor = childProcess.spawn(paths.sullaRuntime, ['exec', '--', 'sh', '-c', cleanup], {
      env:      { ...process.env, TERM: 'dumb' },
      stdio:    'ignore',
      detached: true,
    });
    janitor.on('error', () => log.warn('[CodexService] Codex temp cleanup failed.'));
    janitor.unref();
  }

  override getContextWindow(): number {
    return 272_000;
  }

  override getModel(): string {
    return this.model || 'codex';
  }

  /** Reasoning effort from Preferences → AI models; '' leaves the CLI's own default. */
  private effort = '';
  override getEffort(): string { return this.effort }
  setEffort(effort: string | undefined): void { this.effort = /^[a-z]{2,10}$/.test(effort || '') ? effort! : '' }

  /**
   * The `--model` value this CLI is launched with. Always concrete: with no
   * model selected the CLI would fall back to its own built-in default, which
   * the connected account may not be allowed to use.
   */
  private launchModel(): string {
    return this.modelResolver.resolve(this.model);
  }

  override getProviderName(): string {
    return 'OpenAI Codex';
  }

  protected healthCheck(): Promise<boolean> {
    // Credentials presence is deferred until spawn time (see runCodex).
    return Promise.resolve(true);
  }

  constructor(
    agentAwarenessPolicy = new AgentAwarenessPolicy(),
    private readonly stallEvidenceWriter: CliStallEvidenceWriter = durableCliStallEvidenceWriter,
    private readonly livenessClocks: SuspendAwareClockFactory = new SuspendAwareClockFactory(),
    private readonly modelResolver: CodexModelResolver = new CodexModelResolver(CODEX_SAFE_DEFAULT_MODEL, line => log.info(line)),
    private readonly diagnostics = new ModelCliErrorDiagnostics(line => log.warn(line), undefined, undefined, new ConversationLoggerModelCliLifecycleTraceWriter()),
    private readonly transcriptLogger: CliTranscriptLogger = getSullaLogger(),
    startDependencies: {
      spawnAdmission?: ModelCliStartAdmission;
      transportProvider?: () => ProviderExecutionTransport;
    } = {},
  ) {
    super({ id: 'codex', model: 'codex', baseUrl: 'local-vm' });
    this.agentAwarenessPolicy = agentAwarenessPolicy;
    this.spawnAdmission = startDependencies.spawnAdmission ?? new ModelCliStartAdmission();
    this.transportProvider = startDependencies.transportProvider ?? getProviderExecutionTransport;
  }

  /** Non-streaming chat — buffers the whole response and returns it. */
  protected async sendRawRequest(messages: ChatMessage[], options: any): Promise<any> {
    const diagnostics = this.diagnostics.start('codex', options.state);
    let attemptPodId: string | undefined;
    let toolStarted = false;
    const bufferedCallbacks: Partial<StreamCallbacks> = {
      onToolStarted: () => { toolStarted = true },
      onToolEvent:   () => { toolStarted = true },
    };
    return diagnostics.execute(run => {
      const runOptions = { ...options, diagnosticRunId: run.runId, diagnosticRun: run };
      return runWithCliFaultRecovery('Codex', attempt => {
        run.beginAttempt(attempt);
        attemptPodId = undefined;
        return this.runCodex(attempt === 1 ? messages : recoveryMessages(messages), bufferedCallbacks, {
          ...runOptions,
          onVaultPodId: (podId?: string) => { attemptPodId = podId },
        });
      }, {
        signal:   options.signal,
        canRetry: () => !toolStarted,
        podId:    () => attemptPodId,
        onRetry:  (error, attempt) => run.retry(error, attempt),
      });
    });
  }

  protected normalizeResponse(raw: any): NormalizedResponse {
    const text: string = raw?.text ?? '';
    return {
      content:  text,
      metadata: {
        tokens_used:       usageTokenTotal(raw?.usage),
        time_spent:        0,
        prompt_tokens:     Number(raw?.usage?.input_tokens ?? 0),
        completion_tokens: Number(raw?.usage?.output_tokens ?? 0),
        model:             this.getModel(),
        finish_reason:     FinishReason.Stop,
      },
    };
  }

  /** Streaming path — forwards agent message chunks to onToken. */
  override async chatStream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options: {
      signal?:         AbortSignal;
      conversationId?: string;
      profileId?:      string;
      usageEventId?:   string;
      state?:          BaseThreadState | any;
    } = {},
  ): Promise<NormalizedResponse | null> {
    const startTime = performance.now();
    const diagnostics = this.diagnostics.start('codex', options.state);
    const runOptions = { ...options, diagnosticRunId: diagnostics.runId, diagnosticRun: diagnostics };

    let toolStarted = false;
    let attemptPodId: string | undefined;
    const guardedCallbacks: StreamCallbacks = {
      ...callbacks,
      onToken: (token: string) => {
        callbacks.onToken?.(token);
      },
      onToolEvent: (event) => {
        toolStarted = true;
        callbacks.onToolEvent?.(event);
      },
      onToolStarted: (event) => { toolStarted = true; callbacks.onToolStarted?.(event) },
    };
    let streamedText = '';
    guardedCallbacks.onToken = (token: string) => {
      streamedText += token;
      callbacks.onToken?.(token);
    };
    const result = await diagnostics.execute(run => runWithCliFaultRecovery('Codex', attempt => {
      run.beginAttempt(attempt);
      attemptPodId = undefined;
      return this.runCodex(attempt === 1 ? messages : recoveryMessages(messages), guardedCallbacks, {
        ...runOptions,
        onVaultPodId: (podId?: string) => { attemptPodId = podId },
      });
    }, {
      signal:   options.signal,
      canRetry: () => !toolStarted,
      podId:    () => attemptPodId,
      onRetry:  (error, attempt) => run.retry(error, attempt),
    }));
    if (streamedText && !result.text) result.text = streamedText;
    const response: NormalizedResponse = {
      content:  result.text,
      metadata: {
        tokens_used:       usageTokenTotal(result.usage),
        time_spent:        Math.round(performance.now() - startTime),
        prompt_tokens:     Number(result.usage?.input_tokens ?? 0),
        completion_tokens: Number(result.usage?.output_tokens ?? 0),
        model:             this.getModel(),
        finish_reason:     FinishReason.Stop,
      },
    };
    await this.recordMeterableTokens(response, options.profileId, options.usageEventId, this.usageEventId(messages, options, this.getModel()));

      return response;
  }

  // ─────────────────────────────────────────────────────────────

  /**
   * Transport a base64 image block into the provider's guest-owned staging
   * area. Returns the provider-visible path.
   */
  private async saveImageAttachment(b: any, context?: ProviderTransportContext, refs?: ProviderFileRef[]): Promise<string | null> {
    try {
      const data: string | undefined = b?.source?.data;
      const mediaType: string = b?.source?.media_type || 'image/png';
      if (!data) return null;

      const ext = mediaType.split('/')[1]?.split('+')[0] || 'png';
      const filename = `attachment-${ Date.now() }-${ crypto.randomBytes(4).toString('hex') }.${ ext }`;
      if (context) {
        const ref = await this.transportProvider().files.write({
          context, purpose: 'attachment', suggestedName: filename, data: Buffer.from(data, 'base64'), mode: 0o600,
        });
        refs?.push(ref);
        return ref.path;
      }
      throw new Error('Attachment transport context is required');
    } catch {
      log.error('[CodexService] Failed to save image attachment.');
      return null;
    }
  }

  /**
   * Extract the latest turn for a resumed session. A dedicated synthetic
   * assistant context message may immediately precede the user message; it
   * must be replayed because Codex's stored session does not contain this
   * turn's newly generated subconscious context.
   */
  private extractLatestUserMessage(
    messages: ChatMessage[],
    stage?: ImageStager,
    dedupeSynthetic?: (text: string) => string,
  ): string {
    const blockToText = (b: any): string => {
      if (typeof b === 'string') return b;
      if (!b || typeof b !== 'object') return '';
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'image' && b?.source?.type === 'base64') {
        const savedPath = stage ? stage(b) : null;
        return savedPath ? `[Image attached — read it at: ${ savedPath }]` : '';
      }
      if (b.type === 'tool_result') {
        if (typeof b.content === 'string') return b.content;
        if (Array.isArray(b.content)) return b.content.map(blockToText).filter(Boolean).join('\n');
      }
      return '';
    };

    const msgToText = (m: ChatMessage): string => {
      const c: any = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map(blockToText).filter(Boolean).join('\n');
      return '';
    };

    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const text = msgToText(messages[i]).trim();
        if (text) {
          // Consecutive user messages (a "Send now" steer stacked on the
          // message it followed) are all new to the session — send them all.
          const userTexts = [text];
          let contextIdx = i - 1;
          while (contextIdx >= 0 && messages[contextIdx].role === 'user') {
            const earlier = msgToText(messages[contextIdx]).trim();
            if (earlier) userTexts.unshift(earlier);
            contextIdx--;
          }
          const turn: string[] = [];
          while (contextIdx >= 0 && messages[contextIdx].role === 'assistant' && (messages[contextIdx] as any).metadata?._synthetic) {
            const assistantText = msgToText(messages[contextIdx]).trim();
            const deduped = dedupeSynthetic ? dedupeSynthetic(assistantText) : assistantText;
            if (deduped) turn.unshift(`Assistant:\n${ deduped }`);
            contextIdx--;
          }
          for (const userText of userTexts) turn.push(`User:\n${ userText }`);
          return turn.join('\n\n');
        }
      }
    }
    // Fallback — pick any extractable text so a tool_result-dominated turn
    // still has something to send.
    for (let i = messages.length - 1; i >= 0; i--) {
      const text = msgToText(messages[i]).trim();
      if (text) return text;
    }
    return '';
  }

  /**
   * Serialize Sulla's curated conversation into a full transcript — used
   * only when seeding a fresh codex session. System-role messages are
   * INTENTIONALLY excluded — the system prompt reaches codex through the
   * per-spawn guest instruction file, so including it here would deliver it
   * twice.
   */
  private serializeFullTranscript(messages: ChatMessage[], stage?: ImageStager): string {
    const blockToText = (b: any): string => {
      if (typeof b === 'string') return b;
      if (!b || typeof b !== 'object') return '';
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'image' && b?.source?.type === 'base64') {
        const savedPath = stage ? stage(b) : null;
        return savedPath ? `[Image attached — read it at: ${ savedPath }]` : '';
      }
      if (b.type === 'tool_use') {
        const name = b.name ?? 'tool';
        const input = b.input ? JSON.stringify(b.input) : '';
        return `[tool_use ${ name }${ input ? ` ${ truncateToolPayload(input, b.input) }` : '' }]`;
      }
      if (b.type === 'tool_result') {
        if (typeof b.content === 'string') return `[tool_result] ${ truncateToolPayload(b.content, b) }`;
        if (Array.isArray(b.content)) {
          const content = b.content.map(blockToText).filter(Boolean).join('\n');
          return `[tool_result] ${ truncateToolPayload(content, b) }`;
        }
      }
      return '';
    };

    const msgToText = (m: ChatMessage): string => {
      const c: any = m.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) return c.map(blockToText).filter(Boolean).join('\n');
      return '';
    };

    const labelFor = (role: string) => {
      switch (role) {
      case 'assistant': return 'Assistant';
      case 'user': return 'User';
      default: return role;
      }
    };

    const lines: string[] = [];
    for (const m of messages) {
      if (m.role === 'system') continue; // delivered via the guest instruction file
      const text = msgToText(m).trim();
      if (!text) continue;
      lines.push(`${ labelFor(m.role) }: ${ text }`);
    }
    return lines.join('\n\n');
  }

  /**
   * Build a <sulla_context> prefix for the outgoing user message, same
   * strategy as ClaudeCodeService: the stable tier (platform rules and
   * environment) is sent on the first turn and again only when its content
   * changes. Agent role instructions are already in the system-role message
   * and must not be duplicated here. Memory and recall do not travel here;
   * they arrive as the synthetic assistant context message that precedes the
   * user message.
   *
   * Returns the stable-tier hash alongside the prefix; the caller commits it
   * to lastStableContextHash only after a successful run, so changed context
   * isn't marked "delivered" when the spawn fails.
   */
  private async buildUserMessageContextPrefix(
    state: BaseThreadState | undefined,
    opts: { convId: string; isNewSession: boolean },
  ): Promise<{ prefix: string; stableHash: string }> {
    if (state?.metadata?.mcpOnlyTools === true) return { prefix: '', stableHash: '' };
    const stableParts: string[] = [];
    const agentNetworkDirective = this.agentAwarenessPolicy.agentNetworkDirective(state?.metadata);

    stableParts.push(`<platform_context>
You are operating inside Sulla Desktop — an autonomous agentic platform built by Jonathon Byrdziak. You are not a chatbot or a brain being asked questions. You are an agent with real tools and real execution capability.

Rules that apply on every turn:
- Execute tasks — don't describe what you would do, do it with tools
- Environment/tooling priority:
  1. The Sulla CLI (\`sulla <category>/<tool>\`) is the first-choice surface for
     platform operations.
  2. Before inventing a custom script, integration, workflow format, browser
     workaround, GitHub flow, scheduler, or file-based substitute, check the
     Sulla CLI catalog first.
  3. Use \`sulla meta/browse_tools '{"query":"..."}'\` whenever you do not know
     the exact existing command.
  4. Sulla's knowledge about this environment (tools, workflows, functions,
     sub-agents, host/VM behavior, its own source repository) arrives through
     memory recall: the \`<brain_memory>\` block from the eight-domain memory
     store. Read it before guessing; search more with
     \`sulla memory/search_domain_memory\`.
- Scheduling → Sulla Workflows (\`sulla workflow/import_workflow\`), never CronCreate or cron
- Git/GitHub → \`sulla github/git_push\` / \`sulla github/git_pull\`, never SSH or raw curl
- Browser → \`sulla browser/tab\` with action \`upsert\` or \`remove\` only
- Recurring tasks become workflows, not one-off commands
- Files: /mnt/sulla-files is your Human's own versioned file system, not your workspace. Save only finished work there, in the right existing folder, updated in place.
- Shell work via exec runs in your own container; keep scratch, caches, and checkouts in its working directory or /tmp.
- The Sulla VM is available through \`${ VM_EXEC_ROUTE }\`; the Mac is available through sulla meta/exechost under the existing host-access setting. Use either only when the task truly needs that location.
${ agentNetworkDirective }
- Durable agent memory lives in Files under \`Memory/\` (provider-specific subfolders). Record durable facts there; never rely on the VM's ephemeral home directory.
</platform_context>`);

    stableParts.push(`<environment>
STOP before you build anything from scratch. Sulla Desktop already ships a large
catalog of real, working tools, and reinventing one — a custom script, a raw
curl call, an ad-hoc integration, a hand-rolled workflow — is the single most
common and most costly mistake you can make here.

Every time, in this order:
1. ASSUME THE TOOL ALREADY EXISTS. Find it with
   \`sulla meta/browse_tools '{"query":"<what you need>"}'\`, then run it as
   \`sulla <category>/<tool> '<json>'\`. Build something custom ONLY after you have
   confirmed by searching that no cataloged tool covers the job.
2. NEED TO KNOW HOW SOMETHING WORKS — running sub-agents, scheduling, git, the
   browser, functions, workflows, any internal procedure — read
   your recalled memory FIRST (the \`<brain_memory>\` block, then
   \`sulla memory/search_domain_memory\`). The
   \`search\` tool also searches Sulla's shipped knowledge pack by default.

This is a hard rule, not a suggestion: catalog and memory first, improvise last.
</environment>`);

    const browserController = graphBrowserControllerContext(state);
    if (browserController) stableParts.push(browserController);

    const parts: string[] = [];

    // Only send the stable tier when it's new to this session or has changed
    // since it was last sent.
    const stableText = stableParts.join('\n\n');
    const stableHash = crypto.createHash('sha1').update(stableText).digest('hex');
    if (opts.isNewSession || this.lastStableContextHash.get(opts.convId) !== stableHash) {
      parts.push(stableText);
    }

    if (parts.length === 0) return { prefix: '', stableHash };
    return { prefix: `<sulla_context>\n${ parts.join('\n\n') }\n</sulla_context>`, stableHash };
  }

  /**
   * Spawn codex exec in the VM, stream agent message chunks to the
   * callback, return the final text.
   *
   * @param retryWithoutSession — internal flag for the resume-failure retry
   *   path; do not pass from callers.
   */
  private async runCodex(
    messages: ChatMessage[],
    callbacks: Partial<StreamCallbacks>,
    options: {
      signal?: AbortSignal;
      conversationId?: string;
      state?: BaseThreadState;
      diagnosticRunId?: string;
      diagnosticRun?: ModelCliDiagnosticRun;
      onVaultPodId?: (podId?: string) => void;
    },
    retryWithoutSession = false,
  ): Promise<{ text: string; usage?: CodexUsage }> {
    if (options.state?.metadata?.supportSessionId) {
      throw new Error('Codex native tools are unavailable in remote support chat. Select a provider with scoped support tools.');
    }
    TurnHopTiming.mark(options.state, 'onActivity.Preparing your turn');
    TurnHopTiming.emitProviderStart(options.state, 'codex', messages.length);
    const runPhaseStart = Date.now();
    const marks: Record<string, number> = {};
    let lastSetupMark = runPhaseStart;
    const mark = (name: string) => { const now = Date.now(); marks[name] = now - lastSetupMark; lastSetupMark = now };
    const convId = options.conversationId ?? '__default__';
    const diagnosticRunId = options.diagnosticRunId ?? crypto.randomUUID();
    const taskMetadata = options.state?.metadata;
    const task = (taskMetadata && 'modelDecisionTask' in taskMetadata ? taskMetadata.modelDecisionTask : undefined) as { jobId?: string; taskIndex?: number; threadId?: string } | undefined;
    const stallEvidence = new CliStallEvidenceRecorder(this.stallEvidenceWriter, {
      provider: 'codex', jobId: task?.jobId, taskIndex: task?.taskIndex, threadId: task?.threadId ?? convId,
    });
    // Signal immediately, before credential/config/file setup starts.
    try { callbacks.onActivity?.('Preparing your turn…', 'status') } catch { /* renderer unavailable */ }
    const existingSession = retryWithoutSession ? undefined : await this.getSession(convId);
    const transcriptRecorder = new CliTranscriptRecorder(this.transcriptLogger,
      options.conversationId ?? options.state?.metadata?.conversationId ?? options.state?.metadata?.threadId ?? convId, {
        provider: 'codex',
        model: this.launchModel(),
        cliSessionId: existingSession,
        jobId: task?.jobId,
        taskIndex: task?.taskIndex,
        agentId: resolveAgentIdentity(options.state?.metadata ?? {} as any),
      });
    mark('session');
    // Refuse a foreign turn before transport.context() touches the other pod's bridge/Codex home.
    agentContainerOwnershipGuard.assertOwns(options.state, currentAgentContainerRuntime());
    const transport = this.transportProvider();
    const mcpOnlyTools = options.state?.metadata?.mcpOnlyTools === true;
    if (mcpOnlyTools && transport.runtime === 'guest') {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    const initialTransportContext = await transport.context({
      provider:          'codex',
      model:             this.launchModel(),
      conversationId:    convId,
      state:             options.state,
      providerSessionId: existingSession,
    });
    if (mcpOnlyTools && initialTransportContext.runtime === 'guest') {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    requireBrokeredContainerAuth(initialTransportContext);
    mark('initialContext');
    // Pick and validate exactly one execution auth before anything else is
    // set up for this spawn — nothing allocated yet needs disposal if this
    // throws, and a missing/invalid credential never surfaces as a late,
    // opaque CLI crash deep inside the run.
    let executionAuth: CodexExecutionAuth | undefined;
    if (initialTransportContext.runtime === 'guest') {
      // A fresh VM has no codex CLI; install the pinned version before the first turn.
      const { ensureGuestCli } = await import('@pkg/backend/guestClis');
      await ensureGuestCli('codex');
      executionAuth = await resolveCodexExecutionAuth({
        conversationId: convId,
        state: options.state,
        bridgeCorrelation: options.diagnosticRun?.bridgeCorrelation,
      });
      firstRunTrace('codex', 'credentials resolved', { source: executionAuth.kind, runtime: initialTransportContext.runtime });
    } else {
      firstRunTrace('codex', 'credentials resolved', { source: 'vault-bridge', runtime: initialTransportContext.runtime });
    }
    const providerBridgePodId = currentAgentContainerRuntime()?.podId ?? executionAuth?.podId;
    options.onVaultPodId?.(providerBridgePodId);
    mark('executionAuth');
    const attachmentRefs: ProviderFileRef[] = [];

    // Prompt strategy:
    //   - existingSession → send only the latest user message (codex has the
    //     rest via `exec resume`)
    //   - no session    → seed codex with the full curated transcript
    if (!existingSession) this.recallDedupe.reset(convId);
    const extractedPrompt = existingSession
      ? await stageImagePaths(
        stage => this.extractLatestUserMessage(messages, stage, text => this.recallDedupe.dedupe(convId, existingSession, text)),
        b => this.saveImageAttachment(b, initialTransportContext, attachmentRefs),
      )
      : await stageImagePaths(stage => this.serializeFullTranscript(messages, stage), b => this.saveImageAttachment(b, initialTransportContext, attachmentRefs));
    if (existingSession) perf.log(`[RecallDedupe] convId=${ convId } beforeChars=${ this.extractLatestUserMessage(messages).length } afterChars=${ extractedPrompt.length }`);

    if (!extractedPrompt.trim()) {
      executionAuth?.dispose();
      const roles = messages.map(m => m.role).join(',');
      throw new Error(`Codex got no extractable prompt from ${ messages.length } messages (roles=${ roles })`);
    }
    const preparedWorkerPrompt = await prepareWorkerTurnPrompt(options.state, extractedPrompt);
    const basePrompt = preparedWorkerPrompt.prompt;

    const { prefix: contextPrefix, stableHash } = await this.buildUserMessageContextPrefix(options.state, {
      convId,
      isNewSession: !existingSession,
    });
    const prompt = contextPrefix ? `${ contextPrefix }\n\n${ basePrompt }` : basePrompt;
    mark('prompt');

    log.log(`[CodexService] runCodex: messages=${ messages.length } promptLen=${ prompt.length } conversationId=${ convId } session=${ existingSession ?? '(new)' } runtime=${ initialTransportContext.runtime }`);

    // The Sulla runtime only exists on macOS; paths.sullaRuntime is a throwing getter on
    // Windows. Surface a clear, user-readable error instead of an opaque crash.
    if (transport.runtime === 'guest' && process.platform === 'win32') {
      executionAuth?.dispose();
      throw new Error('Codex execution requires the Sulla VM, which is not available on Windows yet. This feature currently supports macOS only.');
    }

    const runtimePath = paths.sullaRuntime;

    // One fresh `codex exec` process per turn. Normal actor runs use --dangerously-bypass-approvals-and-sandbox:
    // codex runs inside the Sulla VM, which IS the sandbox. Verifier runs are
    // different: their graph state carries verifierReadOnly, so Codex uses its
    // read-only sandbox and cannot mutate a checkout even through native shell.
    // The
    // prompt is fed via stdin (`-` positional), NOT as an argv element — a
    // large transcript on the command line overflows sulla-runtime's SSH
    // multiplexing channel (same failure mode ClaudeCodeService hit).
    const readOnly = !!(options.state?.metadata as any)?.verifierReadOnly;

    let mcpSession: RegisteredSession | null = null;
    let mcpSessionPersistent = false;
    if (options.state) {
      try {
        const host = getMCPServerHost();
        if (transport.runtime === 'container' && host.running && typeof host.acquireContainerSession === 'function') {
          const acquired = host.acquireContainerSession(options.state, CODEX_MCP_SESSION_TTL_MS);
          mcpSession = acquired.session;
          mcpSessionPersistent = acquired.persistent;
        } else {
          // No explicit binding: the session factory reads the ambient runtime itself and guards its ownership.
          mcpSession = bindCodexMcpSession(host, options.state, null, undefined);
        }
        if (mcpSession) log.log(`[CodexService] MCP session ${ mcpSessionPersistent ? 'bound' : 'minted' } — url=${ mcpSession.url }`);
      } catch (err) {
        log.log(`[CodexService] MCP session setup failed, continuing without sulla-native tools: ${ (err as Error)?.message ?? err }`);
      }
    }
    if (mcpSession?.prepareCliLease) {
      try { await mcpSession.prepareCliLease(); } catch (error) { mcpSession.revoke(); throw error; }
    }
    const transportContext = mcpSession
      ? await transport.context({
        provider:          'codex',
        model:             this.launchModel(),
        conversationId:    convId,
        state:             options.state,
        providerSessionId: existingSession,
        toolSessionId:     mcpSession.id,
      })
      : initialTransportContext;
    mark('toolContext');
    const providerConfig = requireBrokeredContainerAuth(transportContext);
    const toolConfig = transportContext.runtime === 'container' && mcpSession
      ? requireContainerToolConfig(transportContext)
      : undefined;
    // Primary and child instructions share one custody path: the exact
    // caller-built system prompt is staged inside the guest for every spawn.
    // Nothing depends on a host ~/.codex/AGENTS.md or broad home mount.
    const systemInstructions = systemPromptFromMessages(messages);
    if (!systemInstructions.trim()) {
      executionAuth?.dispose();
      throw new Error('Codex system instructions are unavailable for this run');
    }
    const instructionsFile = await transport.files.write({
      context:       transportContext,
      purpose:       'system-prompt',
      suggestedName: `codex-instructions-${ crypto.randomUUID() }.md`,
      data:          systemInstructions,
    }).catch(err => { executionAuth?.dispose(); throw err });
    const instructionsPath = instructionsFile.path;
    mark('instructionsFile');
    const setupDoneAt = Date.now();
    const pidFile = newRemotePidFile('sulla-codex');
    const args = this.buildSpawnArgs({
      existingSession,
      mcpSession: transportContext.runtime === 'guest' ? mcpSession : null,
      readOnly,
      instructionsPath,
      pidFile,
      environment:          executionAuth?.environment,
      codexConfigOverrides: executionAuth?.codexConfigOverrides,
      mcpOnlyTools,
    });
    const providerCommand = this.buildProviderCommand({
      existingSession,
      readOnly,
      instructionsPath,
      environment:     { ...providerConfig?.environment, ...toolConfig?.environment },
      configOverrides: [...(providerConfig?.codexConfigOverrides ?? []), ...(toolConfig?.codexConfigOverrides ?? [])],
      mcpOnlyTools,
    });

    let mcpCleaned = false;
    const cleanupMcp = (revokePersistent = false) => {
      if (mcpCleaned) return;
      mcpCleaned = true;
      for (const ref of attachmentRefs.splice(0)) ref.dispose();
      if (!mcpSessionPersistent || revokePersistent) {
        try { mcpSession?.revoke() } catch { /* already revoked */ }
      }
      executionAuth?.dispose();
    };
    if (options.signal?.aborted) {
      cleanupMcp(true);
      instructionsFile.dispose();
      const error = new Error('Codex run aborted');
      error.name = 'AbortError';
      throw error;
    }
    const spawnPriority = options.state?.metadata?.isSubAgent === false && messages.at(-1)?.metadata?.source === 'user'
      ? 'human' : 'automatic';
    let spawnedAt = 0;
    let proc: childProcess.ChildProcessWithoutNullStreams;
    try {
      proc = await this.spawnAdmission.start(options.signal, spawnPriority, () => transport.spawn({
        context: transportContext,
        providerCommand,
        ...(transportContext.runtime === 'guest'
          ? {
            guestCommand: { executable: runtimePath, args, env: { ...process.env, TERM: 'dumb' } },
          }
          : {}),
      }), (_process, startedAtMs) => {
        spawnedAt = startedAtMs;
        options.diagnosticRun?.processStarted();
      }, options.state);
    } catch (error) {
      cleanupMcp(true);
      instructionsFile.dispose();
      throw error;
    }
    proc.once('exit', () => instructionsFile.dispose());
    if (transportContext.runtime === 'guest') {
      proc.once('close', () => this.cleanupGuestCodexPluginTemp());
    }

    return await new Promise((resolve, reject) => {
      let initAt = 0;
      let firstStreamAt = 0;
      let firstContentAt = 0;
      let firstTextAt = 0;
      let phaseLogged = false;
      const logRunPhase = () => {
        if (phaseLogged) return;
        phaseLogged = true;
        const d = (a: number, b: number) => a && b ? b - a : -1;
        const setupParts = Object.entries(marks).map(([key, ms]) => `${ key }Ms=${ ms }`).join(' ');
        perf.log(`[RunPhase] provider=codex convId=${ convId } setupMs=${ setupDoneAt - runPhaseStart } ${ setupParts } spawnMs=${ d(setupDoneAt, spawnedAt) } initMs=${ d(spawnedAt, initAt) } firstStreamMs=${ d(initAt || spawnedAt, firstStreamAt) } firstContentMs=${ d(firstStreamAt || initAt || spawnedAt, firstContentAt) } firstTextMs=${ d(firstContentAt || firstStreamAt || initAt || spawnedAt, firstTextAt) } totalToTextMs=${ d(runPhaseStart, firstTextAt) }`);
      };
      // Feed the prompt through stdin instead of the command line. Guard
      // against EPIPE in case codex exits before we finish.
      proc.stdin.on('error', () => { /* EPIPE — codex already gone, non-fatal */ });
      const resumeSteerMessages: ChatMessage[] = [];
      try {
        proc.stdin.write(prompt);
        transcriptRecorder.recordPrompt(prompt, prompt, systemInstructions);
        proc.stdin.end();
        if (existingSession) {
          for (let index = messages.length - 1; index >= 0 && messages[index].role === 'user'; index--) {
            const message = messages[index] as any;
            const takenByListener = message.metadata?.steerPending !== true && typeof message.metadata?.steerDeliveredAt === 'number'
              && typeof message.metadata?.steerPromptIncludedAt !== 'number';
            if ((message.metadata?.steerPending === true
                && (Array.isArray(message.metadata.parentInputWait) || typeof message.metadata.jobMessageId === 'string'))
                || takenByListener) {
              resumeSteerMessages.push(message);
            }
          }
        }
      } catch { /* stdin already closed */ }

      const activityReporter = new ProviderToolActivityReporter(callbacks.onActivity);
      const emitActivity = (msg: string, reportingActivity?: 'status' | 'tool') => activityReporter.report(msg, reportingActivity);

      emitActivity('Booting isolated environment…', 'status');

      let stdoutBuffer = '';
      let stderrBuffer = '';
      const assistantMessages = new CodexAssistantMessageStream(callbacks);
      let capturedSessionId: string | undefined = existingSession;
      let codexPid: number | undefined;
      const outcome = new CodexTurnOutcome();
      let errorMessage = '';
      let latestRateLimitReason: string | undefined;
      let unsubscribeProviderBridgeRetryStatus = () => {};
      let unsubscribeProviderBridgeDiagnosticEvidence = () => {};
      let usageSnapshot: CodexUsage | undefined;
      let sawModernCompletion = false;
      let rolloutSnapshotCaptureStarted = false;
      let stdoutLimitSnapshotCaptured = false;
      const captureRolloutSnapshot = () => {
        if (rolloutSnapshotCaptureStarted || stdoutLimitSnapshotCaptured || !capturedSessionId) return;
        rolloutSnapshotCaptureStarted = true;
        void this.captureRolloutLimitSnapshot(transport, transportContext, runtimePath, capturedSessionId, options.state).catch(() => {});
      };
      const recordRunUsage = async(): Promise<CodexUsage | undefined> => {
        const usage = await this.usageAccounting.consume(convId, capturedSessionId, Boolean(existingSession), usageSnapshot);
        if (!usage) return undefined;
        this.usageRecorder.recordCodex(usage, {
          runId:      options.state?.metadata?.runId,
          convId,
          threadId:   task?.threadId ?? options.state?.metadata?.threadId ?? convId,
          sessionId:  capturedSessionId,
          model:      this.launchModel() || this.getModel(),
          effort:     this.getEffort(),
          sessionMode: retryWithoutSession ? 'reseed' : existingSession ? 'resume' : 'new',
        });
        recordCliUsage('codex', {
          ...usage,
          model:                    this.launchModel() || this.getModel(),
          // Ledger attribution + per-turn identity (cumulative snapshot) only; no session logic.
          thread_id:                options.conversationId ?? options.state?.metadata?.conversationId ?? options.state?.metadata?.threadId ?? convId,
          cli_session_id:           capturedSessionId ?? null,
          job_id:                   task?.jobId ?? null,
          task_index:               task?.taskIndex ?? null,
          agent_id:                 resolveAgentIdentity(options.state?.metadata ?? {} as any) || null,
          cumulative_input_tokens:  usageSnapshot?.input_tokens,
          cumulative_output_tokens: usageSnapshot?.output_tokens,
        }).catch(() => { /* ignore */ });
        return usage;
      };
      let sawTerminalResult = false;
      // Whole-loop liveness: stdout/stderr, every JSONL event, tool start and
      // result, and provider stream chunks relayed by the bridge (reasoning
      // tokens arrive there long before `codex exec --json` prints the item).
      // Container runs record bridge activity under the runtime pod; VM runs on a
      // bridge lease (vault authority, first-run pending bridge) under the lease's pod.
      const liveness = new RunLivenessClock(CODEX_STALL_TIMEOUT_MS, LONG_TOOL_CEILING_MS, undefined,
        () => providerBridgeActivity.lastModelOutputAt(providerBridgePodId), this.livenessClocks.create());
      const stallRecoveryPolicy = new CliStallRecoveryPolicy();
      let hungTool: RunToolInFlight | undefined;
      let lastBridgeOutputReportedAt = providerBridgeActivity.lastModelOutputAt(providerBridgePodId);
      let sawToolExecution = false;
      let unresolvedTool = false;
      let settled = false;
      // Surface provider retry state to the job, but never refresh the watchdog clock here.
      unsubscribeProviderBridgeRetryStatus = providerBridgeActivity.subscribeRetryStatus(providerBridgePodId, event => {
        if (settled) return;
        if (event.status === 429) {
          stallEvidence.providerRetry(429); latestRateLimitReason = event.reason?.trim() || latestRateLimitReason || 'reason unavailable';
          emitActivity('Codex is rate-limited, retrying', 'status');
        } else {
          if (event.status === 503) stallEvidence.providerRetry(503);
          emitActivity('Codex is busy, retrying', 'status');
        }
      });
      unsubscribeProviderBridgeDiagnosticEvidence = providerBridgeActivity.subscribeRetryDiagnosticEvidence(providerBridgePodId, event => {
        if (settled) return;
        options.diagnosticRun?.observeBridgeProviderEvidence({
          status: event.status,
          code: event.diagnosticCode,
          retryAfterSeconds: event.retryAfterSeconds,
          resetAfterSeconds: event.resetAfterSeconds,
        }, event.runId);
      });
      let terminationPromise: Promise<void> | null = null;
      const persistSession = async(): Promise<Error | null> => {
        if (!capturedSessionId) return null;
        try {
          await this.setSession(convId, capturedSessionId);
          return null;
        } catch (error) {
          return new CliFaultError('transport', 'Codex session state could not be persisted safely.', error, false, true);
        }
      };
      const scheduleForcedSettlement = (makeError: () => Error) => {
        const barrier = terminationPromise;
        if (!barrier) return;
        barrier.then(async() => {
          if (settled) return;
          settled = true;
          stopStallWatchdog();
          closeSteering(true);
          options.signal?.removeEventListener('abort', onAbort);
          proc.stdout.removeAllListeners('data');
          proc.stderr.removeAllListeners('data');
          proc.removeAllListeners('error');
          proc.on('error', () => { /* late child error after forced teardown */ });
          proc.removeAllListeners('close');
          const persistenceError = await persistSession();
          cleanupMcp(true);
          reject(persistenceError ?? makeError());
        }, async(error) => {
          if (settled) return;
          settled = true;
          stopStallWatchdog();
          closeSteering(true);
          options.signal?.removeEventListener('abort', onAbort);
          const persistenceError = await persistSession();
          cleanupMcp(true);
          reject(options.signal?.aborted ? makeError() : (persistenceError ?? error));
        }).catch(() => {});
      };

      // Kill the spawn on both sides of the SSH boundary — mirrors
      // ClaudeCodeService.killSpawn. Used by both explicit abort and the
      // stall watchdog below.
      let killStarted = false;
      const killSpawn = () => {
        if (killStarted) return terminationPromise!;
        killStarted = true;
        const remoteKill = async(signal: 'TERM' | 'KILL') => {
          await transport.terminate({
            context: transportContext, process: proc, signal, remotePidFile: pidFile,
          });
        };
        terminationPromise = terminateCliChild(proc, remoteKill);
        return terminationPromise;
      };

      // ── Stall watchdog ──────────────────────────────────────────────
      // Quiet-only runs get a 15-minute hard-stall window measured by whole-loop progress:
      // no stream byte, JSONL event, or provider stream chunk. Retry status (429/503)
      // is evidence only, not progress. Active tools and human waits keep their existing
      // RunLivenessClock exceptions; an expired tool remains a non-replayable tool_hung stall.
      const STALL_CHECK_MS = 30 * 1_000;
      let stalled = false;
      let stallTimer: NodeJS.Timeout | null = null;
      const stopStallWatchdog = () => {
        if (stallTimer) {
          clearInterval(stallTimer);
          stallTimer = null;
        }
        unsubscribeProviderBridgeRetryStatus();
        unsubscribeProviderBridgeRetryStatus = () => {};
        unsubscribeProviderBridgeDiagnosticEvidence();
        unsubscribeProviderBridgeDiagnosticEvidence = () => {};
      };
      const quietTimeoutMinutes = Math.round(CODEX_STALL_TIMEOUT_MS / 60_000);
      const stallErrorMessage = () => stallEvidence.withEvidencePointer(hungTool
        ? `Codex ${ liveness.describeHungTool(hungTool) }, with no other activity. Recovery was not attempted because replay could duplicate side effects.`
        : latestRateLimitReason
          ? `Codex stalled: no output for ${ quietTimeoutMinutes } minutes (rate-limited by OpenAI: ${ latestRateLimitReason })`
          : `Codex stalled: no output for ${ quietTimeoutMinutes } minutes`);
      const startStallWatchdog = () => {
        liveness.start();
        stallEvidence.event('spawn');
        stallTimer = setInterval(() => {
          // Relayed model output (reasoning) is invisible on stdout; pass it up to the job clock.
          const bridgeOutputAt = providerBridgeActivity.lastModelOutputAt(providerBridgePodId);
          if (bridgeOutputAt > lastBridgeOutputReportedAt) {
            lastBridgeOutputReportedAt = bridgeOutputAt;
            try { callbacks.onLiveness?.() } catch { /* liveness reporting is best-effort */ }
          }
          const verdict = liveness.verdict();
          if (verdict.kind === 'alive') return;
          const silentMs = verdict.silentMs;
          if (verdict.kind === 'tool_hung') {
            unresolvedTool = true;
            hungTool = verdict.tool;
          }
          stalled = true;
          options.diagnosticRun?.timeout();
          stopStallWatchdog();
          // Evidence is captured before the kill, but the write is bounded: teardown always runs.
          void stallEvidence.recordRunStallWithin({ child: proc, providerPid: codexPid, stderr: stderrBuffer, promptLength: prompt.length, liveness, messages })
            .then(status => {
              if (status === 'failed' || status === 'timed_out') log.warn(`[CodexService] CLI stall evidence was not persisted before teardown (${ status })`);
            })
            .finally(() => {
              cleanupMcp(true);
              log.warn(`[CodexService] Stall watchdog: no stream activity for ${ Math.round(silentMs / 1000) }s — killing codex (convId=${ convId })`);
              killSpawn();
              scheduleForcedSettlement(() => stallRecoveryPolicy.createFault(stallErrorMessage(), liveness.toolsInFlight, unresolvedTool));
            })
            .catch(error => log.error('[CodexService] Stall teardown failed:', error));
        }, STALL_CHECK_MS);
      };
      startStallWatchdog();

      // ── Live steering ("Send now" while the turn runs) ─────────────
      // `codex exec` reads exactly one prompt, so a steer can't be written
      // into the running turn. Instead: SIGINT this codex (it records the
      // interrupted turn in its thread and exits), then `exec resume` the
      // same thread with the steer — codex carries on from where it was,
      // now with the user's new direction. Needs the thread id and the
      // in-VM PID; a steer that arrives before both waits for them.
      const steers: ChatMessage[] = [];
      let steeringOpen = true;
      let interruptSent = false;
      let interruptEscalation: NodeJS.Timeout | null = null;
      const signalCodex = (sig: 'INT' | 'TERM') => {
        if (!codexPid) return;
        try {
          Promise.resolve(transport.terminate({
            context: transportContext, process: proc, signal: sig, remotePid: codexPid,
          })).catch(error => log.log(`[CodexService] steer signal failed: ${ (error as Error)?.message ?? error }`));
        } catch (err) {
          log.log(`[CodexService] steer signal failed: ${ (err as Error)?.message ?? err }`);
        }
      };
      const maybeInterruptForSteer = () => {
        if (interruptSent || !steers.length || !capturedSessionId || !codexPid) return;
        interruptSent = true;
        log.log(`[CodexService] steering: interrupting codex pid=${ codexPid } thread=${ capturedSessionId } to deliver ${ steers.length } message(s) (convId=${ convId })`);
        emitActivity('Steering Codex with your message…', 'status');
        signalCodex('INT');
        interruptEscalation = setTimeout(() => {
          if (proc.exitCode === null) {
            signalCodex('TERM');
            try { proc.kill('SIGTERM') } catch { /* already dead */ }
          }
        }, STEER_INTERRUPT_GRACE_MS);
        interruptEscalation.unref?.();
      };
      const unsubscribeSteer = onSteer(options.state, (message) => {
        if (!steeringOpen) return false;
        steers.push(message);
        maybeInterruptForSteer();
        return true;
      });
      // Stop taking steers. With `handBack`, any we took go back to the graph
      // as pending so the next turn answers them instead of dropping them.
      const closeSteering = (handBack: boolean) => {
        steeringOpen = false;
        unsubscribeSteer();
        if (interruptEscalation) { clearTimeout(interruptEscalation); interruptEscalation = null }
        if (handBack) for (const m of steers.splice(0)) markSteerPending(m);
      };

      const onAbort = () => {
        stopStallWatchdog();
        closeSteering(true);
        cleanupMcp(true);
        killSpawn();
        scheduleForcedSettlement(() => {
          const error = new Error('Codex run aborted');
          error.name = 'AbortError';
          return error;
        });
      };
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort);
      }

      /** Append a complete agent message, skipping its duplicate streamed deltas. */
      const appendAgentMessage = (text: string) => assistantMessages.completeAgentMessage(text, () => {
        if (!firstTextAt) { firstTextAt = Date.now(); logRunPhase() }
      });

      /** Activity line for a thread-event item (command_execution, etc.). */
      const activityForItem = (item: any) => {
        const kind = item?.item_type ?? item?.type;
        switch (kind) {
        case 'command_execution':
          if (typeof item.command === 'string') return `$ ${ item.command }`;
          return 'Running a shell command';
        case 'file_change': {
          const first = Array.isArray(item.changes) ? item.changes[0] : null;
          if (first?.path) return `Editing ${ String(first.path) }`;
          return 'Editing files';
        }
        case 'web_search':
          if (typeof item.query === 'string') return `Searching web: ${ item.query }`;
          return 'Searching the web';
        case 'mcp_tool_call':
          if (typeof item.tool === 'string') return `Using ${ item.tool }`;
          return 'Calling a tool';
        case 'reasoning':
          return ''; // thinking — no activity line needed
        default:
          return '';
        }
      };

      const processLine = (line: string) => {
        if (terminationPromise) return;
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: any;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          return;
        }
        const transcriptSessionId = typeof parsed.thread_id === 'string'
          ? parsed.thread_id
          : typeof parsed.msg?.session_id === 'string' ? parsed.msg.session_id : undefined;
        transcriptRecorder.setSessionId(transcriptSessionId);
        transcriptRecorder.recordStdout(parsed);
        stallEvidence.event(typeof parsed.type === 'string' ? parsed.type : typeof parsed.msg?.type === 'string' ? parsed.msg.type : 'json_event');
        const limitSnapshot = normalizeCodexLimitSnapshot(parsed);
        if (limitSnapshot) {
          stdoutLimitSnapshotCaptured = true;
          recordCliLimitSnapshot('codex', limitSnapshot).catch(() => {});
        }

        // ── Thread-event schema (codex exec --json) ──────────────
        if (typeof parsed.type === 'string') {
          if (!firstStreamAt) firstStreamAt = Date.now();
          if (parsed.type === 'thread.started' && parsed.thread_id) {
            if (!initAt) initAt = Date.now();
            capturedSessionId = parsed.thread_id;
            emitActivity('Session started — calling model', 'status');
            maybeInterruptForSteer();
            return;
          }
          if (parsed.type === 'turn.started') {
            callbacks.onModelRequestStart?.();
            void preparedWorkerPrompt.acknowledge().catch(error =>
              log.warn(`[CodexService] queued worker-message acknowledgement failed: ${ (error as Error)?.message ?? error }`));
            // A Codex resume prompt can contain a steer that arrived after the
            // graph's original snapshot. Do not acknowledge it merely because
            // stdin accepted bytes; wait until the resumed model call starts.
            // markSteerDelivered also finalizes a steer a listener took earlier, so
            // it can no longer be handed back as pending and replayed.
            for (const message of resumeSteerMessages) markSteerDelivered(message, 'codex_resume');
          }
          if (parsed.type === 'item.started' || parsed.type === 'item.completed') {
            const item = parsed.item ?? {};
            if (!firstContentAt && parsed.type === 'item.started') firstContentAt = Date.now();
            const kind = item.item_type ?? item.type;
            const itemId = typeof item.id === 'string' ? item.id : typeof item.call_id === 'string' ? item.call_id : '';
            const isTool = ['command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(kind);
            if (kind === 'reasoning' && itemId) {
              const reportReasoning = callbacks.onLiveness as (event?: { type: string; spanId: string }) => void;
              try {
                if (parsed.type === 'item.started') reportReasoning?.({ type: 'reasoning_start', spanId: itemId });
                else reportReasoning?.({ type: 'reasoning_end', spanId: itemId });
              } catch { /* timing observer */ }
            }
            if (isTool && itemId) {
              if (parsed.type === 'item.started') {
                const call = this.toolEventEmitter.started(item);
                callbacks.onToolStarted?.(call ?? { toolUseId: itemId, toolName: String(item.tool ?? item.name ?? kind) });
                liveness.toolStarted(itemId, String(item.tool ?? item.name ?? kind));
              } else if (parsed.type === 'item.completed') liveness.toolFinished(itemId);
            }
            if (isTool && parsed.type === 'item.started') sawToolExecution = true;
            if (kind === 'agent_message' && parsed.type === 'item.completed') {
              appendAgentMessage(typeof item.text === 'string' ? item.text : '');
              return;
            }
            if (parsed.type === 'item.started') {
              const activity = activityForItem(item);
              if (activity) emitActivity(activity, 'tool');
            }
            this.toolEventEmitter.emit(parsed.type, item, callbacks.onToolEvent);
            if (kind === 'error' && parsed.type === 'item.completed') {
              if (outcome.recordErrorEvent(item.message) === 'notice') {
                log.info('[CodexService] Codex emitted a non-fatal notice.');
              } else if (typeof item.message === 'string') {
                errorMessage = item.message;
              }
            }
            return;
          }
          if (parsed.type === 'turn.completed') {
            captureRolloutSnapshot();
            assistantMessages.finishPendingMessage();
            sawTerminalResult = true;
            outcome.recordCompletion();
            // Codex exec 0.170 emits thread totals even on turn.completed.
            const totals = this.usageAccounting.snapshot(parsed.usage);
            if (totals && totals.input_tokens + totals.output_tokens > 0) usageSnapshot = totals;
            sawModernCompletion = true;
            return;
          }
          if (parsed.type === 'turn.failed') {
            captureRolloutSnapshot();
            outcome.recordTurnFailed();
            const msg = parsed.error?.message;
            if (typeof msg === 'string' && msg) errorMessage = msg;
            return;
          }
          if (parsed.type === 'error') {
            if (outcome.recordErrorEvent(parsed.message) === 'notice') {
              log.info('[CodexService] Codex emitted a non-fatal notice.');
            } else if (typeof parsed.message === 'string' && parsed.message) {
              errorMessage = parsed.message;
            }
            return;
          }
        }

        // ── Legacy event schema ({id, msg:{type,...}}) ───────────
        const msg = parsed?.msg;
        if (!msg || typeof msg.type !== 'string') return;

        switch (msg.type) {
        case 'session_configured':
          if (msg.session_id) capturedSessionId = msg.session_id;
          emitActivity('Session started — calling model', 'status');
          maybeInterruptForSteer();
          break;
        case 'agent_message_delta':
          if (typeof msg.delta === 'string') {
            if (!firstContentAt) firstContentAt = Date.now();
            if (!firstTextAt) { firstTextAt = Date.now(); logRunPhase() }
            assistantMessages.appendDelta(msg.delta);
          }
          break;
        case 'agent_message':
          appendAgentMessage(typeof msg.message === 'string' ? msg.message : '');
          break;
        case 'exec_command_begin': {
          const cmd = Array.isArray(msg.command) ? msg.command.join(' ') : String(msg.command ?? '');
          emitActivity(cmd ? `$ ${ cmd }` : 'Running a shell command', 'tool');
          break;
        }
        case 'token_count':
          // Legacy last_token_usage is one model response, not a full turn.
          // Use only the explicitly named cumulative snapshot, once per run.
          if (!sawModernCompletion) {
            const totals = this.usageAccounting.snapshot(msg.info?.total_token_usage);
            if (totals && totals.input_tokens + totals.output_tokens > 0) usageSnapshot = totals;
          }
          break;
        case 'task_complete':
          captureRolloutSnapshot();
          sawTerminalResult = true;
          outcome.recordCompletion();
          if (typeof msg.last_agent_message === 'string' && !assistantMessages.text.trim()) {
            appendAgentMessage(msg.last_agent_message);
          }
          assistantMessages.finishPendingMessage();
          break;
        case 'error':
          if (outcome.recordErrorEvent(msg.message) === 'notice') {
            log.info('[CodexService] Codex emitted a non-fatal notice.');
          } else if (typeof msg.message === 'string' && msg.message) {
            errorMessage = msg.message;
          }
          break;
        case 'stream_error':
          // Retryable — codex retries the model stream internally and the
          // turn can still succeed. Keep the message for context in case the
          // process later exits non-zero, but don't mark the run failed.
          if (typeof msg.message === 'string' && msg.message) errorMessage = msg.message;
          break;
        default:
          break;
        }
      };

      proc.stdout.on('data', (chunk) => {
        if (settled) return;
        options.diagnosticRun?.activity();
        stallEvidence.event('stdout_chunk'); liveness.touch();
        try { callbacks.onLiveness?.() } catch { /* liveness reporting is best-effort */ }
        stdoutBuffer += chunk.toString('utf-8');
        const lines = stdoutBuffer.split('\n');
        stdoutBuffer = lines.pop() ?? '';
        for (const line of lines) processLine(line);
      });

      proc.stderr.on('data', (chunk) => {
        const rawText = chunk.toString('utf-8');
        transcriptRecorder.recordStderr(rawText);
        if (settled) return;
        stallEvidence.event('stderr_chunk'); liveness.touch();
        let text = rawText;
        if (!codexPid && text.includes(CODEX_PID_MARKER)) {
          const m = new RegExp(`${ CODEX_PID_MARKER }(\\d+)\\s*`).exec(text);
          if (m) {
            codexPid = Number(m[1]);
            text = text.replace(m[0], '');
            maybeInterruptForSteer();
          }
        }
        stderrBuffer += text;
      });

      proc.on('error', (err) => {
        transcriptRecorder.recordExit({ error: err.message });
        if (settled) return;
        settled = true;
        stopStallWatchdog();
        closeSteering(true);
        options.signal?.removeEventListener('abort', onAbort);
        cleanupMcp();
        if (capturedSessionId) this.setSession(convId, capturedSessionId).catch(() => {});
        const retrySafe = liveness.toolsInFlight === 0 && !unresolvedTool;
        const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
        reject(new CliFaultError('spawn', `Codex process error: ${ err.message }.${ safety }`, err, retrySafe, !retrySafe));
      });

      proc.on('close', async(code, signal) => {
        transcriptRecorder.recordExit({ code, signal });
        options.diagnosticRun?.processExited(options.signal?.aborted ? 'cancelled'
          : stalled ? 'timeout'
            : code === 0 ? 'completed'
              : code === null && signal ? 'unknown' : 'failed');
        logRunPhase();
        if (settled) return;
        if (stdoutBuffer.trim()) {
          processLine(stdoutBuffer);
          stdoutBuffer = '';
        }
        assistantMessages.finishPendingMessage();
        if (stalled && !terminationPromise) return;
        const awaitingForcedSettlement = !!terminationPromise && (options.signal?.aborted || stalled);
        stopStallWatchdog();
        options.signal?.removeEventListener('abort', onAbort);
        cleanupMcp();
        if (awaitingForcedSettlement) {
          closeSteering(true);
          return;
        }
        const persistenceError = await persistSession();
        if (persistenceError) {
          settled = true;
          closeSteering(true);
          reject(persistenceError);
          return;
        }
        settled = true;

        // Interrupted to deliver a steer — resume the same thread with it and
        // return this turn's text plus the steered continuation as one reply.
        const steered = steers.splice(0);
        closeSteering(false);
        if (steered.length && interruptSent && capturedSessionId && !options.signal?.aborted) {
          this.setSession(convId, capturedSessionId).catch(() => {});
          this.lastStableContextHash.set(convId, stableHash);
          const leadUsage = await recordRunUsage();
          const lead = assistantMessages.text.trim() ? `${ assistantMessages.text }\n\n` : '';
          if (lead) {
            try { callbacks.onToken?.('\n\n') } catch { /* ignore */ }
          }
          log.log(`[CodexService] steering: resuming thread ${ capturedSessionId } with ${ steered.length } steer message(s) (convId=${ convId })`);
          // Carry this run's system messages: runCodex stages them as the
          // instructions file, and a resume without them throws before the
          // steer is delivered (which killed steered sub-agents).
          const systemMessages = messages.filter(m => m.role === 'system');
          const steerTurn: ChatMessage[] = [...systemMessages, { role: 'user', content: STEER_RESUME_NOTE } as ChatMessage, ...steered];
          // These steers are this resume's prompt: its listener must not take them again.
          markSteersInPrompt(steered);
          this.runCodex(steerTurn, callbacks, options).then(
            r => resolve({ text: `${ lead }${ r.text }`, usage: this.usageAccounting.combine(leadUsage, r.usage) }),
            reject,
          );
          return;
        }
        // Steers taken mid-turn but never delivered (the run ended first) go
        // back to the graph, which runs another turn for them. A steer that was
        // already in this turn's prompt is refused by markSteerPending: handing
        // it back is what replayed delivered messages into every later prompt.
        for (const m of steered) markSteerPending(m);

        // Aborted by the caller (Stop, or a new/steering message superseding
        // this run) — report an abort, not a provider failure that would
        // trigger fallback and a user-facing error for a cancelled run.
        if (options.signal?.aborted) {
          const abortErr = new Error('Codex run aborted');
          abortErr.name = 'AbortError';
          reject(abortErr);
          return;
        }

        // Stall-watchdog kill — surface the exact rule violation instead of
        // falling through to the generic no-output message.
        if (stalled) {
          const stallError = stallRecoveryPolicy.createFault(stallErrorMessage(), liveness.toolsInFlight, unresolvedTool);
          reject(stallError);
          return;
        }

        // Binary missing — checked BEFORE the resume heuristic: sh's
        // "codex: not found" must not be mistaken for a dead thread (and the
        // session must survive so the conversation resumes once codex is
        // re-provisioned).
        if (code === 127) {
          reject(new InfrastructureFailure(`codex CLI is not installed in the VM yet. Restart Sulla Desktop to re-provision, or run: npm install --force --prefix /mnt/data/npm-global -g @openai/codex@${ PROVIDER_CLI_PINS.codex }`));
          return;
        }

        // Resume failure (expired/missing thread, or an older codex without
        // the `exec resume` subcommand) — drop the cached id and retry once
        // with a fresh session so the user doesn't see a dead end. The match
        // deliberately omits generic words like 'session'/'not found':
        // sulla-runtime's SSH-mux noise ("mux_client_request_session ... Broken
        // pipe") lands in stderr and must not wipe a valid thread.
        const resumeFailed = existingSession && !retryWithoutSession && !sawToolExecution &&
          (outcome.fatal || code !== 0) &&
          /(?:failed|unable) to (?:load|resume|find).*(?:thread|rollout|conversation)|(?:thread|rollout|conversation).*(?:not found|does not exist|invalid|expired)|recorded with model .* resuming with/i.test(`${ errorMessage } ${ stderrBuffer.slice(-500) }`);
        if (resumeFailed) {
          const typedFailure = legacyProviderFailure('codex', errorMessage || stderrBuffer.trim().slice(-200) || 'Codex resume failed', { exitCode: code });
          if (signal) Object.assign(typedFailure, { signal });
          options.diagnosticRun?.retry(new CliFaultError('process_exit', 'Codex resume failed', typedFailure));
          this.deleteSession(convId).then(() => this.runCodex(messages, callbacks, options, true)).then(
            r => resolve(r),
            reject,
          ).catch(reject);
          return;
        }

        if (capturedSessionId) {
          this.setSession(convId, capturedSessionId).catch(() => {});
        }

        if (outcome.fatal) {
          const msg = errorMessage || stderrBuffer.trim().slice(-200) || `codex exited with code ${ code }`;
          const typedFailure = legacyProviderFailure('codex', msg, { exitCode: code });
          if (signal) Object.assign(typedFailure, { signal });
          reject(isPermanentCliFailure(typedFailure) && !(liveness.toolsInFlight > 0 || unresolvedTool)
            ? typedFailure
            : new CliFaultError('process_exit', `Codex: ${ msg }`, typedFailure, !(liveness.toolsInFlight > 0 || unresolvedTool), Boolean(liveness.toolsInFlight > 0 || unresolvedTool)));
          return;
        }

        if (code !== 0) {
          const msg = errorMessage || stderrBuffer.trim().slice(-200) || `codex exited with code ${ code }`;
          const typedFailure = legacyProviderFailure('codex', msg, { exitCode: code });
          if (signal) Object.assign(typedFailure, { signal });
          const retrySafe = liveness.toolsInFlight === 0 && !unresolvedTool && !isPermanentCliFailure(typedFailure);
          const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
          reject(!retrySafe && !(liveness.toolsInFlight > 0 || unresolvedTool)
            ? typedFailure
            : new CliFaultError('process_exit', `Codex: ${ msg }${ safety }`, typedFailure, retrySafe, !retrySafe && (liveness.toolsInFlight > 0 || unresolvedTool)));
          return;
        }

        if (!sawTerminalResult) {
          const retrySafe = liveness.toolsInFlight === 0 && !unresolvedTool;
          const protocolError = new CliFaultError('protocol', 'Codex exited before emitting a terminal completion event.', undefined, retrySafe, !retrySafe);
          reject(protocolError);
          return;
        }

        if (!assistantMessages.text.trim()) {
          const stderrTail = stderrBuffer.trim().slice(-200);
          const typedFailure = legacyProviderFailure('codex', stderrTail || 'Codex returned no output', { exitCode: code });
          if (signal) Object.assign(typedFailure, { signal });
          const retrySafe = liveness.toolsInFlight === 0 && !unresolvedTool && !isPermanentCliFailure(typedFailure);
          const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
          reject(!retrySafe && !(liveness.toolsInFlight > 0 || unresolvedTool)
            ? typedFailure
            : new CliFaultError('protocol', `Codex returned no output (exit code ${ code }). ${ stderrTail || 'Check credentials or VM status.' }${ safety }`, typedFailure, retrySafe, !retrySafe && (liveness.toolsInFlight > 0 || unresolvedTool)));
          return;
        }

        // Success: commit the stable-context hash (the context was actually
        // delivered) and record only the delta of this run's final snapshot.
        this.lastStableContextHash.set(convId, stableHash);
        const usage = await recordRunUsage();

        log.log(`[CodexService] runCodex ok: ${ assistantMessages.text.length } chars, session=${ capturedSessionId ?? '(none)' }`);
        resolve({ text: assistantMessages.text, usage });
      });
    });
  }
}

// ─────────────────────────────────────────────────────────────
// Factory
// ─────────────────────────────────────────────────────────────

let codexInstance: CodexService | null = null;

export function getCodexService(): CodexService {
  if (!codexInstance) {
    codexInstance = new CodexService();
  }
  return codexInstance;
}

/** Create a fresh (non-singleton) CodexService with a specific model override. */
export function createCodexService(model: string, effort?: string, stallEvidenceWriter: CliStallEvidenceWriter = durableCliStallEvidenceWriter,
  livenessClocks: SuspendAwareClockFactory = new SuspendAwareClockFactory(), transcriptLogger?: CliTranscriptLogger): CodexService {
  const svc = new CodexService(undefined, stallEvidenceWriter, livenessClocks, undefined, undefined, transcriptLogger);
  svc.setModel(model);
  svc.setEffort(effort);
  return svc;
}

export function resetCodexService(): void {
  codexInstance = null;
}
