// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';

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
import {
  BackgroundCompletionDelivery,
  ClaudeBackgroundTaskTracker,
  formatBackgroundNotices,
  wakeTargetFromState,
} from './claudeBackgroundTasks';
import { buildClaudeLaunchCommand, newRemotePidFile } from './claudeLaunchCommand';
import { ClaudeAssistantMessageStream } from './ClaudeAssistantMessageStream';
import { ClaudeThinkingStream } from './ClaudeThinkingStream';
import { ClaudeToolPolicy } from './claudeToolPolicy';
import { ClaudeToolEventTracker } from './claudeToolEvents';
import { ProviderToolActivityReporter } from './ProviderToolActivityReporter';
import {
  CliFaultError, CliHandoffFailure, isCliFault, isPermanentCliFailure, markSullaInternalFault, recoveryMessages, runWithCliFaultRecovery, terminateCliChild,
} from './cliFaultRecovery';
import { CliExitEvidence } from './CliExitEvidence';
import { legacyProviderFailure, vaultBrokerFailure } from './failures';
import { InfrastructureFailure } from './providerRecovery';
import { systemPromptFromMessages } from './cliSystemPromptFile';
import { AgentAwarenessPolicy } from '../services/AgentAwarenessPolicy';
import { StreamSegmentPolicy } from '../services/StreamSegmentPolicy';
import { ChannelTagStreamFilter } from '../controllers/ChannelTagExtractor';
import type { StreamContext } from '../controllers/Extractor';
import { resolveAgentIdentity } from '../utils/agentIdentity';
import { SupportSessionPolicy } from '../services/SupportSessionPolicy';
import { stageImagePaths, type ImageStager } from './providerImageStaging';
import { providerSessionStore } from './providerSessionStore';
import { bindLeaseToProcess, releaseLease } from './guestClaudeBridge';
import { claudeCredentialResolver } from './credentials/ClaudeCredentialResolver';
import { handleClaudeAuthFailure } from './credentials/ClaudeAuthFailureCoordinator';
import { assertWorkerSubscription } from './workerSubscriptionGuard';
import { redisClient } from '../database/RedisClient';
import type { ProviderCliBridgeLease } from '../../vault-broker';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { prepareWorkerTurnPrompt } from '../tools/agents/workerMessaging';
import { normalizeClaudeLimitSnapshot, recordAgentThreadTokenUsage, recordCliLimitSnapshot, recordCliUsage } from '../usage/providerUsage';
import type { UsageAttribution } from '../app/Services/ProviderUsage/ProviderUsageTypes';
import { buildEditPatch, buildWritePatch, type FilePatchInfo } from '../util/linePatch';
import { RecallDedupe } from '../utils/recallDedupe';
import { markSteerDelivered, markSteerPending, onSteer, reofferPendingSteers } from '../utils/steerChannel';
import { ClaudeSteerAdmission } from './ClaudeSteerAdmission';
import { UsageRecorder } from './UsageRecorder';
import { CliTranscriptRecorder, type CliTranscriptLogger } from './CliTranscriptRecorder';
import { NativeSubagentToolClassifier } from './NativeSubagentToolClassifier';
import { isClaudeToolDeniedOnEverySpawn } from './claudeToolPolicy';
import { NativeSubagentTurnTracker } from './NativeSubagentTurnTracker';
import { NativeSubagentActivity } from '../app/Services/NativeSubagentActivityRegistry';

import type { BaseThreadState } from '@pkg/agent/nodes/Graph';
import { getMCPServerHost, type RegisteredSession } from '@pkg/main/MCPServerHost';
import Logging from '@pkg/utils/logging';
import { getSullaLogger } from '../services/SullaLogger';
import { TurnHopTiming } from '../utils/turnHopTiming';
import { LONG_TOOL_CEILING_MS, RunLivenessClock, type RunToolInFlight } from '../services/RunLivenessClock';
import { CliStallEvidenceRecorder, durableCliStallEvidenceWriter, type CliStallEvidenceWriter } from '../services/CliStallEvidenceRecorder';
import { CliStallRecoveryPolicy } from './CliStallRecoveryPolicy';
import { ConversationLoggerModelCliLifecycleTraceWriter, ModelCliErrorDiagnostics, type ModelCliDiagnosticRun } from './ModelCliErrorDiagnostics';
import { SuspendAwareClockFactory } from '../services/SuspendAwareClock';
import { providerBridgeActivity } from '../../vault-broker/ProviderBridgeActivity';
import { currentAgentContainerRuntime } from '../services/AgentContainerRuntimeRegistry';
import { agentContainerOwnershipGuard } from '../services/AgentContainerOwnership';
import paths from '@pkg/utils/paths';

const log = Logging.background;

// Preserve the established test/import surface while the stream helper lives
// in its own small class.
export { ClaudeAssistantMessageStream };

// Dedicated perf-timing log (~/Library/Logs/sulla-desktop/perf.log). All
// latency instrumentation routes here via the Logging facility (NOT console.log,
// which never lands in a readable file) so timing is greppable in one place.
const perf = Logging.perf;

/**
 * ClaudeCodeService — runs `claude -p` inside the Sulla VM and streams the
 * stream-json NDJSON output back into Sulla's agent loop.
 *
 * Unlike Anthropic/Grok/OpenAI peers, Claude Code already owns its own agent
 * loop, tool execution, and context management inside the CLI process. From
 * Sulla's perspective it behaves as a "one-shot completion" peer: the final
 * text answer is what Sulla consumes; any tool work Claude does happens
 * internally (through the `sulla` CLI + its built-in Bash/Read/Edit).
 *
 * Token strategy — hybrid (first-turn seed + --resume thereafter):
 *   - First turn for a conversation (no cached session id): serialize the
 *     full curated state.messages[] as a transcript so Claude catches up to
 *     wherever Sulla is. The subconscious middleware has already trimmed
 *     this to fit context, so we trust it.
 *   - Subsequent turns: look up the cached session id for this
 *     conversationId and pass --resume <sessionId>. We send ONLY the latest
 *     user message as -p; Claude's own session (and Anthropic's prompt
 *     cache) keeps the prior context warm at ~1/10th the cost.
 *   - Session-lock collisions (another spawn holds the same session): drop
 *     the cached id and retry once with a fresh session (full history).
 *
 * Process lifetime — one `claude -p` per turn:
 *   - The process is spawned when a turn starts and exits when it ends
 *     (stdin is closed at the turn's `result`). Nothing is booted ahead of a
 *     turn and no idle process is kept between turns: each idle process
 *     held ~150 MB of VM memory. Continuity comes from --resume, not from a
 *     live process.
 *   - One exception: if the model left background work running (Bash
 *     run_in_background, Monitor), closing stdin would make the CLI stop it.
 *     That process alone stays up, stdin open, until the work finishes and
 *     the CLI has run its follow-up turn, then exits. The turn itself has
 *     already returned. See holdForBackground in runClaude.
 *
 * OAuth token refresh is the CLI's job. We only pass CLAUDE_CODE_OAUTH_TOKEN
 * (or ANTHROPIC_API_KEY) and stay out of its auth lifecycle.
 */

// Native-tool policy (disallowedToolsFor: base + observer/delegated denylists)
// lives in claudeToolPolicy.ts so tests can assert it without importing this
// service's full dependency graph. Includes the zj21 sub-agent spawn lockdown:
// Task/Agent are disallowed on every spawn — delegation goes through
// `sulla agents/spawn_agent`, whose completions durably wake the parent graph.

/**
 * Ceiling on how long a process is kept alive after its turn because it still
 * owns background tasks (Bash run_in_background, Monitor). Past this the
 * process is stopped, which stops those tasks.
 */
const BACKGROUND_TASK_MAX_HOLD_MS = 4 * 60 * 60_000;

/**
 * Once a held process reports no live background tasks, how long to wait for
 * the CLI to start its follow-up turn before closing stdin anyway.
 */
const BACKGROUND_HOLD_SETTLE_MS = 60_000;

/**
 * MCP/CLI token lifetime for a `claude` process. The token is baked into the
 * process at spawn and revoked when the process exits, so it must outlive a
 * long turn plus a background hold (background tasks still call `sulla`).
 */
const PROC_MCP_SESSION_TTL_MS = BACKGROUND_TASK_MAX_HOLD_MS + 30 * 60_000;

/** Environment policy applied to every Claude Code CLI process Sulla starts. */
const CLAUDE_PROCESS_ENV = {
  CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG: '1',
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
  DISABLE_AUTOUPDATER: '1',
  DISABLE_TELEMETRY: '1',
  DISABLE_ERROR_REPORTING: '1',
} as const;

/**
 * Extra environment for Claude Code launched in the Sulla VM (guest runtime).
 * `sulla-runtime exec` runs as root there, and Claude Code refuses
 * --dangerously-skip-permissions as root ("cannot be used with root/sudo
 * privileges", exit 1 before any output) unless IS_SANDBOX=1 marks the host
 * as a sandbox. The VM is that sandbox. Agent containers run as a normal
 * user and never need it.
 */
export const CLAUDE_GUEST_PROCESS_ENV = {
  IS_SANDBOX: '1',
} as const;

/** Disable Claude Code's separate background memory-consolidation cycle. */
const CLAUDE_AGENT_SETTINGS = JSON.stringify({ autoDreamEnabled: false });

/**
 * How long a turn stays open after `result` waiting for Claude to start the
 * follow-up turn for a steer it hasn't consumed yet (observed: immediate).
 * Past this the steer is handed back to the graph instead.
 */
const STEER_FOLLOWUP_GRACE_MS = 30_000;

/**
 * conversationId → stops the process still held open for that conversation's
 * background tasks. Shared by every ClaudeCodeService instance (one per
 * model/agent override) so the next turn ends the hold whichever instance
 * runs it.
 */
const backgroundHolds = new Map<string, () => Promise<void>>();

/**
 * Grace between SIGTERM and SIGKILL when the next turn stops a held process.
 * Claude exits on SIGTERM almost at once; the KILL pass is the confirmation.
 */
const HANDOFF_STOP_GRACE_MS = 2_000;

/**
 * Upper bound on how long a new turn waits for the held process to be
 * confirmed gone. Normal handoff takes ~2-3 s; the remote kill helper itself
 * times out well inside this, so hitting it means the stop is unconfirmed.
 */
const HANDOFF_STOP_MAX_WAIT_MS = 15_000;

/**
 * After an unconfirmed handoff stop, how many later turns retry the confirmed
 * KILL (failing closed each time it fails) before the conversation moves on.
 */
const HANDOFF_CONFIRM_RETRIES = 3;

/**
 * Per-turn state shared by every recovery attempt of one user turn. Only the
 * turn that actually stopped a held process is a handoff turn; nothing about
 * it outlives the turn, so a later ordinary turn's faults stay the provider's.
 */
interface ClaudeTurnState { handedOff: boolean }

/**
 * Wait for a held process to be fully stopped before its session is resumed:
 * two live CLIs on one session (and a teardown racing the new spawn in the
 * same container) is what failed handoff turns. Bounded, and abortable so an
 * intentional Stop during the handoff ends the turn without a retry. A stop
 * that rejects (remote KILL not confirmed) is `failed`, never `stopped`.
 */
export async function awaitBackgroundHandoff(
  stop: Promise<void>,
  signal?: AbortSignal,
  maxWaitMs = HANDOFF_STOP_MAX_WAIT_MS,
): Promise<'stopped' | 'timed_out' | 'failed'> {
  // Observe the stop first, so it can never reject unhandled.
  const outcome = stop.then(() => 'stopped' as const, () => 'failed' as const);
  if (signal?.aborted) throw handoffAbortError();
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      outcome,
      new Promise<'timed_out'>((resolve) => {
        timer = setTimeout(() => resolve('timed_out'), maxWaitMs);
        timer.unref?.();
      }),
      new Promise<never>((_resolve, reject) => {
        onAbort = () => reject(handoffAbortError());
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
}

function handoffAbortError(): Error {
  const error = new Error('Claude Code run aborted');
  error.name = 'AbortError';
  return error;
}

/**
 * The CLI cannot resume this session: another run holds it, or its transcript is gone (a recreated
 * container home after a restart). Either way the turn must start a fresh session instead of
 * retrying the same dead id until recovery gives up (2026-11-14).
 */
export function resumeSessionUnusable(stderr: string): boolean {
  return /Session ID .* is already in use|No conversation found with session ID/i.test(stderr);
}

export class ClaudeCodeService extends BaseLanguageModel {
  private readonly toolPolicy: ClaudeToolPolicy;
  private readonly agentAwarenessPolicy: AgentAwarenessPolicy;
  private readonly spawnAdmission: ModelCliStartAdmission;
  private readonly transportProvider: () => ProviderExecutionTransport;
  override managesOwnLoop(): boolean {
    return true;
  }

  override supportsContainerTransport(): boolean {
    return true;
  }

  override requiredContainerBinary(): string | null {
    return null;
  }

  // conversationId → Claude session_id — in-memory cache backed by Redis.
  private sessions = new Map<string, string>();
  private readonly usageRecorder = new UsageRecorder(line => perf.log(line), recordAgentThreadTokenUsage);
  private readonly recallDedupe = new RecallDedupe();

  // Routes background-task completions from held CLI processes back into
  // their graph threads. See claudeBackgroundTasks.ts.
  private readonly bgDelivery = new BackgroundCompletionDelivery();

  /**
   * Tracks the hash of the stable <sulla_context> payload (platform rules +
   * high-priority memories) last sent per conversation, so we only re-send it
   * when it actually changes. Without this, every turn stamps a fresh copy
   * into the permanent conversation history — N turns means N copies, each
   * re-billed on every subsequent request.
   */
  private lastStableContextHash = new Map<string, string>();

  private readonly SESSION_KEY_PREFIX = 'claude_code_session:';
  private readonly SESSION_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days
  /**
   * Redis key holding the hash of the stable platform/environment context last
   * stamped into any conversation on this install. Subconscious output is not
   * part of this tier; it travels only in the synthetic assistant message.
   */
  private static readonly STATELESS_CONVERSATION_ID = '__default__';
  private readonly STABLE_CTX_KEY = 'claude_code_stable_ctx_hash';

  /**
   * The durable store is authoritative: container idle teardown or reset drops
   * stored session ids when an ephemeral container home disappears, and this
   * long-lived service must not keep resuming that id from memory. The in-memory
   * copy is only a fallback when the store is unavailable.
   */
  private async getSession(convId: string): Promise<string | undefined> {
    if (convId === ClaudeCodeService.STATELESS_CONVERSATION_ID) return undefined;
    try {
      const stored = await providerSessionStore.get(`${ this.SESSION_KEY_PREFIX }${ convId }`);
      if (stored) this.sessions.set(convId, stored);
      else this.sessions.delete(convId);
      return stored || undefined;
    } catch { /* Durable store unavailable — fall back to this process's copy */ }
    return this.sessions.get(convId);
  }

  private async setSession(convId: string, sessionId: string): Promise<void> {
    if (convId === ClaudeCodeService.STATELESS_CONVERSATION_ID) return;
    this.sessions.set(convId, sessionId);
    try {
      await providerSessionStore.set(`${ this.SESSION_KEY_PREFIX }${ convId }`, sessionId);
    } catch { /* Durable store unavailable — session persists in memory only this run */ }
  }

  private async deleteSession(convId: string): Promise<void> {
    if (convId === ClaudeCodeService.STATELESS_CONVERSATION_ID) return;
    this.sessions.delete(convId);
    this.recallDedupe.reset(convId);
    try {
      await providerSessionStore.delete(`${ this.SESSION_KEY_PREFIX }${ convId }`);
    } catch { /* Durable store unavailable — non-fatal */ }
  }

  /** Resolve Claude auth through the shared precedence/account policy. */
  private async resolveClaudeCreds(
    convId: string,
    state?: BaseThreadState,
    bridgeCorrelation?: ModelCliDiagnosticRun['bridgeCorrelation'],
  ): Promise<{ oauthToken: string; apiKey: string; baseUrl?: string; lease?: ProviderCliBridgeLease }> {
    const resolved = await claudeCredentialResolver.resolve({ execution: true, conversationId: convId, state, bridgeCorrelation });
    try { assertWorkerSubscription(state, 'claude-code', 'claude-code', resolved.accountId ?? '', resolved.kind === 'oauth-capability' ? 'oauth' : 'api-key') } catch (error) { if ('lease' in resolved) { resolved.lease?.revoke(); await resolved.lease?.close().catch(() => {}) } throw error }
    if (resolved.kind === 'none' && resolved.unavailable) {
      throw vaultBrokerFailure('claude-code', resolved.cause);
    }
    const oauthToken = resolved.kind === 'oauth-capability' || resolved.kind === 'oauth-pending'
      ? resolved.oauthToken ?? ''
      : '';
    const apiKey = resolved.kind === 'api-key' ? resolved.apiKey : '';
    firstRunTrace('claude', 'credentials resolved', {
      source: resolved.source, accountId: resolved.accountId, kind: resolved.kind,
      hasOAuth: !!oauthToken, hasApiKey: !!apiKey,
    });
    return {
      oauthToken,
      apiKey,
      baseUrl: 'baseUrl' in resolved ? resolved.baseUrl : undefined,
      lease:   'lease' in resolved ? resolved.lease : undefined,
    };
  }

  /**
   * Build the `sulla-runtime exec` argv that launches `claude -p` in the VM.
   * Input is always stream-json: the prompt is written to stdin as a JSON
   * user message, and steers can be written into the running turn.
   */
  private buildSpawnArgs(p: {
    oauthToken:        string;
    apiKey:            string;
    /** Host broker bridge base URL (container Vault mode); credentials above are then opaque capabilities. */
    baseUrl?:          string;
    existingSession?:  string;
    mcpConfigPath:     string | null;
    toolSessionId?:    string;
    /**
     * Full --disallowedTools value for this spawn's role (disallowedToolsFor):
     * observers lose the native actor toolset (Read/Write/Edit/Bash/…),
     * delegated workers/managers lose detached-work and direct-human tools
     * (Monitor/ScheduleWakeup/SendMessage/Workflow/…). Bash remains available
     * synchronously; run_in_background cannot be denied independently by name.
     */
    disallowedTools:   string;
    scopedSupport:     boolean;
    mcpOnlyTools?:     boolean;
    /**
     * Host path of this spawn's system prompt file (cliSystemPromptFile).
     * Passed as --append-system-prompt-file. The CLI runs in the VM under its
     * own $HOME, so this flag is the only route Sulla's prompt has in. Sulla
     * must never write the host's ~/.claude/CLAUDE.md: it belongs to the user.
     */
    systemPromptPath?: string | null;
    /** VM-side pidfile the launched claude records its PID in. */
    pidFile:           string;
  }): string[] {
    // POSIX single-quote escape. Single-quoted strings are literal in sh, so
    // no backtick/$VAR/! expansion can fire against untrusted text.
    const shq = (s: string) => `'${ s.replace(/'/g, "'\\''") }'`;

    const envAssignments: string[] = [];
    for (const [name, value] of Object.entries({ ...CLAUDE_PROCESS_ENV, ...CLAUDE_GUEST_PROCESS_ENV })) envAssignments.push(`${ name }=${ value }`);
    if (p.toolSessionId) envAssignments.push(`SULLA_TOOL_SESSION=${ shq(p.toolSessionId) }`);
    if (p.oauthToken) envAssignments.push(`CLAUDE_CODE_OAUTH_TOKEN=${ shq(p.oauthToken) }`);
    if (p.apiKey) envAssignments.push(`ANTHROPIC_API_KEY=${ shq(p.apiKey) }`);
    if (p.baseUrl) envAssignments.push(`ANTHROPIC_BASE_URL=${ shq(p.baseUrl) }`);

    const claudeArgs = [
      'claude',
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      // Disable Claude's built-in AskUserQuestion — see runClaude for why it
      // routes through the sulla-native MCP tool instead.
      //
      // Also disable Claude Code's built-in task/todo list (TaskCreate /
      // TaskUpdate / TaskList / TaskGet, and legacy TodoWrite / TodoRead). It
      // is a parallel, ephemeral task surface that disappears with the process.
      // Agents keep durable working task checklists and project notes under
      // Memory/ in Sulla Files (never cluttering Projects/ with bookkeeping).
      // NOTE: TaskOutput / TaskStop are background-process
      // controls (not the to-do list) and stay enabled.
      //
      // Also disable native sub-agent spawning (Task, and its Agent rename).
      // Provider-native sub-agents report completion to this process only, so
      // their finished work dies with it; delegation must go through
      // `sulla agents/spawn_agent`, which durably wakes the parent graph (zj21).
      //
      // Subconscious observers additionally lose the native actor tools
      // (Read/Write/Edit/Bash/…) — see SUBCONSCIOUS_NATIVE_TOOL_DENYLIST.
      // Every acting agent (primary, workers, reviewers) gets the same set.
      '--disallowedTools', p.disallowedTools,
    ];
    claudeArgs.push('--settings', shq(CLAUDE_AGENT_SETTINGS));
    // stream-json input: the prompt is fed as a JSON user message on stdin,
    // and "Send now" messages can be written into a running turn. Replay
    // echoes each stdin message back at the moment Claude consumes it — that's
    // how runClaude knows a steer has been seen.
    claudeArgs.push('--input-format', 'stream-json', '--replay-user-messages');
    if (this.model && this.model !== 'claude-code') claudeArgs.push('--model', shq(this.model));
    if (this.effort) claudeArgs.push('--effort', shq(this.effort));
    if (p.existingSession) claudeArgs.push('--resume', shq(p.existingSession));
    if (p.scopedSupport || p.mcpOnlyTools) claudeArgs.push('--tools', shq(''), '--strict-mcp-config', '--setting-sources', shq(''));
    if (p.mcpConfigPath) claudeArgs.push('--mcp-config', shq(p.mcpConfigPath));
    if (p.systemPromptPath) claudeArgs.push('--append-system-prompt-file', shq(p.systemPromptPath));

    // Claude Code emits newline-delimited JSON, but its stdout is connected
    // to the sulla-runtime/SSH pipe rather than a terminal. Prefer stdbuf when the
    // VM provides it, but never make Claude startup depend on that optional
    // binary: existing installations may not have coreutils installed.
    // A resumed session must have exactly one live process: the launch first
    // stops any other claude still holding it (an orphan from an app restart,
    // or a copy owned elsewhere) so two copies never run the same chat.
    const innerCmd = buildClaudeLaunchCommand(envAssignments, claudeArgs, p.pidFile, p.existingSession);
    return ['exec', '--', 'sh', '-c', innerCmd];
  }

  /** Canonical argv used by container transports; parsing stays in this service. */
  private buildProviderCommand(p: {
    existingSession?:  string;
    mcpConfigPath:     string | null;
    disallowedTools:   string;
    scopedSupport:     boolean;
    mcpOnlyTools?:     boolean;
    systemPromptPath?: string | null;
    environment?:      Readonly<Record<string, string>>;
  }): { executable: string; args: string[]; env?: NodeJS.ProcessEnv } {
    const args = [
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--dangerously-skip-permissions',
      '--disallowedTools', p.disallowedTools,
      '--input-format', 'stream-json', '--replay-user-messages',
    ];
    args.push('--settings', CLAUDE_AGENT_SETTINGS);
    if (this.model && this.model !== 'claude-code') args.push('--model', this.model);
    if (this.effort) args.push('--effort', this.effort);
    if (p.existingSession) args.push('--resume', p.existingSession);
    if (p.scopedSupport || p.mcpOnlyTools) args.push('--tools', '', '--strict-mcp-config', '--setting-sources', '');
    if (p.mcpConfigPath) args.push('--mcp-config', p.mcpConfigPath);
    if (p.systemPromptPath) args.push('--append-system-prompt-file', p.systemPromptPath);

    return { executable: 'claude', args, env: { ...p.environment, ...CLAUDE_PROCESS_ENV } };
  }

  override getContextWindow(): number {
    return 200_000;
  }

  override getModel(): string {
    return this.model || 'claude-code';
  }

  /** Reasoning effort from Preferences → AI models; '' leaves the CLI's own default. */
  private effort = '';
  override getEffort(): string { return this.effort }
  setEffort(effort: string | undefined): void { this.effort = /^[a-z]{2,10}$/.test(effort || '') ? effort! : '' }

  /** The `--model` value this CLI is launched with; '' when the CLI picks its own default. */
  private launchModel(): string {
    return this.model && this.model !== 'claude-code' ? this.model : '';
  }

  override getProviderName(): string {
    return 'Claude Code';
  }

  protected healthCheck(): Promise<boolean> {
    // Credentials presence is deferred until spawn time (see runClaude).
    return Promise.resolve(true);
  }

  constructor(
    toolPolicy = new ClaudeToolPolicy(),
    agentAwarenessPolicy = new AgentAwarenessPolicy(),
    private readonly stallEvidenceWriter: CliStallEvidenceWriter = durableCliStallEvidenceWriter,
    private readonly livenessClocks: SuspendAwareClockFactory = new SuspendAwareClockFactory(),
    private readonly diagnostics = new ModelCliErrorDiagnostics(line => log.warn(line), undefined, undefined, new ConversationLoggerModelCliLifecycleTraceWriter()),
    private readonly transcriptLogger: CliTranscriptLogger = getSullaLogger(),
    startDependencies: {
      spawnAdmission?: ModelCliStartAdmission;
      transportProvider?: () => ProviderExecutionTransport;
    } = {},
  ) {
    super({ id: 'claude-code', model: 'claude-code', baseUrl: 'local-vm' });
    this.toolPolicy = toolPolicy;
    this.agentAwarenessPolicy = agentAwarenessPolicy;
    this.spawnAdmission = startDependencies.spawnAdmission ?? new ModelCliStartAdmission();
    this.transportProvider = startDependencies.transportProvider ?? getProviderExecutionTransport;
  }

  /** Non-streaming chat — buffers the whole response and returns it. */
  protected async sendRawRequest(messages: ChatMessage[], options: any): Promise<any> {
    const turn: ClaudeTurnState = { handedOff: false };
    const diagnostics = this.diagnostics.start('claude-code', options.state);
    let attemptPodId: string | undefined;
    let toolStarted = false;
    const bufferedCallbacks: Partial<StreamCallbacks> = {
      onToolStarted: () => { toolStarted = true },
      onToolEvent:   () => { toolStarted = true },
    };
    return diagnostics.execute(run => runWithCliFaultRecovery('Claude Code', attempt => {
      run.beginAttempt(attempt);
      attemptPodId = undefined;
      return this.runClaude(attempt === 1 ? messages : recoveryMessages(messages), bufferedCallbacks, {
        ...options,
        diagnosticRun: run,
        onVaultPodId: (podId?: string) => { attemptPodId = podId },
      }, false, turn);
    }, {
      signal:   options.signal,
      canRetry: () => !toolStarted,
      podId:    () => attemptPodId,
      maxAttempts: options.disableCliRecovery ? 1 : undefined,
      onRetry:  (error, attempt) => run.retry(error, attempt),
    }));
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
        reportedModel:     raw.reportedModel,
        finish_reason:     FinishReason.Stop,
      },
    };
  }

  /** Streaming path — forwards text_delta chunks to onToken. */
  override async chatStream(
    messages: ChatMessage[],
    callbacks: StreamCallbacks,
    options: {
      signal?:         AbortSignal;
      conversationId?: string;
      profileId?:      string;
      usageEventId?:   string;
      state?:          BaseThreadState | any;
      /** Background-only CLI calls may opt out of internal process recovery. */
      disableCliRecovery?: boolean;
    } = {},
  ): Promise<NormalizedResponse | null> {
    const startTime = performance.now();
    const diagnostics = this.diagnostics.start('claude-code', options.state);

    let toolStarted = false;
    let attemptPodId: string | undefined;
    let streamedText = '';
    let messageStartText = '';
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
    // Persist the reply with the live bubble's paragraph rule: a provider
    // message boundary becomes a paragraph break before the next text.
    // Never inside an open <channel:…> block, though: the persisted block
    // must equal the one routed live, or the final pass re-sends a
    // different (corrupted) body.
    const paragraphs = new StreamSegmentPolicy(() => 'claude-reply-text');
    // Tracks block boundaries only: its no-op onBlock routes nothing (BaseNode's extractor does).
    const channelBlocks = new ChannelTagStreamFilter(() => '');
    const trackingContext = {} as StreamContext;
    let messageStartParagraphs = paragraphs.checkpoint();
    let messageStartChannelBlocks = channelBlocks.checkpoint();
    guardedCallbacks.onModelRequestStart = () => {
      messageStartText = streamedText;
      messageStartParagraphs = paragraphs.checkpoint();
      messageStartChannelBlocks = channelBlocks.checkpoint();
      callbacks.onModelRequestStart?.();
    };
    guardedCallbacks.onStreamReset = () => {
      streamedText = messageStartText;
      paragraphs.restore(messageStartParagraphs);
      channelBlocks.restore(messageStartChannelBlocks);
      callbacks.onStreamReset?.();
    };
    guardedCallbacks.onToken = (token: string) => {
      const paragraphBreak = paragraphs.prefixFor(token, streamedText);
      streamedText += (channelBlocks.holding ? '' : paragraphBreak) + token;
      channelBlocks.processChunk(token, trackingContext);
      callbacks.onToken?.(token);
    };
    guardedCallbacks.onMessageBoundary = () => {
      paragraphs.providerBoundary();
      callbacks.onMessageBoundary?.();
    };
    const turn: ClaudeTurnState = { handedOff: false };
    const result = await diagnostics.execute(run => runWithCliFaultRecovery('Claude Code', attempt => {
      run.beginAttempt(attempt);
      attemptPodId = undefined;
      return this.runClaude(attempt === 1 ? messages : recoveryMessages(messages), guardedCallbacks, {
        ...options,
        diagnosticRun: run,
        onVaultPodId: (podId?: string) => { attemptPodId = podId },
      }, false, turn);
    }, {
      signal:   options.signal,
      canRetry: () => !toolStarted,
      podId:    () => attemptPodId,
      maxAttempts: options.disableCliRecovery ? 1 : undefined,
      onRetry:  (error, attempt) => run.retry(error, attempt),
    }));
    if (streamedText) result.text = streamedText;
    const response: NormalizedResponse = {
      content:  result.text,
      metadata: {
        tokens_used:       usageTokenTotal(result.usage),
        time_spent:        Math.round(performance.now() - startTime),
        prompt_tokens:     Number(result.usage?.input_tokens ?? 0),
        completion_tokens: Number(result.usage?.output_tokens ?? 0),
        model:             this.getModel(),
        reportedModel:     result.reportedModel,
        finish_reason:     FinishReason.Stop,
      },
    };
    await this.recordMeterableTokens(response, options.profileId, options.usageEventId, this.usageEventId(messages, options, this.getModel()));

    return response;
  }

  // ─────────────────────────────────────────────────────────────

  /**
   * Transport a base64 image block into the provider's guest-owned staging
   * area so the Read tool can open it. Returns the provider-visible path.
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
    } catch (err) {
      log.error('[ClaudeCodeService] Failed to save image attachment:', err);
      return null;
    }
  }

  /**
   * Extract the latest turn for a resumed session. A dedicated synthetic
   * assistant context message may immediately precede the user message; it
   * must be replayed because Claude's stored session does not contain this
   * turn's newly generated subconscious context.
   *
   * Image blocks are saved to disk and their paths injected into the text
   * so the Claude Code agent can read them with the Read tool.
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
   * only when seeding a fresh Claude session (no existing session id).
   * tool_use / tool_result blocks render inline so Claude can follow prior
   * tool traces. System-role messages are INTENTIONALLY excluded — they
   * are the caller-built system prompt and go to --append-system-prompt-file
   * instead, so Claude doesn't receive them twice.
   */
  private serializeFullTranscript(messages: ChatMessage[]): string {
    const blockToText = (b: any): string => {
      if (typeof b === 'string') return b;
      if (!b || typeof b !== 'object') return '';
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'tool_use') {
        const name = b.name ?? 'tool';
        const input = b.input ? JSON.stringify(b.input) : '';
        return `[tool_use ${ name }${ input ? ` ${ input }` : '' }]`;
      }
      if (b.type === 'tool_result') {
        if (typeof b.content === 'string') return `[tool_result] ${ b.content }`;
        if (Array.isArray(b.content)) return `[tool_result] ${ b.content.map(blockToText).filter(Boolean).join('\n') }`;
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
      if (m.role === 'system') continue; // handled via --append-system-prompt-file
      const text = msgToText(m).trim();
      if (!text) continue;
      lines.push(`${ labelFor(m.role) }: ${ text }`);
    }
    return lines.join('\n\n');
  }

  /**
   * Build a <sulla_context> prefix for the outgoing user message.
   *
   * Stable context (platform rules + environment) is sent on the first turn
   * of a session and again ONLY when its content changes. Each send becomes
   * permanent conversation history, so repeating it verbatim every turn
   * multiplies token cost with zero information gain.
   *
   * Memory and recall do not travel here. They arrive as the synthetic
   * assistant context message that precedes the user message, which
   * extractLatestUserMessage replays on resumed (--resume) turns.
   */
  private async buildUserMessageContextPrefix(
    state: BaseThreadState | undefined,
    opts: { convId: string; isNewSession: boolean },
  ): Promise<string> {
    if (this.toolPolicy.isMcpOnlyTools(state?.metadata)) return '';
    const stableParts: string[] = [];
    const agentNetworkDirective = this.agentAwarenessPolicy.agentNetworkDirective(state?.metadata);
    const agentBackgroundWorkDirective = this.agentAwarenessPolicy.agentBackgroundWorkDirective(state?.metadata);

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
${ agentBackgroundWorkDirective }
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

    const parts: string[] = [];

    // Decide whether to stamp the stable tier into this message.
    //
    // The stable tier is redundant with the byte-stable system prompt's
    // platform rules. It only needs to ride the message
    // when its content has CHANGED since a conversation last saw it — repeating
    // it verbatim otherwise just multiplies token cost in the permanent history.
    //
    //   - Resumed session: compare against the per-conversation hash we recorded
    //     earlier this session. Unchanged → skip (existing dedup). Changed →
    //     re-send, because a resumed session never re-receives the system prompt.
    //   - Fresh session (new convId, empty per-conv hash): the system prompt has
    //     already delivered the platform rules, so seed this
    //     conversation's baseline from the install-global hash instead of
    //     force-sending. Only send if the global hash is missing/stale (first
    //     call, Redis down, or the content genuinely changed) — a safe fallback.
    const stableText = stableParts.join('\n\n');
    const stableHash = crypto.createHash('sha1').update(stableText).digest('hex');

    let lastHash = this.lastStableContextHash.get(opts.convId);
    if (lastHash === undefined && opts.isNewSession) {
      try {
        lastHash = (await redisClient.get(this.STABLE_CTX_KEY)) ?? undefined;
      } catch { /* Redis unavailable → lastHash stays undefined → we send (safe) */ }
    }
    if (lastHash !== stableHash) {
      parts.push(stableText);
    }
    this.lastStableContextHash.set(opts.convId, stableHash);
    // Keep the install-global "current stable hash" fresh so subsequent new
    // sessions can dedup against it.
    try {
      await redisClient.set(this.STABLE_CTX_KEY, stableHash, this.SESSION_TTL_SECONDS);
    } catch { /* Redis unavailable — non-fatal, we simply re-send next new session */ }

    if (parts.length === 0) return '';
    return `<sulla_context>\n${ parts.join('\n\n') }\n</sulla_context>`;
  }

  /**
   * Spawn claude -p in the VM, stream text_delta chunks to the callback,
   * return the final text.
   *
   * @param retryWithoutSession — internal flag for the session-lock retry
   *   path; do not pass from callers.
   * @param turn — state shared by every recovery attempt of this user turn.
   */
  private async runClaude(
    messages: ChatMessage[],
    callbacks: Partial<StreamCallbacks>,
    options: {
      signal?: AbortSignal;
      conversationId?: string;
      state?: BaseThreadState;
      diagnosticRun?: ModelCliDiagnosticRun;
      onVaultPodId?: (podId?: string) => void;
    },
    retryWithoutSession = false,
    turn: ClaudeTurnState = { handedOff: false },
  ): Promise<{ text: string; usage?: any; reportedModel?: string }> {
    TurnHopTiming.mark(options.state, 'onActivity.Preparing your turn');
    TurnHopTiming.emitProviderStart(options.state, 'claude', messages.length);
    const runPhaseStart = Date.now();
    const runPhaseMarks: Record<string, number> = {};
    let lastSetupMark = runPhaseStart;
    const markPhase = (name: string) => { const now = Date.now(); runPhaseMarks[name] = now - lastSetupMark; lastSetupMark = now };
    const convId = options.conversationId ?? ClaudeCodeService.STATELESS_CONVERSATION_ID;
    // Signal immediately, before credential/config/file setup starts.
    try { callbacks.onActivity?.('Preparing your turn…', 'status') } catch { /* renderer unavailable */ }
    // A process still held open for this conversation's background tasks
    // ends here: the new turn's `--resume` must be the only live copy of the
    // session. Wait until it is really gone; firing the stop and spawning at
    // once raced the teardown against the new process on the same session.
    const heldStop = backgroundHolds.get(convId);
    if (heldStop) {
      turn.handedOff = true;
      try { callbacks.onActivity?.('Wrapping up the previous background task…', 'status') } catch { /* renderer unavailable */ }
      const handoff = await awaitBackgroundHandoff(heldStop(), options.signal);
      if (handoff !== 'stopped') {
        // The old CLI may still be alive on this session: resuming it now
        // would run two copies of one session. Sulla's fault, never Claude's,
        // and not a CLI fault, so recovery does not retry into the same race.
        log.warn(`[ClaudeCodeService] held proc for convId=${ convId } not confirmed stopped (${ handoff }); not resuming its session`);
        throw new CliHandoffFailure('transport', new Error(`held process stop ${ handoff }`));
      }
    }
    // Faults in a turn that had to stop a held process are Sulla's, not Claude's.
    const handoffFault = <E extends Error>(error: E): E => turn.handedOff && isCliFault(error) ? markSullaInternalFault(error) : error;
    const existingSession = retryWithoutSession ? undefined : await this.getSession(convId);
    markPhase('session');
    agentContainerOwnershipGuard.assertOwns(options.state, currentAgentContainerRuntime());
    const transport = this.transportProvider();
    const mcpOnlyTools = this.toolPolicy.isMcpOnlyTools(options.state?.metadata);
    if (mcpOnlyTools && transport.runtime === 'guest') {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    const initialTransportContext = await transport.context({
      provider:          'claude-code',
      model:             this.launchModel(),
      conversationId:    convId,
      state:             options.state,
      providerSessionId: existingSession,
    });
    if (mcpOnlyTools && initialTransportContext.runtime === 'guest') {
      throw new InfrastructureFailure('Subconscious writer CLI execution requires an isolated non-root container; VM guest fallback is forbidden.');
    }
    requireBrokeredContainerAuth(initialTransportContext);
    markPhase('initialContext');
    const attachmentRefs: ProviderFileRef[] = [];

    // Prompt strategy:
    //   - existingSession → send only the latest user message (Claude has the
    //     rest via --resume + prompt cache)
    //   - no session    → seed Claude with the full curated transcript
    if (!existingSession) this.recallDedupe.reset(convId);
    const extractedPrompt = existingSession
      ? await stageImagePaths(
        stage => this.extractLatestUserMessage(messages, stage, text => this.recallDedupe.dedupe(convId, existingSession, text)),
        b => this.saveImageAttachment(b, initialTransportContext, attachmentRefs),
      )
      : this.serializeFullTranscript(messages);
    if (existingSession) perf.log(`[RecallDedupe] convId=${ convId } beforeChars=${ this.extractLatestUserMessage(messages).length } afterChars=${ extractedPrompt.length }`);

    if (!extractedPrompt.trim()) {
      const roles = messages.map(m => m.role).join(',');
      throw new Error(`Claude Code got no extractable prompt from ${ messages.length } messages (roles=${ roles })`);
    }
    const preparedWorkerPrompt = await prepareWorkerTurnPrompt(options.state, extractedPrompt);
    const basePrompt = preparedWorkerPrompt.prompt;

    // Prepend Sulla context to the outgoing user message. Recall context
    // travels every turn; the stable tier (platform rules + memories) is only
    // re-sent when new to the session or changed — see
    // buildUserMessageContextPrefix.
    const contextPrefix = await this.buildUserMessageContextPrefix(options.state, {
      convId,
      isNewSession: !existingSession,
    });
    // Background completions that could not wake the graph (thread stayed
    // busy, no wake target, or the wake failed) ride along with this turn so
    // the model still learns about them.
    const heldNotices = this.bgDelivery.takePending(convId);
    const bgPreamble = heldNotices.length ? formatBackgroundNotices(heldNotices) : '';
    const prompt = [contextPrefix, bgPreamble, basePrompt].filter(Boolean).join('\n\n');
    const taskMetadata = options.state?.metadata;
    const task = (taskMetadata && 'modelDecisionTask' in taskMetadata ? taskMetadata.modelDecisionTask : undefined) as { jobId?: string; taskIndex?: number; threadId?: string } | undefined;
    const transcriptRecorder = new CliTranscriptRecorder(this.transcriptLogger,
      options.conversationId ?? options.state?.metadata?.conversationId ?? options.state?.metadata?.threadId ?? convId, {
        provider: 'claude-code',
        model: this.launchModel(),
        cliSessionId: existingSession,
        jobId: task?.jobId,
        taskIndex: task?.taskIndex,
        agentId: resolveAgentIdentity(options.state?.metadata ?? {} as any),
      });
    const stallEvidence = new CliStallEvidenceRecorder(this.stallEvidenceWriter, {
      provider: 'claude-code', jobId: task?.jobId, taskIndex: task?.taskIndex, threadId: task?.threadId ?? convId,
    });
    markPhase('prompt');

    // The Sulla runtime only exists on macOS; container transports do not depend on it.
    if (transport.runtime === 'guest' && process.platform === 'win32') {
      throw new Error('Claude Code execution requires the Sulla VM, which is not available on Windows yet. This feature currently supports macOS only.');
    }

    const runtimePath = paths.sullaRuntime;

    // Mint an MCP session bound to the calling graph state, if we have one AND
    // the in-process MCP server is listening. Lifetime: revoked + config
    // deleted when the process is done (turn end, or end of a background hold).
    let mcpSession: RegisteredSession | null = null;
    let mcpSessionPersistent = false;
    let mcpConfigPath: string | null = null;
    let mcpConfigFile: ProviderFileRef | null = null;
    if (options.state) {
      try {
        const host = getMCPServerHost();
        if (host.running) {
          if (transport.runtime === 'container' && typeof host.acquireContainerSession === 'function') {
            const acquired = host.acquireContainerSession(options.state, PROC_MCP_SESSION_TTL_MS);
            mcpSession = acquired.session;
            mcpSessionPersistent = acquired.persistent;
          } else {
            mcpSession = host.registerSession(options.state, PROC_MCP_SESSION_TTL_MS);
          }
          if (transport.runtime === 'guest') {
            mcpConfigFile = await this.writeMcpConfig(mcpSession, initialTransportContext);
            mcpConfigPath = mcpConfigFile.path;
          }
          log.log(`[ClaudeCodeService] MCP session ${ mcpSessionPersistent ? 'bound' : 'minted' } — config=${ mcpConfigPath ?? '(transport-owned)' } url=${ mcpSession.url }`);
        }
      } catch (err) {
        log.log(`[ClaudeCodeService] MCP session setup failed, continuing without sulla-native tools: ${ (err as Error)?.message ?? err }`);
      }
    }

    if (mcpSession?.prepareCliLease) {
      try { await mcpSession.prepareCliLease(); } catch (error) { mcpSession.revoke(); throw error; }
    }
    const transportContext = mcpSession
      ? await transport.context({
        provider:          'claude-code',
        model:             this.launchModel(),
        conversationId:    convId,
        state:             options.state,
        providerSessionId: existingSession,
        toolSessionId:     mcpSession.id,
      })
      : initialTransportContext;
    markPhase('toolContext');
    const providerConfig = requireBrokeredContainerAuth(transportContext);
    const { oauthToken, apiKey, baseUrl, lease: authLease } = transportContext.runtime === 'guest'
      ? await this.resolveClaudeCreds(convId, options.state, options.diagnosticRun?.bridgeCorrelation)
      : { oauthToken: '', apiKey: '', baseUrl: undefined, lease: undefined };
    const providerBridgePodId = currentAgentContainerRuntime()?.podId ?? authLease?.podId;
    options.onVaultPodId?.(providerBridgePodId);
    markPhase('auth');
    log.log(`[ClaudeCodeService] runClaude: messages=${ messages.length } promptLen=${ prompt.length } conversationId=${ convId } session=${ existingSession ?? '(new)' } hasOAuth=${ !!oauthToken } hasApiKey=${ !!apiKey }`);
    if (transportContext.runtime === 'guest' && !oauthToken && !apiKey) {
      releaseLease(authLease);
      throw new Error('No Claude credentials configured. Sign in via Integrations → Claude Code.');
    }
    const toolConfig = mcpSession && transportContext.runtime === 'container'
      ? requireContainerToolConfig(transportContext)
      : undefined;
    if (mcpSession && transportContext.runtime === 'container') {
      mcpConfigPath = toolConfig?.claudeConfigPath ?? null;
      if (!mcpConfigPath) throw new Error('Container Claude execution requires an opaque broker MCP config');
    }

    // The prompt is fed via stdin (see below), NOT as an argv element. A large
    // transcript embedded in the command line overflows sulla-runtime's SSH
    // multiplexing channel and the spawn dies with "mux_client_request_session:
    // write packet: Broken pipe", bricking any sufficiently long conversation.
    // Build the launch argv. `exec` replaces the inner sh with claude so there's
    // no shell layer between the SSH session and the CLI. The prompt is
    // delivered as a stream-json line on stdin (see below).
    // Observer runs (subconscious writers/recalls/summarizer/digester) lose the
    // native actor tools so they can only observe + write memory, never act on
    // the host. Keyed off the resolved model slot (isObserverSpawn), NOT bare
    // isSubAgent — workflow-node agents are sub-agents stamped 'primary' and
    // must keep Bash/Read to do their work. Those workers instead lose the
    // detached-work tools, since nothing they arm can reach them after return.
    const scopedSupport = this.toolPolicy.isSupportSession(options.state?.metadata);
    const disallowedTools = this.toolPolicy.disallowedToolsFor(options.state?.metadata as any);
    // The caller-built system prompt (primary chat, observer, trainer…),
    // falling back to the full Sulla prompt for callers that bypass BaseNode.
    const systemPromptContents = new SupportSessionPolicy().appendSupportContext(
      systemPromptFromMessages(messages) || await this.fallbackSystemPrompt(options.state),
      options.state?.metadata?.supportContext,
    );
    const systemPromptFile: ProviderFileRef = await transport.files.write({
      context:       transportContext,
      purpose:       'system-prompt',
      suggestedName: `claude-system-${ crypto.randomUUID() }.md`,
      data:          systemPromptContents,
    });
    const systemPromptPath = systemPromptFile.path;
    markPhase('systemPromptFile');
    const pidFile = newRemotePidFile();
    const args = this.buildSpawnArgs({ oauthToken, apiKey, baseUrl, existingSession, mcpConfigPath, toolSessionId: mcpSession?.id, disallowedTools, scopedSupport, mcpOnlyTools, systemPromptPath, pidFile });
    const providerCommand = this.buildProviderCommand({
      existingSession,
      mcpConfigPath,
      disallowedTools,
      scopedSupport,
      mcpOnlyTools,
      systemPromptPath,
      environment: { ...providerConfig?.environment, ...toolConfig?.environment },
    });

    const cleanupMcp = (revokePersistent = false) => {
      for (const ref of attachmentRefs.splice(0)) ref.dispose();
      if (mcpSession) {
        if (!mcpSessionPersistent || revokePersistent) {
          try { mcpSession.revoke() } catch { /* ignore */ }
        }
        mcpSession = null;
      }
      mcpConfigFile?.dispose();
      mcpConfigFile = null;
      mcpConfigPath = null;
    };

    if (options.signal?.aborted) {
      cleanupMcp(true);
      releaseLease(authLease);
      systemPromptFile.dispose();
      const error = new Error('Claude Code run aborted');
      error.name = 'AbortError';
      throw error;
    }

    const setupDoneAt = Date.now();
    const spawnPriority = options.state?.metadata?.isSubAgent === false && messages.at(-1)?.metadata?.source === 'user'
      ? 'human' : 'automatic';
    let processSpawnedAt = 0;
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
      }), (_process, startedAtMs) => { processSpawnedAt = startedAtMs }, options.state);
    } catch (error) {
      cleanupMcp(true);
      releaseLease(authLease);
      systemPromptFile.dispose();
      throw handoffFault(error as Error);
    }
    proc.once('exit', () => systemPromptFile.dispose());
    bindLeaseToProcess(proc, authLease);

    // Background-task tracking for this process (see claudeBackgroundTasks.ts).
    // Completions that land after the turn has returned are delivered to the
    // graph thread that owns the conversation.
    const wakeTarget = wakeTargetFromState(options.state);
    const bgTracker = new ClaudeBackgroundTaskTracker((notices) => {
      log.log(`[ClaudeCodeService] ${ notices.length } background completion(s) for convId=${ convId } — delivering to graph`);
      this.bgDelivery.deliver(convId, wakeTarget, notices);
    });

    // Declared at method scope so the `finally` block below can read it: set
    // true while the process outlives its turn for background tasks, which
    // tells finally to leave MCP cleanup to the end of that hold.
    let holding = false;
    // Provider-native Agent/Task calls become rows in the activity chart, settled when this turn ends.
    const nativeSubagents = new NativeSubagentTurnTracker(NativeSubagentActivity.shared, new NativeSubagentToolClassifier(),
      'claude-code', task?.threadId ?? options.state?.metadata?.threadId ?? options.conversationId, undefined,
      toolName => !isClaudeToolDeniedOnEverySpawn(toolName));

    try {
      return await nativeSubagents.run(options.signal, new Promise<{ text: string; usage?: any; reportedModel?: string }>((resolve, reject) => {
        // Feed the prompt through stdin instead of the command line. sulla-runtime's
        // SSH mux caps how large a session-request (command line) can be; a long
        // transcript blows past it. stdin is a plain data channel with no such
        // limit. Guard against EPIPE in case claude exits before we finish.
        const onStdinError = () => { /* EPIPE — claude already gone, non-fatal */ };
        proc.stdin.on('error', onStdinError);
        // stream-json input: deliver the prompt as one user message. stdin stays
        // open until the turn completes so steers can still be written (see
        // completeTurn); closing it then lets claude exit.
        try {
          const stdinPayload = `${ JSON.stringify({ type: 'user', message: { role: 'user', content: prompt } }) }\n`;
          proc.stdin.write(stdinPayload);
          transcriptRecorder.recordPrompt(stdinPayload, prompt, systemPromptContents);
        } catch { /* stdin already closed */ }

        // Heartbeat ticker — keeps the renderer (and routine canvas) informed
        // during the 60–120s cold-start gap between spawn and the first
        // Anthropic token. Without this the UI looks dead. Cleared on first
        // real stream event (token, tool_use, thinking) or close/error/abort.
        let heartbeatTimer: NodeJS.Timeout | null = null;
        const heartbeatStart = Date.now();
        const directActivity = (msg: string) => {
          if (!msg) return;
          try { callbacks.onActivity?.(msg, 'status') } catch { /* ignore */ }
        };
        const stopHeartbeat = () => {
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
        };

        const onSpawned = () => {
          options.diagnosticRun?.processStarted();
          directActivity('Booting isolated environment…');
          let tick = 0;
          heartbeatTimer = setInterval(() => {
            tick += 1;
            const elapsed = Math.round((Date.now() - heartbeatStart) / 1000);
          // Don't emit transient status messages as separate thinking bubbles
          // Tool activities and model thinking will provide feedback
          }, 3000);

          liveness.start();
          stallEvidence.event('spawn');
          stallTimer = setInterval(() => {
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
            void stallEvidence.recordRunStallWithin({ child: proc, stderr: stderrBuffer, promptLength: prompt.length, liveness, messages })
              .then(status => {
                if (status === 'failed' || status === 'timed_out') log.warn(`[ClaudeCodeService] CLI stall evidence was not persisted before teardown (${ status })`);
              })
              .finally(() => {
                cleanupMcp(true);
                log.warn(`[ClaudeCodeService] Stall watchdog: no stream activity for ${ Math.round(silentMs / 1000) }s — killing claude (convId=${ convId })`);
                killSpawn();
                scheduleForcedSettlement(() => stallRecoveryPolicy.createFault(stallMessage(), liveness.toolsInFlight, unresolvedTool));
              })
              .catch(error => log.error('[ClaudeCodeService] Stall teardown failed:', error));
          }, STALL_CHECK_MS);
        };

        let stdoutBuffer = '';
        let stderrBuffer = '';
        let textCollected = '';
        const assistantMessages = new ClaudeAssistantMessageStream(callbacks);
        // A tool call ran since the last text block; the next text block is a new paragraph.
        let toolSinceText = false;
        let postToolParagraphPending = false;
        let postToolParagraphBuffer = '';
        let currentMessageStartText = '';
        let currentMessageStartToolSinceText = false;
        let currentMessageStartParagraphPending = false;
        let currentMessageStartParagraphBuffer = '';
        let currentMessageCanRetry = false;
        let capturedSessionId: string | undefined = existingSession;
        let lastUsage: any;
        let initModel: string | undefined;
        let reportedModel: string | undefined;
        let errored = false;
        let errorMessage = '';
        let sessionInUse = false;
        let sawTerminalResult = false;
        let settled = false;   // guards resolve/reject across the result-vs-close paths
        let terminationPromise: Promise<void> | null = null;
        const persistSession = async(): Promise<Error | null> => {
          if (!capturedSessionId) return null;
          try {
            await this.setSession(convId, capturedSessionId);
            return null;
          } catch (error) {
            return new CliFaultError('transport', 'Claude Code session state could not be persisted safely.', error, false);
          }
        };
        const scheduleForcedSettlement = (makeError: () => Error) => {
          const barrier = terminationPromise;
          if (!barrier) return;
          barrier.then(async() => {
            if (settled) return;
            settled = true;
            stopHeartbeat();
            stopStallWatchdog();
            closeSteering();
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
            stopHeartbeat();
            stopStallWatchdog();
            closeSteering();
            options.signal?.removeEventListener('abort', onAbort);
            const persistenceError = await persistSession();
            cleanupMcp(true);
            reject(options.signal?.aborted ? makeError() : (persistenceError ?? error));
          }).catch(() => {});
        };
        // stream-json input only: set once the replay echo of THIS turn's prompt
        // arrives. A `result` before that belongs to a turn the CLI ran on its
        // own — e.g. on --resume it injects "background command didn't finish
        // before the previous session ended" for tasks the killed process left
        // behind and answers it ("No response requested.") BEFORE reading our
        // prompt. Settling on that result failed the turn as "claude produced
        // no output" while the CLI went on to answer the real prompt unseen.
        let promptConsumed = false;
        let textDeltaCount = 0;
        let firstTextDeltaAt = 0;

        const countLineBreaks = (text: string): number => (text.match(/\r?\n/g) ?? []).length;
        const appendAssistantText = (text: string): void => {
          if (!text) return;
          let token = text;
          if (postToolParagraphPending) {
            const candidate = postToolParagraphBuffer + token;
            const contentOffset = candidate.search(/\S/);
            if (contentOffset < 0) {
              postToolParagraphBuffer = candidate;
              if (countLineBreaks(candidate) >= 2) {
                textCollected += candidate;
                try { callbacks.onToken?.(candidate) } catch { /* ignore */ }
                postToolParagraphBuffer = '';
                postToolParagraphPending = false;
              }
              return;
            }

            const leading = candidate.slice(0, contentOffset);
            const trailing = textCollected.match(/(?:\r?\n[ \t]*)+$/)?.[0] ?? '';
            const missingLineBreaks = Math.max(0, 2 - Math.min(2, countLineBreaks(trailing) + countLineBreaks(leading)));
            token = `${ '\n'.repeat(missingLineBreaks) }${ candidate }`;
            postToolParagraphBuffer = '';
            postToolParagraphPending = false;
          }
          textCollected += token;
          try { callbacks.onToken?.(token) } catch { /* ignore */ }
        };
        const flushPostToolParagraphBuffer = (): void => {
          if (!postToolParagraphPending || !postToolParagraphBuffer) return;
          const trailing = textCollected.match(/(?:\r?\n[ \t]*)+$/)?.[0] ?? '';
          const missingLineBreaks = Math.max(0, 2 - Math.min(2, countLineBreaks(trailing) + countLineBreaks(postToolParagraphBuffer)));
          const token = `${ '\n'.repeat(missingLineBreaks) }${ postToolParagraphBuffer }`;
          textCollected += token;
          try { callbacks.onToken?.(token) } catch { /* ignore */ }
          postToolParagraphPending = false;
          postToolParagraphBuffer = '';
        };

        // ── Perf: per-tool execution timing inside the claude CLI ──────────
        // The tool-use loop (Grep/Glob/Read/Bash/etc.) runs INSIDE the spawned
        // CLI, so the only way to measure how long each tool actually takes is
        // to time the gap between a tool_use block's input completing and its
        // matching tool_result arriving. Keyed by the tool_use id so parallel
        // tool calls are timed independently.
        let unresolvedTool = false;
        // Tool starts and results also drive the run's liveness clock, so a
        // tool still running counts as activity for the stall detector.
        const toolEvents = new ClaudeToolEventTracker({
          onToolStarted: (event) => {
            liveness.toolStarted(event.toolUseId, event.toolName);
            nativeSubagents.onStart(event.toolUseId, event.toolName, event.input);
            callbacks.onToolStarted?.(event);
            // A tool is now running: a system input held back while Claude
            // was writing can be folded in at this tool's boundary.
            reofferPendingSteers(options.state);
          },
          onToolEvent: (event) => {
            liveness.toolFinished(event.toolUseId);
            nativeSubagents.onEnd(event.toolUseId, event.isError === true);
            callbacks.onToolEvent?.(event);
          },
        }, Date.now);
        let firstTokenAt = 0;
        const runStartedAt = Date.now();
        let spawnedAt = processSpawnedAt;
        let initAt = 0;
        let firstStreamAt = 0;
        let firstContentAt = 0;
        let phaseLogged = false;
        const logRunPhase = () => {
          if (phaseLogged) return;
          phaseLogged = true;
          const d = (a: number, b: number) => a && b ? b - a : -1;
          const setupParts = Object.entries(runPhaseMarks).map(([key, ms]) => `${ key }Ms=${ ms }`).join(' ');
          perf.log(`[RunPhase] provider=claude-code convId=${ convId } setupMs=${ setupDoneAt - runPhaseStart } ${ setupParts } spawnMs=${ d(setupDoneAt, spawnedAt) } initMs=${ d(spawnedAt, initAt) } firstStreamMs=${ d(initAt || spawnedAt, firstStreamAt) } firstContentMs=${ d(firstStreamAt || initAt || spawnedAt, firstContentAt) } firstTextMs=${ d(firstContentAt || firstStreamAt || initAt || spawnedAt, firstTokenAt) } totalToTextMs=${ d(runPhaseStart, firstTokenAt) }`);
        };
        // Kill THIS run's claude process inside the VM. Without a TTY, SSH
        // signal propagation isn't guaranteed — fire a follow-up kill so an
        // orphaned claude doesn't keep burning tokens after the user hits stop.
        // Targeted by pidfile, never `pkill -f 'claude -p'`: that also killed
        // every concurrent run (other agents, and the run a steering/queued
        // message had just started), which died as "returned no output".
        const killRemoteClaude = async(sig: 'TERM' | 'KILL', confirm = false) => {
          try {
            await transport.terminate({
              context: transportContext, process: proc, signal: sig, remotePidFile: pidFile, confirm,
            });
          } catch (err) {
            log.log(`[ClaudeCodeService] Remote kill failed: ${ (err as Error)?.message ?? err }`);
            throw err;
          }
        };

        // Kill the spawn on both sides of the SSH boundary:
        //   1) SIGTERM the host-side sulla-runtime process — closes the SSH-style
        //      session; with `exec` in the inner shell (see above) the remote
        //      claude usually receives SIGHUP and dies.
        //   2) targeted kill inside the VM (see killRemoteClaude).
        //   3) Escalate to SIGKILL after a grace period — a sulla-runtime wedged in
        //      the SSH mux can ignore SIGTERM entirely, which is exactly the
        //      state that strands a hung run.
        const killSpawn = (graceMs?: number) => {
          terminationPromise ??= terminateCliChild(proc, killRemoteClaude, graceMs);
          return terminationPromise;
        };

        // ── Stall watchdog ──────────────────────────────────────────────
        // A claude process whose upstream connection dies mid-run can sit
        // silent forever (observed: 7.7h), and wedged spawns block later ones
        // from even delivering their prompt — the whole backend goes dark.
        // Watchdog scope is THIS CLI child process only, never agent-level
        // execution: recall agents and long runs are unbounded by design.
        // Liveness is the whole loop (Jonathon, 2026-11-24): any stdout/stderr
        // byte (stream-json events, thinking and text deltas), a steer, a
        // tool_use starting, a tool_result arriving, and any tool_use still
        // pending. A pending tool holds the run alive up to
        // LONG_TOOL_CEILING_MS; past that it is reported as a hung tool.
        const STALL_TIMEOUT_MS = 15 * 60 * 1_000;
        const STALL_CHECK_MS = 30 * 1_000;
        const liveness = new RunLivenessClock(STALL_TIMEOUT_MS, LONG_TOOL_CEILING_MS, undefined, undefined, this.livenessClocks.create());
        const stallRecoveryPolicy = new CliStallRecoveryPolicy();
        const unsubscribeProviderRetry = providerBridgeActivity.subscribeRetryStatus(
          providerBridgePodId,
          event => {
            stallEvidence.providerRetry(event.status);
          },
        );
        const unsubscribeProviderDiagnosticEvidence = providerBridgeActivity.subscribeRetryDiagnosticEvidence(
          providerBridgePodId,
          event => options.diagnosticRun?.observeBridgeProviderEvidence({
            status: event.status,
            code: event.diagnosticCode,
            retryAfterSeconds: event.retryAfterSeconds,
            resetAfterSeconds: event.resetAfterSeconds,
          }, event.runId),
        );
        let hungTool: RunToolInFlight | undefined;
        const hungToolMessage = () => hungTool
          ? `Claude Code ${ liveness.describeHungTool(hungTool) }, with no other activity. Recovery was not attempted because replay could duplicate side effects.`
          : 'Claude Code stopped reporting activity while a tool was unresolved. Recovery was not attempted because replay could duplicate side effects.';
        const stallMessage = () => stallEvidence.withEvidencePointer(unresolvedTool
          ? hungToolMessage()
          : `Claude Code stalled — no stream activity for ${ Math.round(STALL_TIMEOUT_MS / 60_000) } minutes, so the run was terminated.`);
        let stalled = false;
        let stallTimer: NodeJS.Timeout | null = null;
        const stopStallWatchdog = () => {
          if (stallTimer) { clearInterval(stallTimer); stallTimer = null; }
          unsubscribeProviderRetry();
          unsubscribeProviderDiagnosticEvidence();
        };

        const onAbort = () => {
          stopHeartbeat();
          stopStallWatchdog();
          closeSteering();
          cleanupMcp(true);
          killSpawn();
          scheduleForcedSettlement(() => {
            const error = new Error('Claude Code run aborted');
            error.name = 'AbortError';
            return error;
          });
        };

        // Admission resolves only after the process has spawned, so handle the
        // spawn boundary here rather than subscribing after that event passed.
        onSpawned();

        /**
       * Summarise a tool_use block for the activity line. The structured
       * tool event separately carries the complete input and result.
       */
        const activityForToolUse = (name: string, input: any): string => {
          if (!input || typeof input !== 'object') return `Using ${ name }`;
          switch (name) {
          case 'Bash':
            if (typeof input.command === 'string') return `$ ${ input.command }`;
            return 'Running a shell command';
          case 'Read':
            if (typeof input.file_path === 'string') return `Reading ${ input.file_path }`;
            return 'Reading a file';
          case 'Edit':
          case 'Write':
            if (typeof input.file_path === 'string') return `${ name === 'Write' ? 'Writing' : 'Editing' } ${ input.file_path }`;
            return `${ name === 'Write' ? 'Writing' : 'Editing' } a file`;
          case 'Glob':
            if (typeof input.pattern === 'string') return `Searching for ${ input.pattern }`;
            return 'Searching files';
          case 'Grep':
            if (typeof input.pattern === 'string') return `Grepping ${ input.pattern }`;
            return 'Grepping';
          case 'WebFetch':
          case 'WebSearch':
            if (typeof input.url === 'string') return `Fetching ${ input.url }`;
            if (typeof input.query === 'string') return `Searching web: ${ input.query }`;
            return `${ name } request`;
          case 'Task':
            if (typeof input.description === 'string') return `Task: ${ input.description }`;
            return 'Spawning sub-task';
          case 'AskUserQuestion':
          case 'mcp__sulla-native__ask_user_question':
          // The MCP twin emits its own interactive card via the WS bus; this
          // is just the heartbeat line shown while the user is deciding.
            return 'Asking you a question…';
          default:
            return `Using ${ name }`;
          }
        };

        // Claude's native AskUserQuestion is disallowed on the CLI so it routes
        // to the sulla-native MCP tool instead. If a native call ever slips
        // through (CLI version change, flag ignored), log it loudly — the
        // question would otherwise vanish into a headless no-op.
        const noteIfNativeAsk = (name: string) => {
          if (name === 'AskUserQuestion') {
            log.warn('[ClaudeCodeService] native AskUserQuestion tool_use detected despite --disallowedTools — it will NOT round-trip. Claude should be using mcp__sulla-native__ask_user_question.');
          }
        };

        const reportedToolIds = new Set<string>();
        const activityReporter = new ProviderToolActivityReporter(callbacks.onActivity);
        const emitActivity = (msg: string, reportingActivity?: 'status' | 'tool') => activityReporter.report(msg, reportingActivity);

        const emitToolActivity = (id: string | undefined, name: string, input: unknown) => {
          if (id && reportedToolIds.has(id)) return;
          if (id) reportedToolIds.add(id);
          emitActivity(activityForToolUse(name, input), 'tool');
        };

        // Preserve Claude's native thinking text verbatim. Throttle ordinary
        // updates, but chunk at boundaries instead of paraphrasing or clipping
        // long thoughts; block/message stops always flush the complete tail.
        const thinkingStream = new ClaudeThinkingStream(text => emitActivity(`💭 ${ text }`));

        // File patches we've already surfaced this turn. Keyed by
        // `${name}:${file_path}:${hash}` so the same edit fired via both
        // content_block_stop and the whole-message assistant event only
        // produces one PatchBlock in chat.
        const emittedPatches = new Set<string>();

        /**
       * Attempt to surface a FilePatchInfo for an Edit/Write tool_use.
       * Called at content_block_stop (best moment — full input, file not
       * yet mutated for Writes). Safe to call twice; dedup via hash.
       */
        const emitFilePatch = (name: string, input: any) => {
          if (!callbacks.onFilePatch) return;
          if (!input || typeof input !== 'object') return;
          const filePath = typeof input.file_path === 'string' ? input.file_path : '';
          if (!filePath) return;

          let info: FilePatchInfo | null = null;
          try {
            if (name === 'Edit') {
              const oldString = typeof input.old_string === 'string' ? input.old_string : '';
              const newString = typeof input.new_string === 'string' ? input.new_string : '';
              if (!oldString && !newString) return;
              info = buildEditPatch(filePath, oldString, newString);
            } else if (name === 'Write') {
              const newContent = typeof input.content === 'string' ? input.content : '';
              // Best-effort snapshot of pre-write content. Read synchronously
              // right now — Claude may or may not have hit disk yet; either
              // outcome is informational.
              let oldContent = '';
              try {
                oldContent = fs.readFileSync(filePath, 'utf-8');
              } catch {
              // File didn't exist → pure addition.
                oldContent = '';
              }
              if (oldContent === newContent) return;   // no visible change
              info = buildWritePatch(filePath, oldContent, newContent);
            } else {
              return;
            }
          } catch (err) {
            log.warn(`[ClaudeCodeService] emitFilePatch failed for ${ name } ${ filePath }: ${ (err as Error)?.message ?? err }`);
            return;
          }

          if (!info) return;
          if (info.hunks.length === 0 && info.stat.added === 0 && info.stat.removed === 0) return;

          const signature = info.hunks[0]?.lines.map(l => l.op[0] + l.text).join('|').slice(0, 200) ?? '';
          const dedupeKey = `${ name }:${ filePath }:${ info.stat.added }+${ info.stat.removed }:${ signature }`;
          if (emittedPatches.has(dedupeKey)) return;
          emittedPatches.add(dedupeKey);

          try { callbacks.onFilePatch(info) } catch { /* ignore */ }
        };

        // ── Live steering ("Send now" while the turn runs) ─────────────
        // stdin stays open for the whole stream-json turn, so a message the user
        // sends mid-run is written straight into the running CLI. Claude folds
        // it into the current turn at its next tool boundary, or — if it lands
        // while the final answer is being written — runs it as a follow-up turn
        // right after. The replay echo marks the moment Claude consumed it; a
        // `result` doesn't end this turn while any steer is still unconsumed.
        // Parent/system inputs are admitted between tools too, and the replay
        // echo is the acknowledgement that Claude actually consumed them.
        const steersInFlight: { content: string; message: ChatMessage }[] = [];
        let steeringOpen = true;
        let steerGraceTimer: NodeJS.Timeout | null = null;
        const steerAdmission = new ClaudeSteerAdmission();
        const unsubscribeSteer = onSteer(options.state, (message) => {
          if (!steeringOpen || settled || proc.stdin.writableEnded || proc.stdin.destroyed) return false;
          if (!steerAdmission.admits(message)) return false;
          const content = this.extractLatestUserMessage([message]);
          if (!content.trim()) return false;
          try {
            const stdinPayload = `${ JSON.stringify({ type: 'user', message: { role: 'user', content } }) }\n`;
            proc.stdin.write(stdinPayload);
            transcriptRecorder.recordPrompt(stdinPayload, content);
          } catch {
            return false;
          }
          steerAdmission.recordWritten(message);
          steersInFlight.push({ content, message });
          liveness.touch();
          emitActivity('Steering Claude with your message…', 'status');
          log.log(`[ClaudeCodeService] steer written to running turn convId=${ convId } chars=${ content.length }`);
          return true;
        });
        // Stop taking steers. Any written but never consumed go back to the
        // graph as pending so the next turn answers them instead of dropping them.
        const closeSteering = () => {
          steeringOpen = false;
          unsubscribeSteer();
          if (steerGraceTimer) { clearTimeout(steerGraceTimer); steerGraceTimer = null }
          for (const s of steersInFlight.splice(0)) markSteerPending(s.message);
        };
        if (options.signal) {
          if (options.signal.aborted) onAbort();
          else options.signal.addEventListener('abort', onAbort);
        }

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
          stallEvidence.event(typeof parsed.event?.type === 'string' ? parsed.event.type : typeof parsed.type === 'string' ? parsed.type : 'json_event');
          const limitSnapshot = normalizeClaudeLimitSnapshot(parsed);
          if (limitSnapshot) recordCliLimitSnapshot('claude-code', limitSnapshot).catch(() => {});

          if (parsed.session_id) capturedSessionId = parsed.session_id;
          transcriptRecorder.setSessionId(capturedSessionId);
          transcriptRecorder.recordStdout(parsed);

          // Background-task bookkeeping. Once this turn has settled (the process
          // is held for background tasks), nobody owns the process's output any
          // more, so completions must be delivered.
          bgTracker.observe(parsed, settled);
          if (settled) {
            if (holding) checkBackgroundHold(parsed);
            return;
          }

          // Replay echo of a stdin message — a steer Claude just consumed.
          if (parsed.type === 'user' && parsed.isReplay) {
            const echoed = typeof parsed.message?.content === 'string' ? parsed.message.content : '';
            const idx = steersInFlight.findIndex(s => s.content === echoed);
            if (!promptConsumed && idx < 0 && !echoed.trimStart().startsWith('<task-notification>')) {
              promptConsumed = true;
              void preparedWorkerPrompt.acknowledge().catch(error =>
                log.warn(`[ClaudeCodeService] queued worker-message acknowledgement failed: ${ (error as Error)?.message ?? error }`));
              return;
            }
            if (idx >= 0) {
              const [consumed] = steersInFlight.splice(idx, 1);
              if (consumed) markSteerDelivered(consumed.message, 'claude_replay');
              if (steerGraceTimer && !steersInFlight.length) { clearTimeout(steerGraceTimer); steerGraceTimer = null }
              emitActivity('Claude picked up your message', 'status');
            }
            return;
          }

          // Claude Code marks the preceding partial response as abandoned and
          // emits this system event before retrying the API request. Roll back
          // only that response's text; completed messages in the same CLI turn
          // are still valid and must remain in the reply history.
          if (parsed.type === 'system' && parsed.subtype === 'api_retry') {
            if (promptConsumed && currentMessageCanRetry) {
              textCollected = currentMessageStartText;
              toolSinceText = currentMessageStartToolSinceText;
              postToolParagraphPending = currentMessageStartParagraphPending;
              postToolParagraphBuffer = currentMessageStartParagraphBuffer;
              callbacks.onStreamReset?.();
              assistantMessages.discardAbandonedMessage();
            }
            currentMessageCanRetry = false;
            return;
          }

          // Claude Code exposes its own context compaction in stream-json as
          // a system/compact_boundary event. Sulla records the boundary but
          // deliberately leaves compaction itself to the CLI.
          if (parsed.type === 'system' && parsed.subtype === 'compact_boundary') {
            try {
              callbacks.onContextCompaction?.({
                provider: 'claude-code',
                at:       Date.now(),
                source:   'stream-json:system/compact_boundary',
              });
            } catch { /* observer callback */ }
            return;
          }

          // System init — claude has booted, auth done, MCP tools loaded.
          // Update the heartbeat phase but keep ticking because the model
          // call itself can still add 20–60s.
          if (parsed.type === 'system' && parsed.subtype === 'init') {
            if (!initAt) initAt = Date.now();
            const initCandidate = this.nonSyntheticModel(parsed.model);
            if (initCandidate) initModel = initCandidate;
            emitActivity('Tools connected — calling model', 'status');
            return;
          }

          // Stream-level events (wrapped in parsed.event) — text deltas,
          // tool_use block starts, thinking starts.
          const ev = parsed?.event;
          if (ev) {
            if (ev.type === 'content_block_start') assistantMessages.noteBlockStart(ev.index);
            if (ev.type === 'message_start') {
              thinkingStream.finishBlock();
              assistantMessages.onStreamEvent(ev.type);
              currentMessageStartText = textCollected;
              currentMessageStartToolSinceText = toolSinceText;
              currentMessageStartParagraphPending = postToolParagraphPending;
              currentMessageStartParagraphBuffer = postToolParagraphBuffer;
              currentMessageCanRetry = true;
              callbacks.onModelRequestStart?.();
              if (!firstStreamAt) firstStreamAt = Date.now();
            }
            if (ev.type === 'message_stop') {
              thinkingStream.finishBlock();
              assistantMessages.onStreamEvent(ev.type);
              return;
            }
          // Text chunks → stream to caller as content
            if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
              if (!promptConsumed) return;   // a CLI-initiated turn's text, not ours
              stopHeartbeat();
              if (!firstContentAt) firstContentAt = Date.now();
              if (!firstTokenAt) { firstTokenAt = Date.now(); logRunPhase() }
              textDeltaCount++;
              if (!firstTextDeltaAt) firstTextDeltaAt = Date.now();
              assistantMessages.noteText(ev.index, ev.delta.text);
              appendAssistantText(ev.delta.text);
              return;
            }

            // Thinking deltas → live reasoning trace (lossless chunked stream).
            if (ev.type === 'content_block_delta' && ev.delta?.type === 'thinking_delta' && typeof ev.delta.thinking === 'string') {
              stopHeartbeat();
              if (!firstContentAt) firstContentAt = Date.now();
              thinkingStream.append(ev.delta.thinking);
              return;
            }

            // A text block that follows a tool call is a new narration
            // paragraph. Keep a paragraph break so the collected reply and
            // any bubble that spans both don't read "…for Files:The cause…".
            // Text blocks split for other reasons (citations, thinking) stay joined.
            if (ev.type === 'content_block_start' && ev.content_block?.type === 'text') {
              if (toolSinceText && promptConsumed && textCollected.trim() && !/\n\s*\n\s*$/.test(textCollected)) postToolParagraphPending = true;
              toolSinceText = false;
              return;
            }

            // Tool use block starting → emit a short activity message. Input
            // isn't filled in yet here for partial streaming, so the message
            // starts generic and content_block_stop below refines it.
            if (ev.type === 'content_block_start' && ev.content_block?.type === 'tool_use') {
              toolSinceText = true;
              stopHeartbeat();
              if (!firstContentAt) firstContentAt = Date.now();
              const name = ev.content_block.name ?? 'tool';
              noteIfNativeAsk(name);
              emitToolActivity(ev.content_block.id, name, ev.content_block.input);
              return;
            }

            // Tool use complete — input is fully populated now, emit the
            // refined "Running Bash: ls" style message.
            if (ev.type === 'content_block_stop' && ev.content_block?.type === 'tool_use') {
              stopHeartbeat();
              const name = ev.content_block.name ?? 'tool';
              // Input is fully streamed → the CLI is about to RUN the tool. Start
              // the clock here so input-generation time isn't counted as tool time.
              toolEvents.noteStart(ev.content_block.id, name, ev.content_block.input);
              emitToolActivity(ev.content_block.id, name, ev.content_block.input);
              emitFilePatch(name, ev.content_block.input);
              return;
            }

            // Thinking block starting → stop the heartbeat
            if (ev.type === 'content_block_start' && ev.content_block?.type === 'thinking') {
              stopHeartbeat();
              if (!firstContentAt) firstContentAt = Date.now();
              const spanId = String(ev.index ?? 'claude-thinking');
              try { (callbacks.onLiveness as (event?: { type: string; spanId: string }) => void)?.({ type: 'reasoning_start', spanId }) } catch { /* timing observer */ }
              return;
            }

            // Thinking block finished → flush whatever reasoning remains so the
            // last thought isn't stranded below the boundary/throttle gates.
            if (ev.type === 'content_block_stop' && ev.content_block?.type === 'thinking') {
              thinkingStream.finishBlock();
              const spanId = String(ev.index ?? 'claude-thinking');
              try { (callbacks.onLiveness as (event?: { type: string; spanId: string }) => void)?.({ type: 'reasoning_end', spanId }) } catch { /* timing observer */ }
              return;
            }
          }

          // Whole-message events (type='assistant') — preserve text blocks as
          // well as tool_use blocks when a CLI version batches assistant data
          // without text deltas. Streamed text is reconciled block-by-block.
          if (parsed.type === 'assistant' && parsed.message?.content) {
            const assistantModel = this.nonSyntheticModel(parsed.message.model);
            if (promptConsumed && !parsed.parent_tool_use_id && assistantModel) {
              reportedModel = assistantModel;
            }
            const blocks: unknown[] = Array.isArray(parsed.message.content) ? parsed.message.content : [];
            for (const b of assistantMessages.projectAssistantBlocks(blocks)) {
              if (b.type === 'text') {
                if (toolSinceText && promptConsumed && textCollected.trim() && !/\n\s*\n\s*$/.test(textCollected)) postToolParagraphPending = true;
                toolSinceText = false;
                if (!promptConsumed) continue;
                appendAssistantText(b.text);
              } else if (b.name) {
                noteIfNativeAsk(b.name);
                // Fallback start for CLI versions that batch the whole assistant
                // message instead of emitting streamed content_block_stop events.
                // Idempotent — won't override an earlier stream-path start.
                toolSinceText = true;
                toolEvents.noteStart(b.id, b.name, b.input);
                // Batched assistant messages carry the complete input: refine a row the stream started blank.
                nativeSubagents.onStart(b.id, b.name, b.input);
                emitToolActivity(b.id, b.name, b.input);
                emitFilePatch(b.name, b.input);
              }
            }
          }

          // Tool results arrive as a `user`-type message carrying tool_result
          // blocks (each references its tool_use_id). This is the moment the
          // tool finished running inside the CLI — stop its clock.
          if (parsed.type === 'user' && parsed.message?.content) {
            const blocks: any[] = Array.isArray(parsed.message.content) ? parsed.message.content : [];
            for (const b of blocks) {
              if (b?.type === 'tool_result') {
                toolEvents.noteResult(b.tool_use_id, b.content, b.is_error === true);
              }
            }
          }

          // Final result event — capture full text and record usage/cost.
          if (parsed.type === 'result' && !promptConsumed && !parsed.is_error) {
            perf.log(`[StreamHop:Claude] convId=${ convId } promptConsumed=false textDeltaCount=${ textDeltaCount } firstTextDeltaMs=${ firstTextDeltaAt ? firstTextDeltaAt - runStartedAt : -1 } resultFallback=false ignoredPrePromptResult=true`);
            log.log(`[ClaudeCodeService] ignoring result of a CLI-initiated turn that ran before this turn's prompt (convId=${ convId })`);
            textCollected = '';
            return;
          }

          if (parsed.type === 'result') {
            if (options.signal?.aborted) return;
            currentMessageCanRetry = false;
            thinkingStream.finishBlock();
            flushPostToolParagraphBuffer();
            const resultFallback = !parsed.is_error && typeof parsed.result === 'string' && !textCollected;
            perf.log(`[StreamHop:Claude] convId=${ convId } promptConsumed=${ promptConsumed } textDeltaCount=${ textDeltaCount } firstTextDeltaMs=${ firstTextDeltaAt ? firstTextDeltaAt - runStartedAt : -1 } resultFallback=${ resultFallback } ignoredPrePromptResult=false`);
            sawTerminalResult = true;
            lastUsage = parsed.usage;
            // Perf summary: split the run into tool-execution time vs the rest
            // (model generation + CLI overhead). Directly answers "is it the
            // search/tool layer or the model that's slow?"
            const totalMs = Date.now() - runStartedAt;
            let toolMs = 0;
            let toolCount = 0;
            const breakdown: string[] = [];
            toolEvents.totals.forEach((agg, name) => {
              toolMs += agg.ms;
              toolCount += agg.count;
              breakdown.push(`${ name }x${ agg.count }=${ agg.ms }ms`);
            });
            const ttft = firstTokenAt ? firstTokenAt - runStartedAt : -1;
            const resolvedModel = this.resolveResultModel(parsed, reportedModel, initModel);
            this.usageRecorder.recordClaude(lastUsage, {
              runId:       options.state?.metadata?.runId,
              convId,
              threadId:    task?.threadId ?? options.state?.metadata?.threadId ?? convId,
              sessionId:   capturedSessionId ?? existingSession,
              model:       resolvedModel ?? this.getModel(),
              effort:      this.getEffort(),
              sessionMode: retryWithoutSession ? 'reseed' : existingSession ? 'resume' : 'new',
            });
            perf.log(`[RunTiming] convId=${ convId } totalMs=${ totalMs } toolMs=${ toolMs } toolCount=${ toolCount } model+overheadMs=${ totalMs - toolMs } ttftMs=${ ttft } tools=[${ breakdown.join(', ') }]`);

            if (parsed.is_error) {
              errored = true;
              if (typeof parsed.result === 'string' && parsed.result) {
                errorMessage = parsed.result;
              }
            } else {
              if (typeof parsed.result === 'string' && !textCollected) {
                textCollected = parsed.result;
                assistantMessages.noteText();
                try { callbacks.onToken?.(parsed.result) } catch { /* ignore */ }
              }
              // Usage capture is best-effort — never block on failure.
              recordUsage(parsed, resolvedModel, {
                thread_id:      options.conversationId ?? options.state?.metadata?.conversationId ?? options.state?.metadata?.threadId ?? convId,
                cli_session_id: capturedSessionId ?? existingSession ?? null,
                job_id:         task?.jobId ?? null,
                task_index:     task?.taskIndex ?? null,
                agent_id:       resolveAgentIdentity(options.state?.metadata ?? {} as any) || null,
              }).catch(() => { /* ignore */ });
            }
            assistantMessages.finish();
            // A steer written after Claude's last tool boundary hasn't been
            // consumed yet — Claude runs it as a follow-up turn right after this
            // result. Keep the turn open for it. The grace timer covers a CLI
            // that never picks it up: the steer then goes back to the graph.
            if (!parsed.is_error && steersInFlight.length > 0) {
              if (textCollected.trim()) {
                textCollected += '\n\n';
                try { callbacks.onToken?.('\n\n') } catch { /* ignore */ }
              }
              if (!steerGraceTimer) {
                steerGraceTimer = setTimeout(() => {
                  steerGraceTimer = null;
                  if (settled || !steersInFlight.length) return;
                  log.warn(`[ClaudeCodeService] ${ steersInFlight.length } steer(s) not picked up ${ STEER_FOLLOWUP_GRACE_MS }ms after result — returning them to the graph (convId=${ convId })`);
                  completeTurn(true);
                }, STEER_FOLLOWUP_GRACE_MS);
              }
              return;
            }
            completeTurn(!parsed.is_error);
          }
        };

        // The turn is over at `result`. If the process still owns live
        // background tasks, settle now and hold it open until they finish (see
        // holdForBackground); otherwise close stdin so claude exits and
        // onProcClose settles. Defined here, invoked only at runtime.
        const completeTurn = (ok: boolean) => {
          closeSteering();
          if (ok && bgTracker.liveTaskCount > 0 && textCollected.trim()) holdForBackground();
          else closeStdin();
        };

        const closeStdin = () => {
          try { proc.stdin.end() } catch { /* already closed */ }
        };

        const onStdoutData = (chunk: Buffer) => {
          if (settled && !holding) return;
          options.diagnosticRun?.activity();
          stallEvidence.event('stdout_chunk'); liveness.touch();
          try { callbacks.onLiveness?.() } catch { /* liveness reporting is best-effort */ }
          stdoutBuffer += chunk.toString('utf-8');
          const lines = stdoutBuffer.split('\n');
          stdoutBuffer = lines.pop() ?? '';
          for (const line of lines) processLine(line);
        };
        proc.stdout.on('data', onStdoutData);

        const onStderrData = (chunk: Buffer) => {
          const text = chunk.toString('utf-8');
          transcriptRecorder.recordStderr(text);
          if (settled) return;
          stallEvidence.event('stderr_chunk'); liveness.touch();
          stderrBuffer += text;
          const trimmed = text.trim();
          // Detect a session we cannot resume (locked, or gone after a restart) so we retry without it.
          if (resumeSessionUnusable(stderrBuffer)) {
            sessionInUse = true;
          }
          if (trimmed && !trimmed.includes('no stdin data received')) {
            console.log(`[ClaudeCodeService][stderr] ${ trimmed.slice(0, 200) }`);
          }
        };
        proc.stderr.on('data', onStderrData);

        const onProcError = (err: Error) => {
          transcriptRecorder.recordExit({ error: err.message });
          stopHeartbeat();
          stopStallWatchdog();
          closeSteering();
          options.signal?.removeEventListener('abort', onAbort);
          if (holding) endHold();
          if (capturedSessionId) this.setSession(convId, capturedSessionId).catch(() => {});
          if (!settled) {
            settled = true;
            const retrySafe = toolEvents.pendingCount === 0 && !unresolvedTool;
            const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
            reject(handoffFault(new CliFaultError('spawn', `Claude Code process error: ${ err.message }.${ safety }`, err, retrySafe, !retrySafe)));
          }
        };
        proc.on('error', onProcError);

        // ── Background hold ─────────────────────────────────────────────
        // The turn is over but the CLI still owns live background tasks (Bash
        // run_in_background, Monitor). Closing stdin now would make the CLI
        // stop them, so settle the turn and keep THIS process alive with stdin
        // open: when a task finishes the CLI emits task_notification and runs
        // its own follow-up turn, which the tracker hands to the graph. Once
        // no task is left, stdin is closed and the process exits. The hold is
        // capped at BACKGROUND_TASK_MAX_HOLD_MS and ends early when the
        // conversation's next turn starts (that turn resumes the session in a
        // fresh process). The stall watchdog stops here: a silent wait on a
        // background task is not a stall.
        let holdTimer: NodeJS.Timeout | null = null;
        let holdSettleTimer: NodeJS.Timeout | null = null;
        const stopHoldSettle = () => {
          if (holdSettleTimer) { clearTimeout(holdSettleTimer); holdSettleTimer = null }
        };
        // Best-effort stop for fire-and-forget callers (hold limit, a newer
        // hold replacing this one): failures are only logged.
        const stopHeldProcess = (reason: string, graceMs?: number): Promise<void> => {
          if (!holding) return Promise.resolve();
          log.log(`[ClaudeCodeService] stopping held proc for convId=${ convId } (${ reason }; ${ bgTracker.liveTaskCount } background task(s) live)`);
          return killSpawn(graceMs).catch((error) => {
            log.warn(`[ClaudeCodeService] held proc stop for convId=${ convId } could not be confirmed: ${ (error as Error)?.message ?? error }`);
          });
        };
        // A confirmed remote KILL of this process, for a turn that is about
        // to resume its session. If it is not confirmed, the registry keeps a
        // retry (which endHold leaves alone) so the next turns keep failing
        // closed instead of resuming beside a live copy, a few times at most.
        const confirmRemoteStop = (attemptsLeft: number): (() => Promise<void>) => {
          const retry = () => killRemoteClaude('KILL', true).then(() => {
            if (backgroundHolds.get(convId) === retry) backgroundHolds.delete(convId);
          }, (error) => {
            log.warn(`[ClaudeCodeService] held proc for convId=${ convId } still not confirmed stopped: ${ (error as Error)?.message ?? error }`);
            if (backgroundHolds.get(convId) === retry) {
              if (attemptsLeft > 1) backgroundHolds.set(convId, confirmRemoteStop(attemptsLeft - 1));
              else backgroundHolds.delete(convId);
            }
            throw error;
          });
          return retry;
        };
        const onNextTurn = (): Promise<void> => {
          if (!holding) return Promise.resolve();
          log.log(`[ClaudeCodeService] stopping held proc for convId=${ convId } (next turn started; ${ bgTracker.liveTaskCount } background task(s) live)`);
          // Its own teardown, confirming the KILL; terminationPromise stays
          // set so the held process's output stays muted.
          const stopping = terminateCliChild(proc, sig => killRemoteClaude(sig, sig === 'KILL'), HANDOFF_STOP_GRACE_MS);
          terminationPromise = stopping;
          return stopping.catch((error) => {
            log.warn(`[ClaudeCodeService] held proc stop for convId=${ convId } could not be confirmed: ${ (error as Error)?.message ?? error }`);
            if (!backgroundHolds.has(convId) || backgroundHolds.get(convId) === onNextTurn) {
              backgroundHolds.set(convId, confirmRemoteStop(HANDOFF_CONFIRM_RETRIES));
            }
            throw error;
          });
        };
        // Release everything the hold kept: timers, the registry entry, and the
        // MCP session / config / attachments the background work was using.
        const endHold = () => {
          if (!holding) return;
          holding = false;
          if (holdTimer) { clearTimeout(holdTimer); holdTimer = null }
          stopHoldSettle();
          if (backgroundHolds.get(convId) === onNextTurn) backgroundHolds.delete(convId);
          cleanupMcp();
        };
        const checkBackgroundHold = (parsed: any) => {
          if (bgTracker.liveTaskCount > 0 || bgTracker.inAutonomousTurn) {
            stopHoldSettle();
            return;
          }
          // The follow-up turn finished and nothing is left running.
          if (parsed?.type === 'result') {
            stopHoldSettle();
            closeStdin();
            return;
          }
          // Tasks are done but no follow-up turn has started yet.
          if (!holdSettleTimer) {
            holdSettleTimer = setTimeout(() => {
              holdSettleTimer = null;
              if (holding && bgTracker.liveTaskCount === 0 && !bgTracker.inAutonomousTurn) closeStdin();
            }, BACKGROUND_HOLD_SETTLE_MS);
            holdSettleTimer.unref?.();
          }
        };
        const holdForBackground = () => {
          if (settled) return;
          settled = true;
          holding = true;
          stopHeartbeat();
          stopStallWatchdog();
          options.signal?.removeEventListener('abort', onAbort);
          if (capturedSessionId) this.setSession(convId, capturedSessionId).catch(() => {});
          backgroundHolds.get(convId)?.().catch(() => { /* already logged */ });
          backgroundHolds.set(convId, onNextTurn);
          holdTimer = setTimeout(() => {
            holdTimer = null;
            log.warn(`[ClaudeCodeService] background task(s) for convId=${ convId } still live after ${ Math.round(BACKGROUND_TASK_MAX_HOLD_MS / 60_000) }min`);
            stopHeldProcess('hold limit reached').catch(() => { /* logged by stopHeldProcess */ });
          }, BACKGROUND_TASK_MAX_HOLD_MS);
          holdTimer.unref?.();
          log.log(`[ClaudeCodeService] runClaude ok: ${ textCollected.length } chars, session=${ capturedSessionId ?? '(none)' } (${ bgTracker.liveTaskCount } background task(s) still live — holding proc until they finish)`);
          resolve({ text: textCollected, usage: lastUsage, reportedModel });
        };

        const onProcClose = async(code: number | null, signal: NodeJS.Signals | null) => {
          transcriptRecorder.recordExit({ code, signal });
          options.diagnosticRun?.processExited(options.signal?.aborted ? 'cancelled'
            : stalled ? 'timeout'
              : code === 0 ? 'completed' : code === null ? 'unknown' : 'failed', CliExitEvidence.from(code, signal, stderrBuffer));
          logRunPhase();
          const awaitingForcedSettlement = !!terminationPromise && (options.signal?.aborted || stalled);
          stopHeartbeat();
          stopStallWatchdog();
          closeSteering();
          options.signal?.removeEventListener('abort', onAbort); if (stalled && !terminationPromise) return;
          if (awaitingForcedSettlement && !settled) return;
          const persistenceError = await persistSession();
          if (persistenceError && !settled) {
            settled = true;
            reject(persistenceError);
            return;
          }
          if (!settled && stdoutBuffer.trim()) { processLine(stdoutBuffer); stdoutBuffer = '' }
          if (settled) {
            // Already resolved (held for background tasks). Deliver any
            // completion the process announced before exiting, then release.
            if (stdoutBuffer.trim()) processLine(stdoutBuffer);
            stdoutBuffer = '';
            bgTracker.flush();
            endHold();
            return;
          }
          if (stdoutBuffer.trim()) processLine(stdoutBuffer);
          if (settled) return;                                           // a buffered `result` may have settled it
          settled = true;

          // Aborted by the caller (Stop, or a new/steering message superseding
          // this run) — the kill caused the empty exit, so report an abort. A
          // "no output" error here would trigger provider fallback and show the
          // user a model failure for a run they cancelled.
          if (options.signal?.aborted) {
            const abortErr = new Error('Claude Code run aborted');
            abortErr.name = 'AbortError';
            reject(abortErr);
            return;
          }

          // Stall-watchdog kill — surface a clear, retryable error instead of
          // falling through to the generic no-output message.
          if (stalled) {
            reject(stallRecoveryPolicy.createFault(stallMessage(), liveness.toolsInFlight, unresolvedTool));
            return;
          }

          // Session locked or missing — drop the cached id and retry once with a
          // fresh session so the user doesn't see a dead-end error.
          if (sessionInUse && !retryWithoutSession) {
            options.diagnosticRun?.retry(new CliFaultError('process_exit', 'Claude session resume retry'));
            this.deleteSession(convId).then(() => this.runClaude(messages, callbacks, options, true, turn)).then(
              r => resolve(r),
              reject,
            ).catch(reject);
            return;
          }

          if (capturedSessionId) {
            this.setSession(convId, capturedSessionId).catch(() => {});
          }

          if (errored) {
            const msg = errorMessage || textCollected || `claude exited with code ${ code }`;
            const typedFailure = legacyProviderFailure('claude-code', msg, { exitCode: code });
            await handleClaudeAuthFailure(typedFailure);
            reject(isPermanentCliFailure(typedFailure) && !(toolEvents.pendingCount > 0 || unresolvedTool)
              ? typedFailure
              : new CliFaultError('process_exit', `Claude Code: ${ msg }`, typedFailure, !(toolEvents.pendingCount > 0 || unresolvedTool), Boolean(toolEvents.pendingCount > 0 || unresolvedTool)));
            return;
          }

          if (code !== 0) {
            const msg = errorMessage || stderrBuffer.trim().slice(-200) || `claude exited with code ${ code }`;
            const typedFailure = legacyProviderFailure('claude-code', msg, { exitCode: code });
            await handleClaudeAuthFailure(typedFailure);
            const retrySafe = toolEvents.pendingCount === 0 && !unresolvedTool && !isPermanentCliFailure(typedFailure);
            const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
            reject(!retrySafe && !(toolEvents.pendingCount > 0 || unresolvedTool)
              ? typedFailure
              : handoffFault(new CliFaultError('process_exit', `Claude Code: ${ msg }${ safety }`, typedFailure, retrySafe, !retrySafe && (toolEvents.pendingCount > 0 || unresolvedTool))));
            return;
          }

          if (!sawTerminalResult) {
            const retrySafe = toolEvents.pendingCount === 0 && !unresolvedTool;
            reject(handoffFault(new CliFaultError('protocol', 'Claude Code exited before emitting a terminal result event.', undefined, retrySafe, !retrySafe)));
            return;
          }

          if (!textCollected.trim()) {
            const stderrTail = stderrBuffer.trim().slice(-200);
            const typedFailure = legacyProviderFailure('claude-code', stderrTail || 'Claude Code returned no output', { exitCode: code });
            await handleClaudeAuthFailure(typedFailure);
            const retrySafe = toolEvents.pendingCount === 0 && !unresolvedTool && !isPermanentCliFailure(typedFailure);
            const safety = retrySafe ? '' : ' Recovery was not attempted because a tool was still unresolved.';
            reject(!retrySafe && !(toolEvents.pendingCount > 0 || unresolvedTool)
              ? typedFailure
              : new CliFaultError('protocol', `Claude Code returned no output (exit code ${ code }). ${ stderrTail || 'Check credentials or VM status.' }${ safety }`, typedFailure, retrySafe, !retrySafe && (toolEvents.pendingCount > 0 || unresolvedTool)));
            return;
          }

          log.log(`[ClaudeCodeService] runClaude ok: ${ textCollected.length } chars, session=${ capturedSessionId ?? '(none)' }`);
          resolve({ text: textCollected, usage: lastUsage, reportedModel });
        };
        proc.on('close', onProcClose);
      }));
    } finally {
      // A process held for background tasks keeps its MCP session until the
      // hold ends (endHold cleans up then).
      if (!holding) cleanupMcp();
    }
  }

  private async fallbackSystemPrompt(state?: BaseThreadState): Promise<string> {
    try {
      const { buildFullSystemPrompt } = await import('../prompts/buildFullSystemPrompt');
      return (await buildFullSystemPrompt({
        provider: 'anthropic',
        agentId: resolveAgentIdentity(state?.metadata ?? {} as any),
        agentAwareness: typeof (state?.metadata as any)?.agentAwareness === 'boolean'
          ? (state?.metadata as any).agentAwareness
          : undefined,
      })) || '';
    } catch {
      return '';
    }
  }

  /**
   * Transport a short-lived MCP config JSON into guest-owned storage so
   * Claude Code can reach the in-process MCP server without a home mount.
   *
   * The Authorization header carries the session id so tool handlers can
   * resolve back to the calling graph's BaseThreadState.
   */
  private async writeMcpConfig(session: RegisteredSession, context: ProviderTransportContext): Promise<ProviderFileRef> {
    const payload = {
      mcpServers: {
        'sulla-native': {
          type:    'http',
          url:     session.url,
          headers: { Authorization: session.header },
        },
      },
    };
    return await this.transportProvider().files.write({
      context,
      purpose:       'mcp-config',
      suggestedName: `mcp-${ session.id }.json`,
      data:          JSON.stringify(payload),
      mode:          0o600,
    });
  }

  private nonSyntheticModel(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith('<')) return undefined;
    return trimmed;
  }

  private nonGenericModel(value: unknown): string | undefined {
    const candidate = this.nonSyntheticModel(value);
    if (!candidate) return undefined;
    const normalized = candidate.toLowerCase();
    if (
      normalized === 'claude-code' ||
      normalized === 'default' ||
      normalized === 'auto' ||
      normalized === 'unknown' ||
      normalized === '(unknown model)'
    ) {
      return undefined;
    }
    return candidate;
  }

  private primaryModelUsageKey(modelUsage: unknown): string | undefined {
    if (!modelUsage || typeof modelUsage !== 'object' || Array.isArray(modelUsage)) return undefined;
    let bestModel: string | undefined;
    let bestTokens = -1;
    for (const [rawKey, rawEntry] of Object.entries(modelUsage as Record<string, unknown>)) {
      const model = this.nonGenericModel(rawKey);
      if (!model) continue;
      const tokens = this.modelUsageTokens(rawEntry);
      if (bestModel === undefined || tokens > bestTokens) {
        bestModel = model;
        bestTokens = tokens;
      }
    }
    return bestModel;
  }

  private modelUsageTokens(entry: unknown): number {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return 0;
    const usage = entry as Record<string, unknown>;
    const finite = (value: unknown): number =>
      typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
    const explicitTotal = finite(usage.totalTokens) || finite(usage.total_tokens);
    if (explicitTotal > 0) return explicitTotal;
    return (
      finite(usage.inputTokens) +
      finite(usage.input_tokens) +
      finite(usage.outputTokens) +
      finite(usage.output_tokens) +
      finite(usage.cacheReadInputTokens) +
      finite(usage.cache_read_input_tokens) +
      finite(usage.cacheCreationInputTokens) +
      finite(usage.cache_creation_input_tokens)
    );
  }

  private resolveResultModel(parsed: any, reportedModel?: string, initModel?: string): string | undefined {
    return (
      this.nonGenericModel(parsed?.model) ??
      this.primaryModelUsageKey(parsed?.modelUsage) ??
      this.nonGenericModel(reportedModel) ??
      this.nonGenericModel(initModel) ??
      this.nonGenericModel(this.getModel())
    );
  }
}

// ─────────────────────────────────────────────────────────────
// Usage capture
// ─────────────────────────────────────────────────────────────

/**
 * Append a single usage sample from Claude Code's result event to
 * the shared provider usage registry.
 */
async function recordUsage(result: any, resolvedModel?: string, attribution: UsageAttribution = {}): Promise<void> {
  const u = result?.usage;
  if (!u) return;
  const fallbackModel = typeof result.model === 'string' && result.model.trim() && !result.model.trim().startsWith('<')
    ? result.model.trim()
    : undefined;
  await recordCliUsage('claude-code', {
    duration_ms:                 typeof result.duration_ms === 'number' ? result.duration_ms : undefined,
    input_tokens:                typeof u.input_tokens === 'number' ? u.input_tokens : undefined,
    output_tokens:               typeof u.output_tokens === 'number' ? u.output_tokens : undefined,
    total_tokens:                ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
      .reduce((total, key) => total + (typeof u[key] === 'number' ? u[key] : 0), 0),
    cache_creation_input_tokens: typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : undefined,
    cache_read_input_tokens:     typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : undefined,
    cost_usd:                    typeof result.total_cost_usd === 'number' ? result.total_cost_usd : undefined,
    model:                       resolvedModel ?? fallbackModel,
    ...attribution,
    cli_session_id:              (typeof result.session_id === 'string' && result.session_id) || attribution.cli_session_id || null,
    result_uuid:                 typeof result.uuid === 'string' ? result.uuid : null,
  });
}

// ─────────────────────────────────────────────────────────────
// Factory
// ─────────────────────────────────────────────────────────────

let claudeCodeInstance: ClaudeCodeService | null = null;

export function getClaudeCodeService(): ClaudeCodeService {
  if (!claudeCodeInstance) {
    claudeCodeInstance = new ClaudeCodeService();
  }
  return claudeCodeInstance;
}

/** Create a fresh (non-singleton) ClaudeCodeService with a specific model override. */
export function createClaudeCodeService(model: string, effort?: string, stallEvidenceWriter: CliStallEvidenceWriter = durableCliStallEvidenceWriter,
  livenessClocks: SuspendAwareClockFactory = new SuspendAwareClockFactory(), transcriptLogger?: CliTranscriptLogger): ClaudeCodeService {
  const svc = new ClaudeCodeService(undefined, undefined, stallEvidenceWriter, livenessClocks, undefined, transcriptLogger);
  svc.setModel(model);
  svc.setEffort(effort);
  return svc;
}

export function resetClaudeCodeService(): void {
  claudeCodeInstance = null;
}
