// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';
import * as path from 'node:path';

import Electron from 'electron';
import { InfrastructureFailure } from '../languagemodels/providerRecovery';

import { launcherCapabilityLiveSet, type LiveCapabilityHold } from './LauncherCapabilityLiveSet';
import { AgentLifecycleLivenessVerifier, ContainerOwnershipReleasePolicy, type LifecycleReuseCheckResult } from './AgentLifecycleLivenessVerifier';
import { CapabilityRevocationDetector, CapabilityRevocationStreamObserver } from './CapabilityRevocationDetector';
import { AgentContainerCleanupOwner } from './AgentContainerCleanup';
import { AgentContainerEventStream, GuestDockerEventSource, type AgentContainerGoneDetail } from './AgentContainerEventStream';
import { AgentContainerExecArgs, type AgentContainerExecTarget } from './AgentContainerExecTarget';
import { AgentContainerCliSelfCheck, BackgroundAgentContainerCliSelfCheck } from './AgentContainerCliSelfCheck';
import { StalledWorkBlockerReporter } from './StalledWorkBlockerReporter';
import { AgentSessionDirectory } from './AgentSessionDirectory';
import { agentExecutionReadiness } from './AgentExecutionReadiness';
import { AgentRuntimeWorkloads } from './AgentRuntimeWorkloads';
import { BranchWriterBusyError, SharedWorkspaceSessionBusyError } from './workspaces/SharedWorkspaceErrors';
import { LegacyTaskWorkspaceMode } from './workspaces/LegacyTaskWorkspaceMode';
import { SharedWorkspaceContainerSpec } from './workspaces/SharedWorkspaceContainerSpec';
import type { SharedWorkspaceLayout } from './workspaces/SharedWorkspaceLayout';
import type {
  SharedWorkspaceEgressState, SharedWorkspaceJoin, SharedWorkspaceJoinOutcome, SharedWorkspaceJoinRequest, SharedWorkspaceLeaveReport,
} from './workspaces/SharedWorkspaceLaunch';
import {
  AGENT_SECRETS_ROOT, SHARED_WORKSPACE_PROVIDER_FILES_MOUNT, SharedWorkspaceSessionEnvironment,
} from './workspaces/SharedWorkspaceSession';
import type { WorkspaceDetachContext } from './workspaces/WorkspaceDetachPolicy';
import type { WorkspaceNeedDecision } from './workspaces/WorkspaceNeedPolicy';
import { AgentDefinitionToolPolicy } from './AgentDefinitionToolPolicy';
import { agentEgressLabels, prepareAgentEgress as prepareAgentEgressWith, type AgentEgress } from './agentEgress';
import {
  AgentProviderWorkspaceLayoutPolicy,
  AgentProviderWorkspaceResolver,
  ContainerProviderSessionReset,
  GuestProviderWorkspaceMarkerStore,
  ProviderWorkspaceSessionDetector,
} from './AgentProviderWorkspace';
import {
  AgentContainerWorkspacePolicy,
  type AgentContainerProfile,
  type AgentContainerResourceLimits,
} from './AgentContainerWorkspacePolicy';
import { AgentContainerAlreadyRunningError, AgentContainerNameGenerator, AgentContainerWorkspaceRecovery, type RetainedAgentContainer } from './AgentContainerWorkspaceRecovery';
import { probeAgentMcpHost, retryIdempotent, StartCancellationPolicy, STARTUP_RETRY_DELAYS_MS } from './AgentContainerStartupRetry';
import { agentContainerRuntimeRegistry, currentAgentContainerRuntime, registerAgentContainerRuntime, withAgentContainerRuntime, type AgentContainerRuntimeBinding, type AgentContainerRuntimeSupervisor } from './AgentContainerRuntimeRegistry';
import { assertWorkspacePath, CONTAINER_PROVIDER_FILES_PATH, ContainerProviderFileTransport } from './ContainerProviderFileTransport';
import { buildContainerProviderKillScript } from './containerProviderKill';
import {
  GUEST_CONVERSATIONS_ROOT,
  GUEST_PROVIDER_FILES_ROOT,
  GUEST_RUNTIME_ROOT,
  ensureGuestRuntimeDirectories,
  getGuestRuntimeIdentity,
  runGuest,
  seedContentAddressedDirectoryIntoGuest,
  ContainerWorkspaceSeeder,
  type GuestRuntimeIdentity,
} from './GuestRuntimeTransport';
import { getIntegrationService } from './IntegrationService';
import { AgentPersistenceKey, AgentWorkspaceGitStateRecorder, type AgentWorkspaceGitStateSummary, type AgentWorkspaceGitStateTarget } from './AgentWorkspaceGitStateRecorder';
import { GuestAtomicFileWriter, GuestDockerContainerExec, GuestWorkspaceLaunchLease } from './AgentWorkspaceGitStateGuestPorts';
import { AgentWorkspaceSettledCheckoutSweeper } from './AgentWorkspaceSettledCheckoutSweeper';
import { GuestCommandRunner } from './GuestCommandRunner';
import { agentContainerWakeBindings, type WorkspaceRemovalGateHold } from './AgentContainerWakeBindings';
import { AgentContainerWakeFlow, ContainerStopReasonPolicy } from './AgentContainerWakeFlow';
import { getServiceLifecycleManager } from './ServiceLifecycleManager';
import { ProviderCliBridgeService, usesContainerVaultAuthority, type ProviderCliAuthMode, type ProviderCliBridgeLease, configuredVaultBrokerProvider } from '../../vault-broker';
import type { TurnTimingProviderRequestSink } from './TurnTiming';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
  type ProviderName,
  type ProviderTransportContext,
} from '../languagemodels/ProviderExecutionTransport';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import { AntigravityDirectAuthService } from '../languagemodels/AntigravityDirectAuthService';
import { ANTIGRAVITY_CONTAINER_BIN, ANTIGRAVITY_CONTAINER_BIN_DIR, ANTIGRAVITY_CONTAINER_GEMINI_DIR } from '../languagemodels/antigravityCliConfig';
import { ContainerLifecycleLostError, isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { providerSessionStore } from '../languagemodels/providerSessionStore';
import { ClaudeCodeVaultNotConnectedError, ProviderBridgeLeasePool, type ProviderBridgeLeasePurpose } from './ProviderBridgeLeasePool';
import { AgentContainerClaudeCliShim } from './AgentContainerClaudeCliShim';
import { AgentLaunchDiskPressureNotice } from './AgentLaunchDiskPressureNotice';
import { claudeCredentialResolver } from '../languagemodels/credentials/ClaudeCredentialResolver';
import { vaultBrokerFailure } from '../languagemodels/failures';
import { assertWorkerSubscription } from '../languagemodels/workerSubscriptionGuard';
import { providerCliContainerSettings, type ProviderCliSnapshot } from '@pkg/shared/providerCliSelection';
import { stripProtocolTagsStreaming } from '../utils/stripProtocolTags';
import { ChannelTagExtractor } from '../controllers/ChannelTagExtractor';
import type { StreamContext } from '../controllers/Extractor';
import { resolveMemorySeedDir } from '../utils/sullaPaths';

import { ensureOnDemandService, setOnDemandServiceDemand } from '@pkg/backend/onDemandServices';
import { ensureGuestCli } from '@pkg/backend/guestClis';
import { isSullaRuntimeActive } from '@pkg/backend/sullaRuntime/state';
import { bundledImagesDir, currentBundledImageLock, ensureBundledImages, sullaRuntimeGuestDocker } from '@pkg/backend/bundledImages';
import { resolveSullaServiceImage, shouldRefreshSullaServiceImage } from '@pkg/backend/sullaServiceImages';
import {
  AGENT_CA_MOUNT, AGENT_NETWORK, agentCaTrust, connectServiceNetworkCommand, ensureAgentNetworkCommand,
  THREAT_PROXY_PUBLIC_DIR,
} from '@pkg/backend/threatProxyEgress';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { getWakeAdmission } from '@pkg/main/power/WakeAdmissionRuntime';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getDesktopDeviceId } from '@pkg/main/deviceIdentity';
import { getSullaFilesMountManager } from '@pkg/main/sullaFilesMountManager';
import { filesGuestBindsForAnchor } from '@pkg/backend/guestMountInfo';
import { applyCurrentEgressPolicy, egressEnforced } from '@pkg/main/threat-proxy';
import { ContainerSessionLeases, type SessionLeaseFiles } from './ContainerSessionLeases';
import { deriveCapabilitySigningKey } from '@pkg/runtime/capabilityToken';
import type { ContainerRuntimeDriver, ContainerSpec } from '@pkg/runtime/containerRuntime';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import type { BaseThreadState } from '../nodes/Graph';
import type { ContainerReplyTextRouter } from './ContainerReplyStream';
import { AgentContainerStartAdmission, type AgentContainerLaunchKind } from './AgentContainerStartAdmission';
import { AgentContainerPhysicalStart } from './AgentContainerPhysicalStart';
import { MemoryAdmissionNoticePublisher } from './MemoryAdmissionNoticePublisher';
import { hostPort, loopbackOrigin } from '@pkg/utils/instance';

const log = Logging.background;
const perf = Logging.perf;
const MEMORY = process.env.SULLA_AGENT_MEMORY ?? '4g';
const CPUS = process.env.SULLA_AGENT_CPUS ?? '2';
const WRITER_DEFAULT_MEMORY = '2g';
const WRITER_DEFAULT_CPUS = '2';

export type { AgentContainerProfile, AgentContainerResourceLimits };

/** The routing half of ChannelTagExtractor that a container stream needs. */
export type AgentContainerChannelRouter = Pick<ChannelTagExtractor, 'processChunk' | 'flushStream'>;

/**
 * Channel handling for the direct Claude/Codex container stream. Completed
 * `<channel:…>` blocks are routed through the same ChannelTagExtractor the
 * in-process path uses, and replaced by its durable A2A marker: Standard and
 * Brief hide it, Detailed shows the agent-message row. One router per run
 * keeps delivery exactly-once across segments and the terminal flush.
 */
export class AgentContainerChannelTagStream implements ContainerReplyTextRouter {
  private visibleText = '';

  constructor(
    private readonly context: StreamContext,
    private readonly router: AgentContainerChannelRouter = new ChannelTagExtractor(),
  ) {}

  /** Route complete blocks in `text`; return what may be shown now (prose and A2A markers). */
  route(text: string): string { return this.router.processChunk(text, this.context); }

  /** Terminal flush: unfinished syntax is released literally, never routed. */
  release(): string { return this.router.flushStream(); }

  append(text: string): void { this.visibleText += this.route(text); }

  currentText(): string { return this.visibleText; }

  /** What the live bubble shows: protocol wrappers stripped, A2A markers kept. */
  visibleContent(): string { return stripProtocolTagsStreaming(this.visibleText); }

  /** Close one visible bubble without releasing a candidate split over segments. */
  closeSegment(): void { this.visibleText = ''; }

  /** Flush only at the provider's terminal boundary; unfinished syntax stays literal. */
  finish(): void { this.visibleText += this.release(); }
}
/**
 * On a small guest the 4g limit is larger than the guest itself, so the guest
 * kernel's OOM killer is what bounds an agent. Make it pick the agent (whose
 * job fails and can be retried) before Postgres, the vault or Files.
 */
const AGENT_OOM_SCORE_ADJ = 500;
const LEASE_MS = 20 * 60_000;
const liveAgentContainerNames = new Set<string>();

/**
 * Boot brings sulla-tools up after Desktop is usable, so agents wait for it
 * instead of failing. Each launch waits this long; the chat retries the launch
 * (AgentLaunchError) and tells the user it is still waiting.
 */
const TOOLS_READY_TIMEOUT_MS = 60_000;
/** How long a launch waits for a vault that is about to unlock (first run saves the sign-in into it). */
const VAULT_UNLOCK_TIMEOUT_MS = 60_000;

/**
 * A launch failed with a reason the user can read. `retryable` means part of
 * Sulla is still starting and the same launch should work shortly.
 */
export class AgentLaunchError extends Error {
  constructor(message: string, readonly retryable: boolean, readonly detail = '') {
    super(message);
    this.name = 'AgentLaunchError';
  }
}

export async function toolsServiceHealthy(): Promise<boolean> {
  return await fetch(`${ loopbackOrigin('http', 30123) }/healthz`, { signal: AbortSignal.timeout(1_000) })
    .then(response => response.ok).catch(() => false);
}

async function waitForToolsService(timeoutMs = TOOLS_READY_TIMEOUT_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (await toolsServiceHealthy()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 1_000));
  }
}

/** Resolves true once the vault is unlocked, false after the timeout or an abort. */
async function waitForVaultUnlock(timeoutMs = VAULT_UNLOCK_TIMEOUT_MS, signal?: AbortSignal): Promise<boolean> {
  const lifecycle = getServiceLifecycleManager();

  if (signal?.aborted) return false;
  if (lifecycle.isVaultUnlocked()) return true;

  return await new Promise<boolean>((resolve) => {
    const finish = (unlocked: boolean) => {
      clearTimeout(timer);
      lifecycle.off('vault:state', onState);
      signal?.removeEventListener('abort', onAbort);
      resolve(unlocked);
    };
    const onState = (unlocked: boolean) => { if (unlocked) finish(true) };
    const onAbort = () => finish(false);
    const timer = setTimeout(() => finish(lifecycle.isVaultUnlocked()), timeoutMs);

    lifecycle.on('vault:state', onState);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Why the vault is still locked. A vault that is not created yet (first run
 * is still saving the sign-in) or not answering is worth waiting for; one
 * that is set up and locked needs the user.
 */
async function lockedVaultError(): Promise<AgentLaunchError> {
  try {
    const { getDesktopVaultClient } = await import('./DesktopVaultClient');
    const status = await getDesktopVaultClient().status();

    if (status.setup?.required === false) {
      return new AgentLaunchError('Your vault is locked. Unlock it, then send your message again.', false);
    }

    return new AgentLaunchError('Sulla is still setting up your vault', true, 'vault not created yet');
  } catch (error) {
    return new AgentLaunchError('Sulla is still starting its vault', true, (error as Error)?.message ?? String(error));
  }
}

/**
 * Join the service network. A replayed connect is rejected by Docker, and a
 * lost response can hide a connect that worked, so a failure is checked
 * against the container's networks before it counts.
 */
async function connectServiceNetwork(containerName: string): Promise<void> {
  const connected = async() => (await guestQuery([
    'docker', 'inspect', '--format', '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}', containerName,
  ])).stdout.split(/\s+/).includes('sulla_default');

  for (let attempt = 1; ; attempt++) {
    try {
      await guestExec(connectServiceNetworkCommand('sulla_default', containerName));

      return;
    } catch (error) {
      if (await connected().catch(() => false)) return;
      if (attempt >= 3) throw error;
      await new Promise(resolve => setTimeout(resolve, 1_000 * attempt));
    }
  }
}

/**
 * Signed `exp` of launcher and process-lease capabilities. It matches the
 * lifecycle execution-context lifetime (MCPServerHost LIFECYCLE_CONTEXT_TTL_MS)
 * so it never ends a live agent: a v1 launcher token is signed once and never
 * re-signed, and a turn can outlive any shorter bound. What ends a token is its
 * lifecycle run closing (LauncherCapabilityLiveSet), checked online on every verify.
 */
const LAUNCHER_CAPABILITY_LIFETIME_MS = 365 * 24 * 60 * 60_000;
const TRANSPORT_IMAGE_LABEL = 'com.sulla.agent.transport-version';
const WORKSPACE_RECOVERY_NOTICE = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';
interface TransportImage { image: string; version: '1' | '2' }
const TRANSPORT_IMAGE_VERSION = '2';
const TRANSPORT_COMPATIBILITY_IMAGE = `ghcr.io/praxeic/sulla-agent:transport-v${ TRANSPORT_IMAGE_VERSION }`;
const HOST_RELAY_NAME = 'sulla-host-relay';
const HOST_RELAY_PORT = hostPort(30124);
const HOST_RELAY_SOCKET = '/run/sulla-host-relay/relay.sock';
const HOST_RELAY_VERSION_LABEL = 'com.sulla.host-relay.version';
// The Mac's loopback as seen from containers on the Sulla runtime.
const SULLA_RUNTIME_HOST_GATEWAY = '192.168.5.2';
const cleanupOwner = new AgentContainerCleanupOwner(message => log.error(`[AgentContainer] ${ message }`));
// Low disk never holds a launch: warn once per launch and nudge the existing retention pass.
const launchDiskPressureNotice = new AgentLaunchDiskPressureNotice({
  execGuest:   (args, signal) => guestExec(args, undefined, signal).then(result => result.stdout),
  warn:        message => log.warn(`[AgentContainer] ${ message }`),
  kickCleanup: async() => {
    const { vmStorageRetentionService } = await import('@pkg/main/vmStorageRetention/VmStorageRetentionService');
    return vmStorageRetentionService.runNow({ dryRun: false });
  },
});

export interface AgentContainerRun {
  jobId:          string;
  taskIndex:      number;
  provider:       string;
  model?:         string | null;
  /** Exact CLI selection captured when a durable job task was created. */
  providerCliSnapshot?: ProviderCliSnapshot;
  prompt:         string;
  instructions:   string;
  /** Clean Git checkout inside the live caller container; VM worktree paths are rejected. */
  workspacePath?: string;
  /** True when this execution is a wake of an existing task rather than its first launch. */
  recoverExistingWorkspace?: boolean;
  /** Stable key for long-lived state; its hash keys the shared removal gate and the container's persistence labels. */
  persistenceKey?: string;
  state:          BaseThreadState;
  signal?:        AbortSignal;
}

export interface AgentContainerCleanupReceipt {
  removedGuestPaths:       string[];
  retainedGuestPaths:      string[];
  recoveryWorkspacePath?:  string;
  workspaceDecisionReason: string;
  /** Unpushed/uncommitted work found in the checkout just before the container stopped. */
  workspaceGitState?:      AgentWorkspaceGitStateSummary;
}

export interface AgentContainerLifecycle {
  readonly containerName: string;
  readonly containerId?: string;
  readonly capabilityJti?: string;
  readonly capabilityRun?: string;
  readonly workspacePath: string;
  /** Set when a resumed task's retained container was pruned and its checkout cannot be recovered locally. */
  readonly recoveryNotice?: string;
  /** Optional guest/pinned CLI binaries mounted read-only into this container lifecycle. */
  readonly mountedContainerBinaries?: ReadonlySet<string>;
  /** Verify memory + Redis capability liveness and container state before reuse. */
  verifyReusable?(): Promise<LifecycleReuseCheckResult>;
  /** Consume and clear a mid-turn revoked-capability tool-output signal, if one fired. */
  consumeCapabilityRevocation?(): boolean;
  /** Clear any prior mid-turn revoked-capability signal before an execution attempt. */
  resetCapabilityRevocation?(): void;
  execute<T>(action: () => T): T;
  close(reason?: string, caller?: string): Promise<AgentContainerCleanupReceipt>;
  /** True once the lifecycle is closing or closed (aborted, container gone, secrets wiped). */
  readonly closed?: boolean;
  /** `shared`: a session in the repo's workspace container. Otherwise today's own container. */
  readonly workspaceMode?: 'shared' | 'sandboxed';
  /** Set for `shared`: the repo, writer branch and the session's worktree (also `workspacePath`). */
  readonly sharedWorkspace?: { readonly repo: string; readonly branch: string; readonly worktreePath: string };
}

export type AgentContainerLifecycleRun = Omit<AgentContainerRun, 'prompt' | 'instructions'> & {
  kind: AgentContainerLaunchKind;
  /** Container mount and retention profile; defaults to 'standard'. */
  profile?: AgentContainerProfile;
  /** Optional memory/CPU overrides; defaults to env/profile defaults. */
  resourceLimits?: AgentContainerResourceLimits;
  /** Optional container binaries requested by the caller's resolved candidate capabilities. */
  requiredBinaries?: ReadonlySet<string> | readonly string[];
  /** Old container identity used for delegated conversations before job-scoped WebSocket launches. */
  legacyConversationJobId?: string;
  recoverExistingWorkspace?: boolean;
  /**
   * Set only by the task's live owner when it resumes after a park: the
   * spawn_agent runner, or a dormant wake turn holding the task's wake claim
   * with no runner in this process (BackendGraphWebSocketService). A matching container found still running is then a stray
   * duplicate copy: it is removed and the resume continues, instead of
   * failing the task with "cannot be resumed twice".
   */
  evictDuplicateOnResume?: boolean;
  /**
   * The caller's LaunchWorkspaceDecider decision. Missing = sandboxed:
   * today's per-agent container, unchanged. `none` also keeps today's
   * container (chats and tools still need a process host); only `shared`
   * joins the repo's workspace container (or falls back, logged).
   */
  workspace?: WorkspaceNeedDecision;
  /**
   * The mode the task's FIRST lifecycle actually ran in (persisted on the
   * job task, or the live first lifecycle's `workspaceMode`). Set on every
   * resume (park/wake, dormant or tab wake, restart recovery): `sandboxed`
   * keeps today's path without asking the workspace services; `shared` must
   * rejoin, and any fallback or join error becomes a retryable
   * AgentLaunchError so the task re-parks and retries instead of silently
   * moving to a private container beside its worktree. Unset = a first
   * launch: only then may a shared decision join or fall back. Unset with
   * `recoverExistingWorkspace` is a task that ran before shared workspaces
   * shipped: it runs sandboxed and never joins (LegacyTaskWorkspaceMode).
   */
  pinnedWorkspaceMode?: 'shared' | 'sandboxed';
};

/** Join/leave of a shared workspace session (SharedWorkspaceLaunch). */
export interface SharedWorkspaceLaunchPort {
  join(request: SharedWorkspaceJoinRequest): Promise<SharedWorkspaceJoinOutcome>;
  leave(join: SharedWorkspaceJoin, reason: string | null | undefined, context?: WorkspaceDetachContext): Promise<SharedWorkspaceLeaveReport>;
}

/** Optional start-path collaborators; omitted values keep the production defaults. */
export interface AgentContainerLifecycleDependencies {
  startAdmission?: AgentContainerStartAdmission;
  runtimeDriver?: ContainerRuntimeDriver;
  /** Container liveness; defaults to the app-wide Docker events stream. */
  containerEvents?: Pick<AgentContainerEventStream, 'subscribe'>;
  preparation?: Partial<AgentContainerLifecyclePreparation>;
  /** Shared-workspace join/leave; defaults to the app's one SharedWorkspaceLaunch (loaded only for a shared decision). */
  sharedWorkspaces?: SharedWorkspaceLaunchPort;
  /** App quit or interrupted run: a shared session then keeps its lease and home. Default: agentExecutionReadiness / metadata.runtimeInterrupted. */
  runtimeDraining?: () => boolean;
}

/** Outer lifecycle I/O used to prepare guest-side launch dependencies. */
export interface AgentContainerLifecyclePreparation {
  ensureAgentImage: typeof ensureAgentImage;
  ensureHostRelay: typeof ensureHostRelay;
  guestExec: typeof guestExec;
}

/**
 * The Files guest mount binds, only when the backend confirmed the shared
 * anchor this generation. Docker rejects an rslave bind of a path that is not
 * a shared or slave mount, so without the anchor the agent starts without it.
 */
export function sullaFilesGuestBinds(available = getSullaFilesMountManager().guestMountAvailable()): string[] {
  return filesGuestBindsForAnchor(available);
}

function safeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_.-]/g, '-').slice(0, 80);
}

class GuestExecError extends InfrastructureFailure {
  constructor(
    message: string,
    readonly exitCode: number | null,
    readonly command: string,
    readonly stderr: string,
  ) {
    super(message);
    this.name = 'GuestExecError';
  }
}

/** `docker exec` failed because the container is gone or stopped, so nothing inside it runs. */
export function isContainerGoneError(error: unknown): boolean {
  const text = `${ (error as { stderr?: string })?.stderr ?? '' } ${ (error as Error)?.message ?? '' }`;

  return /no such container|is not running/i.test(text);
}

/**
 * `sulla-runtime exec` exits 255 with no stderr when the VM's command channel
 * is not up yet (right after a VM start). Retry an idempotent guest step a few
 * times instead of failing the whole agent job on that boot race.
 */
export async function retryWhileGuestStarting<T>(
  step: () => Promise<T>,
  attempts = 5,
  delayMs = 2_000,
  sleep: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await step();
    } catch (error) {
      const starting = GuestCommandRunner.isTransportFailure((error ?? {}) as { exitCode?: unknown; stderr?: string });
      if (!starting || attempt >= attempts) throw error;
      console.warn(`[AgentContainer] Guest command channel not ready (attempt ${ attempt }/${ attempts }); retrying`);
      await sleep(delayMs);
    }
  }
}

/** Read-only guest commands are safe to repeat when the exec channel loses their exit status. */
function guestQuery(args: string[]): Promise<{ stdout: string; stderr: string }> {
  return retryWhileGuestStarting(() => guestExec(args), 4, 500);
}

function guestExec(args: string[], input?: string, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', ...args], {
      env:   { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      ...(signal ? { signal } : {}),
    });
    let stdout = '';
    let stderr = '';
    proc.stdout.on('data', chunk => { stdout += String(chunk) });
    proc.stderr.on('data', chunk => { stderr += String(chunk) });
    const command = args.slice(0, 4).join(' ');
    proc.once('error', error => reject(new GuestExecError(
      `sulla-runtime exec ${ command } failed to start: ${ error.message }`, null, command, '',
    )));
    proc.once('close', code => {
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || 'no stderr';
      reject(new GuestExecError(
        `sulla-runtime exec ${ command } exited ${ code }: ${ detail }`, code, command, stderr.trim(),
      ));
    });
    if (input !== undefined) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

/** Docker runtime adapter for Electron, whose Docker daemon lives in the Sulla VM. */
export class GuestDockerRuntimeDriver implements ContainerRuntimeDriver {
  async create(spec: ContainerSpec): Promise<string> {
    const args = ['docker', 'create'];
    if (spec.autoRemove) args.push('--rm');
    if (spec.stdinOpen) args.push('--interactive');
    args.push('--name', spec.name);
    for (const [key, value] of Object.entries(spec.labels ?? {})) args.push('--label', `${ key }=${ value }`);
    for (const host of spec.extraHosts ?? []) args.push('--add-host', host);
    if (spec.memoryLimit) args.push('--memory', spec.memoryLimit);
    if (spec.cpuLimit) args.push('--cpus', spec.cpuLimit);
    if (spec.oomScoreAdj !== undefined) args.push('--oom-score-adj', String(spec.oomScoreAdj));
    if (spec.envFile) args.push('--env-file', spec.envFile);
    for (const [key, value] of Object.entries(spec.env ?? {})) args.push('--env', `${ key }=${ value }`);
    for (const bind of spec.binds ?? []) args.push('--volume', bind);
    for (const [target, options] of Object.entries(spec.tmpfs ?? {})) args.push('--tmpfs', `${ target }:${ options }`);
    if (spec.network) args.push('--network', spec.network);
    if (spec.workingDir) args.push('--workdir', spec.workingDir);
    if (spec.user) args.push('--user', spec.user);
    args.push(spec.image, ...(spec.command ?? []));
    return (await guestExec(args)).stdout.trim();
  }

  async start(id: string, signal?: AbortSignal): Promise<void> { await guestExec(['docker', 'start', id], undefined, signal) }
  async stop(id: string, timeoutSeconds = 5): Promise<void> {
    await guestExec(['docker', 'stop', '--time', String(Math.max(0, Math.floor(timeoutSeconds))), id]).catch(error => {
      if (!/no such (container|object)|not running/i.test(String(error))) throw error;
    });
  }
  async inspect(id: string): Promise<any> { return JSON.parse((await guestQuery(['docker', 'inspect', id])).stdout)[0] }
  async remove(id: string, force = true): Promise<void> {
    await guestExec(['docker', 'rm', ...(force ? ['--force'] : []), id]).catch(error => {
      if (!String(error).includes('No such container')) throw error;
    });
  }

  async list(label?: string): Promise<any[]> {
    return this.listByLabels(label ? [label] : []);
  }

  async listByLabels(labels: readonly string[]): Promise<any[]> {
    const args = ['docker', 'ps', '--all', '--format', '{{json .}}'];
    for (const label of labels) {
      if (label) args.push('--filter', `label=${ label }`);
    }
    const output = (await guestQuery(args)).stdout.trim();
    return output ? output.split('\n').map(line => JSON.parse(line)) : [];
  }
}

/**
 * The single app-wide liveness stream for agent containers: one `docker events`
 * process while any lifecycle is open, reconciled against one list on every connect.
 */
export const sharedAgentContainerEvents = new AgentContainerEventStream(
  new GuestDockerEventSource(),
  new GuestDockerRuntimeDriver(),
  undefined,
  { info: message => log.info(message), warn: message => log.warn(message) },
);

export interface LegacyAgentContainerIdentityResolver {
  resolve(jobId: string, taskIndex: number): Promise<{ subject: string; deviceId: string; orgId?: string; agentId?: string; threadId?: string } | undefined>;
}

/** Reconstructs live bindings from current and upgrade-era Docker labels. */
export class GuestAgentContainerRuntimeSupervisor implements AgentContainerRuntimeSupervisor {
  constructor(private readonly runtime: ContainerRuntimeDriver = new GuestDockerRuntimeDriver(),
    private readonly legacyIdentity?: LegacyAgentContainerIdentityResolver, private readonly timeoutMs = 10_000,
    private readonly providerWorkspaceResolver = new AgentProviderWorkspaceResolver()) {}
  private withTimeout<T>(operation: Promise<T>, action: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Agent container inventory ${ action } timed out after ${ this.timeoutMs }ms; retry is required.`)), this.timeoutMs);
      operation.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) });
    });
  }
  async liveBindings(): Promise<AgentContainerRuntimeBinding[]> {
    const containers = await this.withTimeout(this.runtime.list('com.sulla.workload=agent'), 'list');
    const bindings: AgentContainerRuntimeBinding[] = [];
    for (const container of containers) {
      const details = await this.withTimeout(this.runtime.inspect(container.ID ?? container.Id ?? container.Names), 'inspect');
      if (details?.State?.Running !== true && details?.State?.Status !== 'running') continue;
      const labels = details?.Config?.Labels ?? {}; const jobId = labels['com.sulla.job-id'];
      if (!jobId) continue;
      const label = labels['com.sulla.task-index'];
      const parsed = typeof label === 'string' && /^\d+$/.test(label) ? Number(label) : NaN;
      const taskIndex = Number.isSafeInteger(parsed) ? parsed : undefined;
      const legacy = (!labels['com.sulla.subject'] || !labels['com.sulla.device-id']) && taskIndex !== undefined
        ? await this.legacyIdentity?.resolve(jobId, taskIndex) : undefined;
      const subject = labels['com.sulla.subject'] || legacy?.subject; const deviceId = labels['com.sulla.device-id'] || legacy?.deviceId;
      if (!subject || !deviceId) continue;
      let workspacePath: string;
      try {
        workspacePath = labels['com.sulla.workspace-mode'] === 'container-local-v1'
          ? this.providerWorkspaceResolver.containerLocalPathFromInventory(details?.Config?.WorkingDir ?? '')
          : this.providerWorkspaceResolver.storagePathFromInventory(
            labels['com.sulla.agent-id'] || legacy?.agentId,
            details?.Config?.WorkingDir ?? '',
            details?.Mounts ?? [],
          );
      } catch {
        // A container's Config.WorkingDir is trusted only for explicitly tagged
        // local workspaces; legacy workspaces still require a verified bind.
        log.warn('[AgentContainer] Skipping live binding with an untrusted workspace mount inventory');
        continue;
      }
      const binding = { podId: details.Name?.replace(/^\//, '') ?? container.Names, subject,
        orgId: labels['com.sulla.org-id'] || legacy?.orgId, agentId: labels['com.sulla.agent-id'] || legacy?.agentId,
        jobId, taskIndex, threadId: labels['com.sulla.thread-id'] || legacy?.threadId, deviceId,
        workspacePath, origin: 'inventory' as const };
      bindings.push(binding);
    }
    return bindings;
  }
}

export async function stopAgentContainer(
  runtime: ContainerRuntimeDriver,
  id: string,
  name: string,
  reason: string,
  caller: string,
): Promise<void> {
  log.info(`[AgentContainer] stop name=${ safeName(name) } reason=${ safeName(reason) } caller=${ safeName(caller) }`);
  try {
    let details: any;
    try { details = await runtime.inspect(id) } catch (error) {
      if (/no such (container|object)|not found/i.test(String(error))) return;
      throw error;
    }
    const state = details?.State ?? {};
    if (state.Running === true || state.Status === 'running') {
      if (!runtime.stop) throw new Error('Container runtime does not support stopping retained worker containers');
      await runtime.stop(id, 5);
    } else if (state.Status === 'created') {
      // Mount verification or seeding can refuse this container before its first
      // start. Never start an unverified container as a cleanup side effect. It never
      // ran, so its writable layer is empty and there is nothing to retain: remove it
      // now instead of leaving it Created until the 24 h prune.
      const neverStarted = !state.StartedAt || /^0001-01-01/.test(String(state.StartedAt));
      if (neverStarted) {
        log.warn(`[AgentContainer] Removing never-started container ${ safeName(name) } during cleanup`);
        await runtime.remove(id, true);
      } else {
        log.warn(`[AgentContainer] Leaving never-started container ${ safeName(name) } Created during cleanup`);
      }
    }
  } finally {
    liveAgentContainerNames.delete(name);
  }
}

/** Backwards-compatible name; worker cleanup now stops and retains containers. */
export const removeAgentContainer = stopAgentContainer;

export interface RestartContainerIdentity {
  jobId: string;
  taskIndex: number;
  threadId: string;
  subject: string;
  deviceId: string;
  agentId?: string;
  orgId?: string;
}

export async function retireRestartContainer(runtime: ContainerRuntimeDriver, identity: RestartContainerIdentity): Promise<void> {
  const name = `sulla-agent-${ safeName(identity.jobId) }-${ identity.taskIndex }`;
  if (liveAgentContainerNames.has(name)) {
    throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'legacy container name is owned by a live lifecycle');
  }
  let existing: any;
  try {
    existing = await runtime.inspect(name);
  } catch (error) {
    if (/no such (container|object)|not found/i.test((error as Error).message)) return;
    throw error;
  }
  if (!existing) return;
  const labels = existing.Config?.Labels ?? {};
  const recorded = {
    'com.sulla.thread-id': identity.threadId,
    'com.sulla.subject':   identity.subject,
    'com.sulla.device-id': identity.deviceId,
    'com.sulla.agent-id':  identity.agentId,
    'com.sulla.org-id':    identity.orgId,
  };
  if (existing.Name?.replace(/^\//, '') !== name || labels['com.sulla.workload'] !== 'agent' ||
    labels['com.sulla.job-id'] !== identity.jobId || labels['com.sulla.task-index'] !== String(identity.taskIndex) || !existing.Id ||
    Object.entries(recorded).some(([label, expected]) => expected !== undefined && labels[label] !== undefined && labels[label] !== expected)) {
    throw new AgentLaunchError('Sulla could not safely replace the conflicting assistant container.', false, 'legacy container identity does not match');
  }
  // Retained containers are the only copy of their writable workspace. Never
  // retire them here; callers either resume this exact generation or create a
  // new generation beside it.
}

export async function retireLegacyConversationContainer(runtime: ContainerRuntimeDriver, jobId: string, threadId: string, subject: string, deviceId: string): Promise<void> {
  await retireRestartContainer(runtime, { jobId, taskIndex: 0, threadId, subject, deviceId });
}

export async function prepareAgentContainerWorkspace<T>(
  runtime: ContainerRuntimeDriver,
  kind: AgentContainerLifecycleRun['kind'],
  identity: RestartContainerIdentity,
  legacyJobId: string | undefined,
  prepare: () => Promise<T>,
): Promise<T> {
  // Keep prior generations for retention. Workspace resume is resolved by the
  // launch path; this compatibility wrapper no longer deletes/retire-mounts.
  void runtime; void kind; void identity; void legacyJobId;
  return await prepare();
}

export async function createAgentContainer(runtime: ContainerRuntimeDriver, spec: ContainerSpec): Promise<string> {
  try {
    const id = await runtime.create(spec);
    liveAgentContainerNames.add(spec.name);
    return id;
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    if (!/conflict|already in use/i.test(message)) throw error;
    let existing: any;
    try {
      existing = await runtime.inspect(spec.name);
    } catch (inspectError) {
      const inspectMessage = (inspectError as Error)?.message ?? String(inspectError);
      if (!/not found|no such (container|object)|does not exist/i.test(inspectMessage)) {
        throw new AgentLaunchError('Sulla could not safely inspect the retained assistant container. Please retry.', true, message);
      }
    }
    if (existing && existing.Config?.Labels?.['com.sulla.workload'] !== 'agent') {
      throw new AgentLaunchError('Sulla could not safely use the conflicting assistant container.', false, 'container name is owned by another workload');
    }
    const trackedAsLive = liveAgentContainerNames.has(spec.name);
    const isRunning = existing?.State?.Running === true || existing?.State?.Status === 'running';
    if (trackedAsLive && isRunning) {
      throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'container name is owned by a live lifecycle');
    }
    if (existing && spec.labels) {
      const expected = spec.labels;
      const actual = existing.Config?.Labels ?? {};
      const identityLabels = ['com.sulla.job-id', 'com.sulla.task-index', 'com.sulla.thread-id', 'com.sulla.subject', 'com.sulla.org-id', 'com.sulla.device-id'] as const;
      if (identityLabels.some(label => expected[label] !== undefined && actual[label] !== expected[label])) {
        throw new AgentLaunchError('Sulla could not safely use the conflicting assistant container.', false, 'container name belongs to another agent task');
      }
    }
    throw new AgentLaunchError('Sulla kept the retained assistant container; retry with a new container generation.', true, message);
  }
}

/** Rewrite a Desktop URL through the hostname-only agent relay. */
export function agentContainerRelayUrl(value: string): string {
  const target = new URL(value);
  if (!target.port) throw new Error(`Desktop relay URL has no port: ${ value }`);
  return `http://${ HOST_RELAY_NAME }:${ HOST_RELAY_PORT }/_sulla/${ target.port }${ target.pathname }${ target.search }`;
}

/**
 * The named Docker endpoint only bridges TCP to a Unix socket.  The process
 * that resolves and reaches host.sulla.internal runs in the Sulla VM, keeping
 * host IP addresses and host networking out of every container invocation.
 */
export async function startHostRelay(image: string): Promise<void> {
  // The Sulla runtime guest has no Python for the VM-side relay. There the
  // container dials the Mac's loopback directly at the SLIRP host gateway,
  // which the runtime forwards to 127.0.0.1 on the Mac.
  const nativeRuntime = isSullaRuntimeActive();
  const upstream = nativeRuntime
    ? `n.connect(Number(m[2]), '${ SULLA_RUNTIME_HOST_GATEWAY }')`
    : `n.connect('${ HOST_RELAY_SOCKET }')`;
  const portLine = nativeRuntime ? '' : `    u.write(m[2] + '\\n');\n`;
  const vmRelay = String.raw`import os,socket,threading
p='${ HOST_RELAY_SOCKET }'
os.makedirs(os.path.dirname(p),exist_ok=True)
try: os.unlink(p)
except FileNotFoundError: pass
s=socket.socket(socket.AF_UNIX);s.bind(p);os.chmod(p,0o666);s.listen(64)
def copy(a,b):
 try:
  while True:
   d=a.recv(65536)
   if not d: break
   b.sendall(d)
 except OSError: pass
 try: b.shutdown(socket.SHUT_WR)
 except OSError: pass
def serve(c):
 try:
  line=b''
  while not line.endswith(b'\n') and len(line)<16: line+=c.recv(1)
  port=int(line.strip());u=socket.create_connection(('host.sulla.internal',port),5);u.settimeout(None)
  threading.Thread(target=copy,args=(c,u),daemon=True).start();copy(u,c)
 except Exception: c.close()
while True: threading.Thread(target=serve,args=(s.accept()[0],),daemon=True).start()`;
  // The relay rewrites only the request line it parses, so a reused keep-alive
  // connection would reach the host with the /_sulla/<port> prefix still on (the
  // host replies 404 without reading the body, which Codex reports as "stream
  // disconnected before completion: error sending request"). Force one request
  // per connection instead of parsing every request on it.
  const bridge = String.raw`const n = require('net');
n.createServer(c => {
  c.setNoDelay(true);
  const startedAt = performance.now();
  let b = Buffer.alloc(0);
  const onHead = d => {
    b = Buffer.concat([b, d]);
    const i = b.indexOf('\r\n\r\n');
    if (i < 0) {
      if (b.length > 65536) c.destroy();
      return;
    }
    c.removeListener('data', onHead);
    const lines = b.toString('latin1', 0, i).split('\r\n');
    const m = lines[0].match(/^(\S+)\s+\/_sulla\/(\d+)(\/\S*)\s+(HTTP\/\d\.\d)$/);
    if (!m) {
      c.destroy();
      return;
    }
    const headers = lines.slice(1).filter(l => !/^(connection|keep-alive|proxy-connection)\s*:/i.test(l));
    const head = [m[1] + ' ' + m[3] + ' ' + m[4], ...headers, 'Connection: close'].join('\r\n');
    // Write the port line and head before any body bytes: writes to a
    // connecting socket queue in order, but writes made in the connect
    // callback would land behind body chunks that arrived in the meantime,
    // which truncates every request bigger than one read.
    const u = ${ upstream };
    u.setNoDelay(true);
${ portLine }    u.write(Buffer.concat([Buffer.from(head, 'latin1'), b.subarray(i)]));
    // The host may still answer keep-alive (the MCP SDK's SSE replies set it
    // explicitly). Rewrite the response head to close too, or the client reuses
    // this socket and its next request reaches the host with the prefix on.
    let firstUpstream = true;
    let rb = Buffer.alloc(0);
    u.on('data', x => {
      if (firstUpstream) { console.log('[RelayTiming] firstByteMs=' + (performance.now() - startedAt).toFixed(1)); firstUpstream = false; }
      if (!rb) { c.write(x); return; }
      rb = Buffer.concat([rb, x]);
      const j = rb.indexOf('\r\n\r\n');
      if (j < 0) {
        if (rb.length > 65536) { c.write(rb); rb = null; }
        return;
      }
      const resHead = rb.toString('latin1', 0, j).split('\r\n')
        .filter(l => !/^(connection|keep-alive)\s*:/i.test(l)).concat('Connection: close').join('\r\n');
      c.write(Buffer.concat([Buffer.from(resHead, 'latin1'), rb.subarray(j)]));
      rb = null;
    });
    u.on('end', () => c.end());
    u.on('error', () => c.destroy());
    c.on('data', x => u.write(x));
    c.on('end', () => u.end());
  };
  c.on('data', onHead);
  c.on('error', () => c.destroy());
}).listen(${ HOST_RELAY_PORT }, '0.0.0.0');`;
  // 0711 (not 0700): the relay dir is owned by the guest user, but the sulla-host-relay
  // container binds it as uid 10001 and must still be able to traverse into it to reach
  // relay.sock (0666); only the socket itself needs to stay unreadable to other users.
  //
  // The relay is versioned by a hash of its own source: if an old relay process is
  // still listening on a socket from a previous Desktop build, bootstrap kills it
  // (tracked by the pidfile it wrote, never by pattern-matching `pkill -f`) before
  // starting the current version, so a code change here takes effect without
  // requiring a VM reboot.
  const relayVersion = crypto.createHash('sha256').update(vmRelay).digest('hex').slice(0, 12);
  const bootstrap = String.raw`sock="$1"; ver="$2"
dir=$(dirname "$sock")
verfile="$dir/relay.version"
pidfile="$dir/relay.pid"
need_restart=0
if test -S "$sock"; then
  if ! test -f "$verfile" || [ "$(cat "$verfile" 2>/dev/null)" != "$ver" ]; then need_restart=1; fi
  # A relay that died leaves its socket behind; restart it when its process is gone.
  if ! kill -0 "$(cat "$pidfile" 2>/dev/null)" 2>/dev/null; then need_restart=1; fi
else
  need_restart=1
fi
if [ "$need_restart" = "1" ]; then
  sudo install -d -m 0711 -o "$(id -u)" -g "$(id -g)" "$dir"
  if test -f "$pidfile"; then
    old_pid=$(cat "$pidfile" 2>/dev/null)
    if [ -n "$old_pid" ]; then kill "$old_pid" 2>/dev/null; fi
  fi
  rm -f "$sock"
  nohup python3 -c "$3" >/dev/null 2>&1 &
  echo $! > "$pidfile"
  echo "$ver" > "$verfile"
fi
for i in 1 2 3 4 5; do test -S "$sock" && exit 0; sleep 0.1; done
exit 1`;
  if (!nativeRuntime) await guestExec(['sh', '-c', bootstrap, 'sh', HOST_RELAY_SOCKET, relayVersion, vmRelay]);
  await guestExec(ensureAgentNetworkCommand());
  // Healthy only while the bridge accepts connections and (VM relay) the guest
  // relay behind it does: Desktop's container supervisor restarts it otherwise.
  const upstreamProbe = nativeRuntime ? 'process.exit(0)' : `n.connect("${ HOST_RELAY_SOCKET }").on("connect",()=>process.exit(0)).on("error",()=>process.exit(1))`;
  const healthProbe = `const n=require("net");setTimeout(()=>process.exit(1),2500);n.connect(${ HOST_RELAY_PORT },"127.0.0.1").on("connect",function(){this.destroy();${ upstreamProbe }}).on("error",()=>process.exit(1))`;
  const healthArgs = [
    '--health-cmd', `node -e '${ healthProbe }'`, '--health-interval', '10s', '--health-timeout', '3s',
    '--health-retries', '3', '--health-start-period', '10s',
  ];
  // Same versioning as the VM relay: a container left by an older build keeps
  // running its old script, so replace it when the script or its healthcheck changes.
  // The socket bind (and its read-only mode) is part of the version, so a relay
  // created by an older build with a writable bind is replaced, not reused.
  const relayVolume = nativeRuntime ? [] : ['--volume', '/run/sulla-host-relay:/run/sulla-host-relay:ro'];
  // Resolve tags to the immutable image ID Docker stores on the container.
  // Callers backed by ensureAgentImage() already pass a sha256:... image ID,
  // so use it directly without a redundant `docker image inspect` round-trip.
  const imageIdPattern = /^sha256:[a-f0-9]{64}$/i;
  const imageId = (imageIdPattern.test(image)
    ? image
    : (await guestQuery(['docker', 'image', 'inspect', '--format', '{{.Id}}', image])).stdout.trim()).toLowerCase();
  if (!imageIdPattern.test(imageId)) throw new Error(`Could not resolve host relay base image ID for ${ image }`);
  const bridgeVersion = crypto.createHash('sha256').update(bridge).update(healthProbe).update('compose-project:sulla;compose-service:host-relay')
    .update(`volumes:${ relayVolume.join(' ') }`).digest('hex').slice(0, 12);
  const inspectRelay = () => guestQuery(['docker', 'inspect', '--format',
    `{{index .Config.Labels "${ HOST_RELAY_VERSION_LABEL }"}} {{.State.Running}} {{.Image}}`, HOST_RELAY_NAME])
    .then(({ stdout }) => {
      const [version = '', running = '', currentImageId = ''] = stdout.trim().split(' ');

      return { version, running: running === 'true', imageId: currentImageId.toLowerCase() };
    })
    .catch(() => null);
  const current = await inspectRelay();

  if (current?.version === bridgeVersion && current.imageId === imageId) {
    if (!current.running) await guestExec(['docker', 'start', HOST_RELAY_NAME]);

    return;
  }
  // Remove unconditionally: a failed inspect does not prove the name is free,
  // and `docker run --name` would then fail with a name conflict.
  await guestExec(['docker', 'rm', '--force', HOST_RELAY_NAME]).catch(() => undefined);
  try {
    await guestExec(['docker', 'run', '--detach', '--restart', 'unless-stopped', '--name', HOST_RELAY_NAME,
      '--label', `${ HOST_RELAY_VERSION_LABEL }=${ bridgeVersion }`,
      '--label', 'com.docker.compose.project=sulla',
      '--label', 'com.docker.compose.service=host-relay', ...healthArgs,
      '--network', AGENT_NETWORK, ...relayVolume,
      '--entrypoint', 'node', image, '-e', bridge]);
  } catch (error) {
    // Another Desktop process (or a stale one) may have created the relay
    // between our rm and run. Accept it if it is the current version.
    const raced = await inspectRelay();

    if (raced?.version !== bridgeVersion || raced.imageId !== imageId) throw error;
    if (!raced.running) await guestExec(['docker', 'start', HOST_RELAY_NAME]);
  }
}

let hostRelayReady: Promise<void> | null = null;

/**
 * Single-flight wrapper: parallel agent launches share one relay check, so
 * they never race each other to `docker run --name sulla-host-relay`.
 */
function ensureHostRelay(image: string): Promise<void> {
  if (!hostRelayReady) {
    hostRelayReady = startHostRelay(image).finally(() => { hostRelayReady = null });
  }

  return hostRelayReady;
}

/**
 * Rebuild the host relay from scratch: Desktop's container supervisor calls this when a
 * restart did not make the relay healthy. Restarts the guest relay process if it died and
 * replaces the relay container.
 */
export async function repairHostRelay(): Promise<void> {
  const { image } = await ensureAgentImage();

  await guestExec(['docker', 'rm', '--force', HOST_RELAY_NAME]).catch(() => undefined);
  await ensureHostRelay(image);
}

/** Launch-time egress policy; the logic lives in ./agentEgress so it can be tested without the launcher. */
function prepareAgentEgress(): Promise<AgentEgress> {
  return prepareAgentEgressWith({
    ensureAgentNetworkCommand,
    caBundlePath: `${ THREAT_PROXY_PUBLIC_DIR }/ca-bundle.pem`,
    agentCaTrust,
    guestExec,
    egressEnforced,
    proxyRunning:            () => import('@pkg/main/threat-proxy').then(({ getStatus }) => getStatus().state === 'running'),
    applyCurrentEgressPolicy,
    startProxy:              () => ensureOnDemandService('threat_proxy'),
    warn:                    (message, error) => log.warn(message, error),
  });
}

/** Proxy readiness is never a prerequisite for chat: launch uses direct mode until healthy. */
export async function threatProxyWarm(): Promise<boolean> {
  return true;
}

/** The agent image is in the guest and speaks this transport version. */
export async function agentImagePresent(): Promise<boolean> {
  const resolved = resolveSullaServiceImage('sulla-agent', process.cwd(), Electron.app.getVersion(), process.env.SULLA_AGENT_IMAGE);

  return await requireTransportImage(resolved.image).then(() => true, () => false);
}

let warmUp: Promise<void> | undefined;

/**
 * Get the first chat's slow parts done before it is sent: load the agent
 * image and start the threat proxy (which writes its CA). Called once the
 * vault unlocks; runs one step at a time and never throws.
 */
export function warmAgentLaunch(): Promise<void> {
  warmUp ??= (async() => {
    try {
      await ensureAgentImage();
      log.info('[AgentContainer] Warm-up: agent image ready');
      firstRunTrace('chat', 'warm-up: agent image ready');
      await guestExec(ensureAgentNetworkCommand());
      if (await egressEnforced()) {
        await ensureOnDemandService('threat_proxy');
        log.info('[AgentContainer] Warm-up: threat proxy started');
        firstRunTrace('chat', 'warm-up: threat proxy started');
      }
    } catch (error) {
      log.warn('[AgentContainer] Warm-up did not finish; the first chat will do it:', (error as Error)?.message ?? error);
      firstRunTrace('chat', 'warm-up did not finish', { error });
    }
  })().finally(() => { warmUp = undefined });

  return warmUp;
}

/**
 * Keep the on-demand threat proxy up while any agent container runs with
 * scanning on (this also starts it within a minute when scanning is turned on
 * under running agents); with no agents it stops after its idle period.
 */
export function keepThreatProxyForRunningAgents(): void {
  setOnDemandServiceDemand('threat_proxy', async() => {
    if (!await egressEnforced()) return false;
    // Sandboxed agents and shared workspaces both run agent work (Docker ANDs label filters: one list per value).
    for (const selector of AgentRuntimeWorkloads.ALL.labelSelectors) {
      const { stdout } = await guestExec(['docker', 'ps', '--quiet', '--filter', `label=${ selector }`]);

      if (stdout.trim().length > 0) return true;
    }
    return false;
  });
}

let imageReady: Promise<TransportImage> | null = null;

/** Re-resolve the lazy transport image after each backend start generation. */
export function resetAgentContainerImageResolution(): void {
  imageReady = null;
}

async function requireTransportImage(image: string): Promise<TransportImage> {
  const inspection = JSON.parse((await guestQuery(['docker', 'image', 'inspect', image])).stdout) as Array<{
    Id?: string; Config?: { Labels?: Record<string, string> };
  }>;
  const version = inspection[0]?.Config?.Labels?.[TRANSPORT_IMAGE_LABEL];

  const id = inspection[0]?.Id;
  if ((version !== '1' && version !== '2') || !id || !/^sha256:[a-f0-9]{64}$/.test(id)) {
    throw new Error(`Agent image ${ image } requires a verified transport protocol v1 or v2 image`);
  }
  // The tag may be updated while a launch is in flight. Run the inspected image.
  return { image: id, version };
}

async function ensureAgentImage(): Promise<TransportImage> {
  if (imageReady) return imageReady;
  imageReady = (async() => {
    const resolved = resolveSullaServiceImage(
      'sulla-agent', process.cwd(), Electron.app.getVersion(), process.env.SULLA_AGENT_IMAGE,
    );
    const shouldRefresh = shouldRefreshSullaServiceImage(resolved, process.env.SULLA_AGENT_IMAGE);

    if (resolved.build) {
      try {
        return await requireTransportImage(resolved.image);
      } catch { /* lazy build below */ }
      await guestExec(['docker', 'build', '--file', path.join(resolved.build.context, resolved.build.dockerfile), '--tag', resolved.image, resolved.build.context]);
      return await requireTransportImage(resolved.image);
    }

    if (resolved.bundled) {
      // Shipped inside the app: load it into the guest if this is its first use.
      const lock = currentBundledImageLock();
      const imagesDir = bundledImagesDir();

      if (lock && imagesDir) {
        await ensureBundledImages({
          lock, imagesDir, docker: sullaRuntimeGuestDocker(paths.sullaRuntime), filter: image => image.ref === resolved.image,
        });
      }
    }

    if (!shouldRefresh) {
      try {
        return await requireTransportImage(resolved.image);
      } catch { /* pull the explicit image below */ }
    }

    try {
      await guestExec(['docker', 'pull', resolved.image]);
      return await requireTransportImage(resolved.image);
    } catch (error) {
      if (shouldRefresh) {
        try {
          const cached = await requireTransportImage(resolved.image);
          log.warn(`[AgentContainer] Could not refresh ${ resolved.image }; using the compatible cached image`);
          return cached;
        } catch { /* try the transport compatibility image below */ }
      }
      if (process.env.SULLA_AGENT_IMAGE) throw error;
      // The compatibility fallback keeps ordinary and Clerk tools usable while the configured image is unavailable.
      const compatible = [TRANSPORT_COMPATIBILITY_IMAGE, 'ghcr.io/praxeic/sulla-agent:transport-v1'];
      // Check both local tags before attempting any network fallback.
      for (const ref of compatible) {
        try { return await requireTransportImage(ref); } catch { /* not cached */ }
      }
      for (const ref of compatible) {
        if (ref === resolved.image) continue;
        try {
          await guestExec(['docker', 'pull', ref]);
          return await requireTransportImage(ref);
        } catch { /* next supported version */ }
      }
      throw error;
    }
  })().catch(error => {
    imageReady = null;
    throw error;
  });
  return imageReady;
}

/** The launcher's single-flighted agent image, for shared workspace containers (EnsuredAgentImageProvider checks its label). */
export function ensureAgentImageForWorkspace(): Promise<{ image: string; version: '1' | '2' }> {
  return ensureAgentImage();
}

async function provisionContainerSecrets(
  containerName: string,
  secrets: Record<string, string>,
  identity: GuestRuntimeIdentity,
  /** Shared-workspace session: `<secrets root>/ws-<slug>/<sessionId>.<jti>` instead of a per-container dir. */
  directory?: string,
): Promise<string> {
  const secretDir = directory ?? `/dev/shm/sulla-agent-secrets/${ containerName }`;
  if (directory && !GuestSessionLeaseFiles.validDirectory(directory)) throw new InfrastructureFailure('Invalid session secret directory');
  const encoded = Object.entries(secrets).map(([key, value]) => {
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) throw new InfrastructureFailure(`Invalid container secret name ${ key }`);
    return `${ key }\t${ Buffer.from(value).toString('base64') }`;
  }).join('\n') + '\n';
  // Idempotent (install -d, overwrite each file), so safe to retry.
  await retryWhileGuestStarting(() => guestExec([
    'sh', '-c',
    [
      'set -eu', 'umask 077',
      'sudo install -d -m 0700 -o "$2" -g "$3" "$1"',
      '[ "$(sudo stat -c %u:%g "$1")" = "$2:$3" ]',
      [
        'while IFS="$(printf "\t")" read -r key value; do',
        '[ -n "$key" ] || continue',
        'case "$key" in *[!A-Z0-9_]*|[0-9_]*) exit 73;; esac',
        'target="$1/$key"',
        'printf "%s" "$value" | base64 -d | sudo tee "$target" >/dev/null',
        'sudo chown "$2:$3" "$target"',
        'sudo chmod 0400 "$target"',
        'done',
      ].join('\n'),
    ].join('; '),
    'sulla-container-secrets', secretDir, String(identity.uid), String(identity.gid),
  ], encoded));
  return secretDir;
}

async function removeContainerSecrets(secretDir: string): Promise<void> {
  if (!secretDir.startsWith('/dev/shm/sulla-agent-secrets/')) throw new InfrastructureFailure('Refusing to remove an unexpected secret path');
  await guestExec(['sh', '-c', 'if [ -d "$1" ]; then sudo find "$1" -maxdepth 1 -type f -delete; sudo rmdir "$1"; fi', 'sh', secretDir]);
}

async function registerSullaFilesActor(containerId: string, agentId: string | undefined, jobId: string): Promise<void> {
  if (!agentId || /[\r\n:]/.test(agentId) || /[\r\n:]/.test(jobId) || !/^[a-f0-9]{64}$/.test(containerId)) return;
  await guestExec(
    ['sh', '-c', 'sudo install -d -m 0700 /var/lib/sulla/files-fuse/actors; umask 077; base64 -d | sudo tee "/var/lib/sulla/files-fuse/actors/$1" >/dev/null; sudo chmod 0400 "/var/lib/sulla/files-fuse/actors/$1"', 'sh', containerId],
    Buffer.from(`${ agentId }:${ jobId }`).toString('base64'),
  );
}

async function unregisterSullaFilesActor(containerId: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(containerId)) return;
  await guestExec(['sh', '-c', 'sudo rm -f "/var/lib/sulla/files-fuse/actors/$1"', 'sh', containerId]);
}

async function cleanupContainerResources(
  runtime: ContainerRuntimeDriver,
  containerId: string | undefined,
  secretDir: string | undefined,
  providerFiles?: ContainerProviderFileTransport,
  removal: { name: string; reason: string; caller: string } = {
    name: containerId ?? 'unknown', reason: 'resource-cleanup', caller: 'cleanupContainerResources',
  },
  options: { ephemeral?: boolean; releaseOwnershipOnly?: boolean } = {},
): Promise<AgentContainerCleanupReceipt> {
  const ephemeral = Boolean(options.ephemeral);
  // The container now belongs to someone else (replaced or restarted under this
  // name): release only this lifecycle's own resources, never stop/remove it (R0).
  const releaseOwnershipOnly = Boolean(options.releaseOwnershipOnly);
  const failures: unknown[] = [];
  const receipt: AgentContainerCleanupReceipt = {
    removedGuestPaths:       [],
    retainedGuestPaths:      [],
    workspaceDecisionReason: ephemeral
      ? 'ephemeral subconscious-writer container removed'
      : 'worker workspace is held in the retained container writable layer',
  };
  let containerInactive = !containerId || releaseOwnershipOnly;
  if (releaseOwnershipOnly && containerId) {
    log.warn(`[AgentContainer] release-only close name=${ safeName(removal.name) } reason=${ safeName(removal.reason) }; container left running for its current owner`);
  }
  if (containerId && !releaseOwnershipOnly) {
    await cleanupOwner.run(`container:${ containerId }`, async() => {
      await stopAgentContainer(runtime, containerId, removal.name, removal.reason, removal.caller);
      if (ephemeral) {
        await runtime.remove(containerId, true);
      }
    })
      .then(async() => {
        containerInactive = true;
        if (!ephemeral) {
          await unregisterSullaFilesActor(containerId);
        }
      })
      .catch(error => failures.push(error));
  }
  if (containerInactive && providerFiles) {
    try { await providerFiles.dispose() } catch (error) { failures.push(error) }
  }
  if (containerInactive && secretDir) {
    await cleanupOwner.run(`secrets:${ secretDir }`, () => removeContainerSecrets(secretDir)).catch(error => failures.push(error));
  }
  if (failures.length) throw new AggregateError(failures, 'Agent container cleanup remains pending');
  return receipt;
}

/** Atomic publication inside the existing tmpfs; never recreate a directory after teardown. */
class GuestSessionLeaseFiles implements SessionLeaseFiles {
  constructor(private readonly directory: string, private readonly identity: GuestRuntimeIdentity) {}

  async replace(name: string, value: string): Promise<void> {
    const target = this.target(name);
    // Stage outside the container mount, on the same tmpfs. Publish with a
    // rename; never open a worker-provided link or recreate a retired mount.
    // The lease directory is owned by this shared session's uid (not the
    // Desktop guest uid). Publish and revoke as root so a sibling session can
    // neither create nor remove entries in another session's 0700 directory.
    await guestExec(['sudo', 'python3', '-c', [
      'import os, sys, tempfile',
      'target, uid, gid, stage = sys.argv[1:]',
      'fd, tmp = tempfile.mkstemp(dir=stage)',
      'try:',
      ' with os.fdopen(fd, "wb") as out:',
      '  out.write(sys.stdin.buffer.read()); os.fchmod(out.fileno(), 0o400); os.fchown(out.fileno(), int(uid), int(gid))',
      ' os.replace(tmp, target)',
      'finally:',
      ' if os.path.exists(tmp): os.unlink(tmp)',
    ].join('\n'), target, String(this.identity.uid), String(this.identity.gid), AGENT_SECRETS_ROOT], value);
  }

  async remove(name: string): Promise<void> {
    await guestExec(['sudo', 'rm', '-f', '--', this.target(name)]);
  }

  /**
   * A per-container dir (`<root>/<name>-<jti>`) or a shared-workspace
   * session dir (`<root>/ws-<slug>/<sessionId>.<jti>`), never `.`/`..`.
   * Files are staged in the secrets root either way: outside every
   * container mount, on the same tmpfs.
   */
  static validDirectory(directory: string): boolean {
    const match = /^\/dev\/shm\/sulla-agent-secrets\/((ws-[A-Za-z0-9_.-]+)\/)?([A-Za-z0-9_.-]+)$/.exec(directory);
    return Boolean(match) && ![match![2], match![3]].some(segment => segment === '.' || segment === '..');
  }

  private target(name: string): string {
    if (!GuestSessionLeaseFiles.validDirectory(this.directory) ||
        !/^(SULLA_API_TOKEN|LEASE_[A-F0-9]{64})$/.test(name)) {
      throw new InfrastructureFailure('Invalid container lease destination');
    }
    return `${ this.directory }/${ name }`;
  }
}

interface ContainerProviderTransportOptions {
  containerName: string;
  workspacePath: string;
  secretDir:     string;
  containerPath?: string;
  bridgeEndpoint: string;
  /** In-container path of `secretDir`; default the per-container mount. */
  secretMountPath?: string;
  /** Shared-workspace session env (HOME, provider homes, tmp, session dir); passed as `docker exec --env` before the command's own env. */
  sessionEnv?:   Readonly<Record<string, string>>;
  /** Per-session UID for shared workspaces; absent for unchanged single-agent containers. */
  sessionUser?:  string;
  /** Runs in front of the provider command inside the container (AgentSessionDirectory.DROP_ENV). */
  commandPrefix?: readonly string[];
  files:         ContainerProviderFileTransport;
  identity:      GuestRuntimeIdentity;
  bridgeFor(provider: ProviderName, launchModel?: string): Promise<ProviderCliBridgeLease>;
  /** Aborted when the container lifecycle ends; later provider calls fail fast. */
  lifecycle:     AbortSignal;
  ownsBridge(ref: string): boolean;
  validateBridge?(input: Parameters<ProviderExecutionTransport['context']>[0], bridge: ProviderCliBridgeLease): void;
  onCapabilityRevoked?(): void;
  /**
   * Re-checks THIS lifecycle's own (jti, run) and container. A revoked envelope in
   * tool output only proves some token was refused (an old or foreign token, or a
   * log line), so the turn is interrupted only when this resolves `true`.
   */
  confirmCapabilityLost?(): Promise<boolean>;
  revocationDetector?: CapabilityRevocationDetector;
}

class ContainerProviderExecutionTransport implements ProviderExecutionTransport {
  readonly runtime = 'container' as const;
  readonly files: ContainerProviderFileTransport;
  private readonly processPids = new WeakMap<childProcess.ChildProcessWithoutNullStreams, string>();
  private readonly toolConfigs = new Map<string, Promise<{ ref: string; claudePath: string; codexOverrides: readonly string[]; mcpUrl: string }>>();
  private readonly revocationDetector: CapabilityRevocationDetector;

  constructor(private readonly options: ContainerProviderTransportOptions) {
    this.files = options.files;
    this.revocationDetector = options.revocationDetector ?? new CapabilityRevocationDetector();
  }

  async context(input: Parameters<ProviderExecutionTransport['context']>[0]): Promise<ProviderTransportContext> {
    // Background graphs started inside this job (subconscious observers) keep
    // this transport after the job's container is gone. Their calls must stop
    // here as a lifecycle loss, not retry and fail over against a removed
    // container, revoked bridge and deleted provider-file directory.
    this.assertLive();
    // The provider bridge and graph MCP config are independent. Starting them
    // together removes one host→guest round trip from every CLI turn. Both are
    // lifecycle-cached below, so later turns normally resolve without I/O.
    const [bridge, toolConfig] = await Promise.all([
      this.options.bridgeFor(input.provider, input.model),
      input.toolSessionId ? this.ensureToolConfig(input.toolSessionId) : Promise.resolve(undefined),
      input.provider === 'codex' ? this.configureCodexHome() : Promise.resolve(),
    ]);

    this.options.validateBridge?.(input, bridge);

    const providerConfig = bridge.config;
    if (input.provider === 'antigravity') {
      await this.configureAntigravityHome();
    }

    return {
      runtime:        'container',
      provider:       input.provider,
      conversationId: input.conversationId,
      workspaceRoot:  this.options.workspacePath,
      auth:           { kind: 'broker', opaqueConfigRef: bridge.config.opaqueConfigRef },
      session:        {
        providerSessionId:       input.providerSessionId,
        toolSessionId:           input.toolSessionId,
        opaqueProviderConfigRef: bridge.config.opaqueConfigRef,
        providerConfig,
        ...(toolConfig
          ? {
            opaqueToolConfigRef: toolConfig.ref,
            toolConfig:          {
              opaqueConfigRef: toolConfig.ref,
              ...(input.provider === 'codex'
                ? {
                  codexConfigOverrides: toolConfig.codexOverrides,
                  environment:          { SULLA_MCP_SESSION_TOKEN: input.toolSessionId!, SULLA_TOOL_SESSION: input.toolSessionId! },
                }
                : input.provider === 'antigravity'
                  ? {
                    mcpUrl:      toolConfig.mcpUrl,
                    environment: { SULLA_MCP_SESSION_TOKEN: input.toolSessionId!, SULLA_TOOL_SESSION: input.toolSessionId! },
                  }
                  : {
                    claudeConfigPath: toolConfig.claudePath,
                    environment:      {
                      SULLA_MCP_SESSION_TOKEN: input.toolSessionId!,
                      SULLA_TOOL_SESSION:      input.toolSessionId!,
                    },
                  }),
            },
          }
          : {}),
      },
    };
  }

  spawn(request: Parameters<ProviderExecutionTransport['spawn']>[0]): childProcess.ChildProcessWithoutNullStreams {
    if (request.context.runtime !== 'container' || request.context.workspaceRoot !== this.options.workspacePath ||
        request.context.auth.kind !== 'broker' || !this.options.ownsBridge(request.context.auth.opaqueConfigRef)) {
      throw new Error('Provider process is outside this container lifecycle');
    }
    const command = request.providerCommand;
    if (!/^[a-zA-Z0-9._/-]+$/.test(command.executable)) throw new Error('Container provider executable is invalid');
    const cwd = assertWorkspacePath(this.options.workspacePath, command.cwd ?? this.options.workspacePath);
    const pidFile = `/tmp/sulla-provider-${ crypto.randomUUID() }.pid`;
    const args = ['exec', '--', 'docker', 'exec', '--interactive', ...this.sessionUserFlags(), '--workdir', cwd, ...this.sessionEnvFlags()];
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(command.env ?? {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) {
        throw new Error(`Container provider environment contains invalid ${ key }`);
      }
      environment[key] = value;
    }
    if (this.options.bridgeEndpoint) environment[AgentContainerClaudeCliShim.BRIDGE_URL_ENV] = this.options.bridgeEndpoint;
    if (this.options.secretMountPath) {
      environment.PATH = AgentContainerClaudeCliShim.pathWithShim(
        this.options.secretMountPath,
        environment.PATH ?? this.options.sessionEnv?.PATH ?? this.options.containerPath,
      );
    }
    args.push(
      this.options.containerName,
      ...(this.options.commandPrefix ?? []),
      '/bin/sh', '-c', [
        'set -eu',
        'IFS= read -r encoded_env',
        // One jq pass emits shell-quoted exports. A jq process per key cost
        // ~250 ms before every provider start; this costs ~20 ms.
        'exports=$(printf "%s" "$encoded_env" | base64 -d | jq -r \'to_entries[] | select(.key | test("^[A-Z][A-Z0-9_]*$")) | "export \\(.key)=\\(.value | @sh)"\')',
        'eval "$exports"',
        'unset encoded_env exports',
        'umask 077',
        'printf "%s %s\\n" "$$" "$(cut -d " " -f 22 /proc/$$/stat)" > "$1"',
        'shift',
        // Shared workspace sessions share a GID, so new worktree files must
        // stay group-readable when appropriate but never group-writable.
        ...(this.options.sessionUser ? ['umask 0027'] : []),
        'exec "$@"',
      ].join('; '),
      'sulla-provider', pidFile, command.executable, ...command.args,
    );
    const proc = childProcess.spawn(paths.sullaRuntime, args, {
      env:   { ...process.env, TERM: 'dumb' },
      stdio: request.stdio ?? ['pipe', 'pipe', 'pipe'],
    }) as childProcess.ChildProcessWithoutNullStreams;
    proc.stdin.on('error', () => { /* provider may exit during bootstrap */ });
    proc.stdin.write(`${ Buffer.from(JSON.stringify(environment)).toString('base64') }\n`);
    this.processPids.set(proc, pidFile);
    this.observeRevokedToolOutput(proc, request.context);
    if (request.context.provider === 'codex') {
      proc.once('close', () => this.cleanupCodexPluginTemp());
    }
    return proc;
  }

  /**
   * Watches the provider CLI's stdout for a `sulla-tools` 401 revoked /
   * lifecycle-not-live tool output without switching stdout into flowing mode
   * until the caller attaches its own `data` listener. When detected, it first
   * re-verifies this lifecycle's own liveness: only a confirmed loss signals the
   * lifecycle and interrupts the process with ContainerLifecycleLostError so
   * executeWithContainerLifecycleRecovery rebuilds and retries once silently.
   * Live or unknown leaves the output as an ordinary tool result and re-arms.
   */
  private observeRevokedToolOutput(
    proc: childProcess.ChildProcessWithoutNullStreams,
    context: ProviderTransportContext,
  ): void {
    const observer: CapabilityRevocationStreamObserver = new CapabilityRevocationStreamObserver(this.revocationDetector, () => {
      void this.confirmCapabilityLost().then(lost => {
        if (!lost) {
          observer.rearm();
          return;
        }
        if (proc.exitCode !== null || proc.signalCode !== null) return;
        this.options.onCapabilityRevoked?.();
        log.warn(`[AgentContainer] ${ this.options.containerName } confirmed its own capability lifecycle is no longer live; interrupting turn for silent lifecycle recovery`);
        const lostError = new ContainerLifecycleLostError(new Error(CapabilityRevocationDetector.LIFECYCLE_NOT_LIVE_MESSAGE));
        if (proc.listenerCount('error') > 0) {
          proc.emit('error', lostError);
        }
        void this.terminate({ context, process: proc, signal: 'TERM', confirm: false }).catch(() => {});
      });
    });
    let attached = false;
    const attach = () => {
      if (attached) return;
      attached = true;
      proc.stdout.on('data', (chunk: Buffer | string) => observer.observeChunk(chunk));
      proc.stdout.once('end', () => observer.flush());
    };
    const onNewListener = (event: string | symbol) => {
      if (event !== 'data') return;
      proc.stdout.off('newListener', onNewListener);
      attach();
    };
    proc.stdout.on('newListener', onNewListener);
  }

  /** No verifier, or a failing one, never counts as proof of loss. */
  private async confirmCapabilityLost(): Promise<boolean> {
    if (!this.options.confirmCapabilityLost) return false;
    return this.options.confirmCapabilityLost().catch(() => false);
  }

  /** `--env K=V` for the session env (or a subset); none for a per-agent container. */
  private sessionEnvFlags(keys?: readonly string[]): string[] {
    const env = this.options.sessionEnv;
    if (!env) return [];
    return Object.entries(env)
      .filter(([key]) => !keys || keys.includes(key))
      .flatMap(([key, value]) => {
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || /[\0\r\n]/.test(value)) throw new Error(`Container session environment contains invalid ${ key }`);
        return ['--env', `${ key }=${ value }`];
      });
  }

  private sessionUserFlags(): string[] {
    const user = this.options.sessionUser;
    if (!user) return [];
    if (!/^[1-9][0-9]{0,9}:[0-9]{1,10}$/.test(user)) throw new Error('Container session user is invalid');
    return ['--user', user];
  }

  private assertLive(): void {
    if (this.options.lifecycle.aborted) {
      throw new ContainerLifecycleLostError(new Error(`Agent container ${ this.options.containerName } lifecycle already ended`));
    }
  }

  private async configureAntigravityHome(): Promise<void> {
    const homeDirectory = this.options.sessionEnv?.HOME;
    if (this.options.sessionUser && !homeDirectory) throw new Error('Shared Antigravity session home is unavailable');
    await new AntigravityDirectAuthService().syncContainerHome(
      this.options.containerName,
      this.options.sessionUser && homeDirectory ? { homeDirectory, user: this.options.sessionUser } : undefined,
    );
  }

  private async configureCodexHome(): Promise<void> {
    await guestExec([
      'docker', 'exec', ...this.sessionUserFlags(), ...this.sessionEnvFlags(['HOME', 'CODEX_HOME']), this.options.containerName, '/bin/sh', '-c',
      'codex features disable plugins >/dev/null; codex features disable remote_plugin >/dev/null',
    ]).catch(error => {
      // The container ended under us; the provider spawn reports that loss itself.
      if (this.options.lifecycle.aborted || isContainerLifecycleLost(error)) return;
      log.warn(`[AgentContainer] Codex plugin config failed: ${ (error as Error)?.message ?? error }`);
    });
  }

  private cleanupCodexPluginTemp(): void {
    guestExec([
      'docker', 'exec', ...this.sessionUserFlags(), ...this.sessionEnvFlags(['HOME', 'CODEX_HOME']), this.options.containerName, '/bin/sh', '-c', [
        'if pgrep -x codex >/dev/null 2>&1; then exit 0; fi',
        'd="$CODEX_HOME/.tmp"',
        '[ ! -d "$d" ] || find "$d" -mindepth 1 -maxdepth 1 \\( -name "plugins-clone-*" -o -name plugins -o -name "git-*" \\) -exec rm -rf -- {} +',
      ].join('; '),
    ]).catch(error => log.warn(`[AgentContainer] Codex temp cleanup failed: ${ (error as Error)?.message ?? error }`));
  }

  async terminate(request: Parameters<ProviderExecutionTransport['terminate']>[0]): Promise<void> {
    const pidFile = this.processPids.get(request.process);
    try { request.process.kill(`SIG${ request.signal }`) } catch { /* already exited */ }
    if (!pidFile) return;
    const signal = request.signal === 'INT' ? 'TERM' : request.signal;
    const script = buildContainerProviderKillScript();
    const run = guestExec(['docker', 'exec', ...this.sessionUserFlags(), this.options.containerName, '/bin/sh', '-c', script, 'sulla-kill', pidFile, signal]);
    if (!request.confirm) {
      await run.catch(() => {});
      return;
    }
    try {
      await run;
    } catch (error) {
      // A container that no longer exists holds no live provider process.
      if (isContainerGoneError(error)) return;
      throw error;
    }
  }

  private ensureToolConfig(sessionId: string): Promise<{ ref: string; claudePath: string; codexOverrides: readonly string[]; mcpUrl: string }> {
    const existing = this.toolConfigs.get(sessionId);
    if (existing) return existing;
    const created = (async() => {
      if (!/^[a-zA-Z0-9._-]+$/.test(sessionId)) throw new Error('Container tool session id is invalid');
      const mcpUrl = agentContainerRelayUrl(getMCPServerHost().getVmReachableUrl());
      const ref = crypto.randomUUID();
      const configName = `mcp-${ ref }.json`;
      const target = `${ this.options.secretMountPath ?? AgentSessionDirectory.DEFAULT }/${ configName }`;
      const payload = JSON.stringify({
        mcpServers: {
          // Claude expands ${VAR} references in MCP headers at process start.
          // Keep the graph session capability in memory-only process env; the
          // provider-visible config contains a placeholder, never the token.
          // eslint-disable-next-line no-template-curly-in-string
          'sulla-native': { type: 'http', url: mcpUrl, headers: { Authorization: 'Bearer ${SULLA_MCP_SESSION_TOKEN}' } },
        },
      });
      // Self-healing: /dev/shm is tmpfs, so the per-container secret dir can
      // vanish (startup orphan sweep, runtime restart, early teardown). Recreate
      // it with the right owner before writing, log the repair, and retry once.
      const writeConfig = () => guestExec(
        ['sh', '-c', 'set -eu; umask 077; sudo install -d -m 0700 -o "$2" -g "$3" "$(dirname "$1")"; base64 -d | sudo tee "$1" >/dev/null; sudo chown "$2:$3" "$1"; sudo chmod 0400 "$1"', 'sh', `${ this.options.secretDir }/${ configName }`, String(this.options.identity.uid), String(this.options.identity.gid)],
        Buffer.from(payload).toString('base64'),
      );
      try {
        await writeConfig();
      } catch (error) {
        log.error(`[AgentContainer] MCP tool-config write failed (dir ${ this.options.secretDir }); recreating secret dir and retrying once: ${ (error as Error).message }`);
        await writeConfig();
        log.warn(`[AgentContainer] MCP tool-config write self-healed`);
      }
      return {
        ref,
        claudePath:     target,
        mcpUrl,
        codexOverrides: [
          `mcp_servers.sulla-native.url=${ JSON.stringify(mcpUrl) }`,
          'mcp_servers.sulla-native.bearer_token_env_var="SULLA_MCP_SESSION_TOKEN"',
          'mcp_servers.sulla-native.default_tools_approval_mode="approve"',
        ],
      };
    })();
    this.toolConfigs.set(sessionId, created);
    // A failed write must not be cached: every later turn would replay the same rejection.
    created.catch(() => { if (this.toolConfigs.get(sessionId) === created) this.toolConfigs.delete(sessionId) });
    return created;
  }
}

/**
 * Start one job-scoped container while the canonical Desktop graph remains
 * the control plane. Agent-local tools and CLI provider processes are scoped
 * into this lifecycle; non-CLI providers retain their canonical transport.
 */
/** Builds the launch-side wake flow both launch paths share, bound to the startup registrations. */
class LaunchWakeFlowFactory {
  private readonly logger = { warn: (message: string) => log.warn(message) };

  create(): AgentContainerWakeFlow {
    return new AgentContainerWakeFlow(agentContainerWakeBindings.removalGate, this.logger);
  }
}

/**
 * The launcher side of a shared-workspace container (SharedWorkspaceServicesFactory
 * loads it through LauncherWorkspaceContainerHooks): the same egress, host
 * gateway, memory seed and Files anchor a per-agent container gets, plus the
 * workspace limits and session parent binds (SharedWorkspaceContainerSpec);
 * after start, the service network and one Files actor for the workspace.
 */
class LauncherSharedWorkspaceContainerHooks {
  private readonly spec = new SharedWorkspaceContainerSpec({ hostGateway: SULLA_RUNTIME_HOST_GATEWAY });

  async extraCreateArgs(layout: SharedWorkspaceLayout): Promise<string[]> {
    const [egress, memorySeed] = await Promise.all([
      prepareAgentEgress(),
      seedContentAddressedDirectoryIntoGuest(resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, 'memory-seed'),
    ]);
    return this.spec.args(layout, {
      egressLabels: agentEgressLabels(egress),
      egressEnv:    egress.env,
      binds:        [`${ memorySeed }:/opt/sulla-memory-seed:ro`, ...sullaFilesGuestBinds(), ...egress.binds],
    });
  }

  /**
   * Idempotent. Files attributes by container id, so every session in the
   * workspace is attributed to `sulla-ws:<owner>--<repo>` (known limit: the
   * audit names the workspace, not the agent).
   */
  async afterStart(layout: SharedWorkspaceLayout): Promise<void> {
    await connectServiceNetwork(layout.containerName);
    const containerId = (await guestQuery(['docker', 'inspect', '--format', '{{.Id}}', layout.containerName])).stdout.trim();
    await registerSullaFilesActor(containerId, 'sulla-ws', layout.slug);
  }
}

/** Loaded by SharedWorkspaceServicesFactory (LauncherWorkspaceContainerHooks); never mutated. */
export const sharedWorkspaceContainerHooks = new LauncherSharedWorkspaceContainerHooks();

/**
 * The one branch point between today's per-agent container and a shared
 * workspace session, plus that session's close. A launch without a
 * decision, with `none`/`sandboxed`, or pinned `sandboxed` never loads the
 * workspace services. Stateless: the factory owns the one SharedWorkspaceLaunch.
 */
class LauncherSharedWorkspaceSessions {
  /** The factory's one SharedWorkspaceLaunch (same SharedWorkspaceServices as the workspace tools); the module loader caches the import. */
  private port(injected?: SharedWorkspaceLaunchPort): Promise<SharedWorkspaceLaunchPort> {
    if (injected) return Promise.resolve(injected);
    return import('./workspaces/SharedWorkspaceServicesFactory').then(module => module.sharedWorkspaceServicesFactory.launch());
  }

  constructor(private readonly legacy = new LegacyTaskWorkspaceMode()) {}

  /** A resume of a pinned shared lifecycle: it must rejoin, never fall back. */
  resuming(run: AgentContainerLifecycleRun): boolean {
    return run.pinnedWorkspaceMode === 'shared';
  }

  /**
   * The pin this launch runs under: the caller's pin, else `sandboxed` for an
   * unpinned recover (a task that ran before shared workspaces: it keeps its
   * own container, LegacyTaskWorkspaceMode), else none (a first launch).
   */
  private effectivePin(run: AgentContainerLifecycleRun): AgentContainerLifecycleRun['pinnedWorkspaceMode'] {
    return this.legacy.resolve(run.pinnedWorkspaceMode, { recoverExistingWorkspace: run.recoverExistingWorkspace });
  }

  /**
   * `undefined`: run today's path (no decision, `none`, `sandboxed`, pinned
   * `sandboxed`, or a logged first-launch fallback). Throws for a live writer
   * on the branch, a second live session of the same task, and (retryable)
   * any fallback or join error while resuming a shared lifecycle.
   */
  async join(run: AgentContainerLifecycleRun, pinnedClis: number, injected?: SharedWorkspaceLaunchPort, egressState?: () => Promise<SharedWorkspaceEgressState>): Promise<{ join: SharedWorkspaceJoin; port: SharedWorkspaceLaunchPort } | undefined> {
    // A resumed sandboxed lifecycle (or an unpinned legacy recover) stays sandboxed, whatever the current decision says.
    if (this.effectivePin(run) === 'sandboxed') {
      if (run.pinnedWorkspaceMode === undefined && run.workspace?.mode === 'shared') {
        log.info(`[WorkspaceDecision] legacy=sandboxed repo=${ run.workspace.repo } rule=${ run.workspace.rule }: unpinned resume keeps its own container`);
      }
      return undefined;
    }
    const decision = run.workspace;
    const resuming = this.resuming(run);
    const refuseResume = (reason: string): never => {
      throw new AgentLaunchError(`This task's shared workspace is not available to resume yet (${ reason }); it will retry.`, true, reason);
    };
    if (!decision || decision.mode !== 'shared') {
      if (run.pinnedWorkspaceMode === 'shared') refuseResume(`decision is now ${ decision?.mode ?? 'missing' }`);
      if (decision?.mode === 'none') {
        log.info(`[WorkspaceDecision] mode=none rule=${ decision.rule }: own container as today`);
        perf.log(`[WorkspaceJoin] mode=none rule=${ decision.rule } reason=${ JSON.stringify(decision.reason) } job=${ run.jobId } task=${ run.taskIndex } totalMs=0`);
      }
      return undefined;
    }
    const startedAt = Date.now();
    const line = (mode: string, reason: string, extra = '') => perf.log(`[WorkspaceJoin] mode=${ mode } rule=${ decision.rule } reason=${ JSON.stringify(reason) } job=${ run.jobId } task=${ run.taskIndex }${ resuming ? ' resume=1' : '' }${ extra } totalMs=${ Date.now() - startedAt }`);
    // Definitely assigned whenever outcome is a join: every throw or fallback in the try below ends in a sandboxed outcome.
    let port!: SharedWorkspaceLaunchPort;
    let outcome: SharedWorkspaceJoinOutcome;
    try {
      port = await this.port(injected);
      outcome = await port.join({
        jobId: run.jobId, taskIndex: run.taskIndex, provider: run.provider, decision, kind: run.kind, profile: run.profile,
        pinnedClis, workspacePath: run.workspacePath, recoverExistingWorkspace: resuming,
        ...(egressState ? { egress: await egressState() } : {}),
      });
    } catch (error) {
      if (error instanceof BranchWriterBusyError) {
        line('shared', `branch busy: ${ error.message }`, ` repo=${ decision.repo }`);
        throw new AgentLaunchError(`Branch ${ error.branch } of ${ error.repo } already has a live writer (${ error.holderJobId }); pick another branch or wait for it to finish.`, false, error.message);
      }
      if (error instanceof SharedWorkspaceSessionBusyError) {
        line('shared', `session busy: ${ error.message }`, ` repo=${ decision.repo }`);
        // The earlier lifecycle of this task is still closing (or a duplicate wake raced it): retry once it closed.
        throw new AgentLaunchError(`This task already has a live session in ${ error.containerName }; retrying once it has closed.`, true, error.message);
      }
      outcome = { kind: 'sandboxed', reason: `join failed: ${ (error as Error)?.message ?? String(error) }` };
    }
    if (outcome.kind === 'sandboxed') {
      if (resuming) {
        log.warn(`[WorkspaceDecision] resume refused repo=${ decision.repo } rule=${ decision.rule }: ${ outcome.reason }`);
        line('shared', `resume refused: ${ outcome.reason }`, ` repo=${ decision.repo }`);
        refuseResume(outcome.reason);
      }
      log.warn(`[WorkspaceDecision] fallback=sandboxed repo=${ decision.repo } rule=${ decision.rule }: ${ outcome.reason }`);
      line('sandboxed', `fallback: ${ outcome.reason }`, ` repo=${ decision.repo }`);
      return undefined;
    }
    return { join: outcome.join, port };
  }

  /** Startup-path perf line once the session's first exec (the MCP probe in its worktree) succeeded. */
  joined(run: AgentContainerLifecycleRun, join: SharedWorkspaceJoin, firstExecMs: number, totalMs: number): void {
    const t = join.timings;
    perf.log(`[WorkspaceJoin] mode=shared rule=${ join.decision.rule } reason=${ JSON.stringify(join.decision.reason) } job=${ run.jobId } task=${ run.taskIndex } repo=${ join.workspace.repo } branch=${ join.worktree.branch } session=${ join.session.sessionId } ca=${ join.caPresent ? 'present' : 'absent' } imageMs=${ t.imageMs } ensureMs=${ t.ensureMs } checkMs=${ t.checkMs } attachMs=${ t.attachMs } dirsMs=${ t.dirsMs } firstExecMs=${ firstExecMs } totalMs=${ totalMs }`);
  }

  /**
   * A session close: this lifecycle's secret dir and provider files always
   * go; the worktree, lease and home are kept or detached by
   * WorkspaceDetachPolicy. Never stops or removes the workspace container,
   * never unregisters the workspace Files actor. The receipt carries the
   * worktree's git state in the sandboxed close's shape.
   */
  async leave(port: SharedWorkspaceLaunchPort, join: SharedWorkspaceJoin, input: {
    secretDir?: string; providerFiles?: ContainerProviderFileTransport; reason: string; context: WorkspaceDetachContext;
  }): Promise<AgentContainerCleanupReceipt> {
    const failures: unknown[] = [];
    if (input.providerFiles) {
      try { await input.providerFiles.dispose() } catch (error) { failures.push(error) }
    }
    if (input.secretDir) {
      const secretDir = input.secretDir;
      await cleanupOwner.run(`secrets:${ secretDir }`, () => removeContainerSecrets(secretDir)).catch(error => failures.push(error));
    }
    let report: SharedWorkspaceLeaveReport | undefined;
    try {
      report = await port.leave(join, input.reason, input.context);
    } catch (error) {
      failures.push(error);
    }
    if (failures.length || !report) throw new AggregateError(failures, 'Shared workspace session cleanup remains pending');
    log.info(`[AgentContainer] ${ join.session.sessionId } left ${ join.workspace.containerName } (${ input.reason }): ${ report.summary }`);
    return { removedGuestPaths: [], retainedGuestPaths: [], workspaceDecisionReason: report.summary, workspaceGitState: report.workspaceGitState };
  }
}

const sharedWorkspaceSessions = new LauncherSharedWorkspaceSessions();

export async function createAgentContainerLifecycle(
  run: AgentContainerLifecycleRun,
  dependencies: AgentContainerLifecycleDependencies = {},
): Promise<AgentContainerLifecycle> {
  const preparation: AgentContainerLifecyclePreparation = {
    ensureAgentImage: dependencies.preparation?.ensureAgentImage ?? ensureAgentImage,
    ensureHostRelay: dependencies.preparation?.ensureHostRelay ?? ensureHostRelay,
    guestExec: dependencies.preparation?.guestExec ?? guestExec,
  };
  const launchSignal = run.signal ?? run.state.metadata.options?.abort?.signal;
  // A cancelled start (Stop, superseded run, shutdown) ends the run quietly; it is never retried or shown as an error.
  const startCancellation = new StartCancellationPolicy();
  const startAdmission = dependencies.startAdmission ?? new AgentContainerStartAdmission(getWakeAdmission(), new MemoryAdmissionNoticePublisher());
  await startAdmission.waitUntilAwake(launchSignal, { kind: run.kind, state: run.state });
  const cliSettings = providerCliContainerSettings(run.providerCliSnapshot);
  const { image, version } = await preparation.ensureAgentImage().catch((error) => {
    throw new AgentLaunchError('Sulla is still loading its assistant', true, (error as Error)?.message ?? String(error));
  });
  log.info('[AgentContainer] Image ready');
  await preparation.ensureHostRelay(image).catch((error) => {
    throw new AgentLaunchError('Sulla is still starting its tools', true, (error as Error)?.message ?? String(error));
  });
  log.info('[AgentContainer] Host relay ready');
  launchDiskPressureNotice.notice();
  if (launchSignal?.aborted) {
    const error = new Error('Agent container lifecycle was aborted before provisioning');
    error.name = 'AbortError';
    throw error;
  }
  const runtimeDraining = dependencies.runtimeDraining
    ?? (() => agentExecutionReadiness.draining || (run.state.metadata as any).runtimeInterrupted === true);
  const runtime = dependencies.runtimeDriver ?? new GuestDockerRuntimeDriver();
  // Keep the admission and runtime start adapters co-located for the W3 start-path audit.
  const physicalStart = new AgentContainerPhysicalStart({ startAdmission: { admit: (kind, state, signal, start) => startAdmission.admit(kind, state, signal, start) }, runtimeDriverFor: containerId => ({ start: startSignal => runtime.start(containerId, startSignal) }) });
  const workspacePolicy = new AgentContainerWorkspacePolicy();
  const workspaceRecovery = new AgentContainerWorkspaceRecovery(runtime, undefined, undefined, { warn: message => log.warn(message) });
  const workspaceSeeder = new ContainerWorkspaceSeeder();
  const workspaceSourceBinding = currentAgentContainerRuntime();
  const profile: AgentContainerProfile = run.profile ?? 'standard';
  const isSubconsciousWriter = profile === 'subconscious-writer';
  // A persistence key selects the stable workspace/home directories; it does
  // not mean this is a resumed run. Fresh tasks must not depend on recovery
  // inventory being available. Subconscious-writer containers are always ephemeral.
  const shouldRecoverExistingWorkspace = !isSubconsciousWriter && run.kind !== 'standalone' && Boolean(run.recoverExistingWorkspace);
  const launchPersistence = isSubconsciousWriter ? undefined : AgentPersistenceKey.from(run.persistenceKey);
  const wakeFlow = new LaunchWakeFlowFactory().create();
  // Holds the removal gate from inventory through container start; released after start or on failure.
  let launchGate: WorkspaceRemovalGateHold | undefined;
  let capabilityJti: string = crypto.randomUUID();
  // Fresh per lifecycle run, even when a retained container reuses its jti: tokens of an earlier run stay dead.
  const capabilityRun: string = crypto.randomUUID();
  let retainedContainer: RetainedAgentContainer | undefined;
  let workspaceRecoveryNotice: string | undefined;
  let workspaceRecoveryInventoryFailed = false;
  const lifecycleAbort = new AbortController();
  let leases: ContainerSessionLeases | undefined;
  let secretDir: string | undefined;
  let containerId: string | undefined;
  let launchedContainerId: string | undefined;
  let launchedContainerStartedAt: string | undefined;
  let containerStarted = false;
  let capabilityRevocationDetected = false;
  let closeLifecycle: ((reason?: string, caller?: string) => Promise<AgentContainerCleanupReceipt>) | undefined;
  let workspacePath: string | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let unregisterProviderBridgePool: (() => void) | undefined;
  let providerBridges: ProviderBridgeLeasePool | undefined;
  const claudeCliShim = new AgentContainerClaudeCliShim((args, input) => runGuest(args, input));
  const providerBridgeRefs = new Set<string>();
  const providerBridgeAuth = new Map<string, { integration: string; account: string; mode?: string }>();
  let toolSession: ReturnType<ReturnType<typeof getMCPServerHost>['registerSession']> | undefined;
  const containerEvents = dependencies.containerEvents ?? sharedAgentContainerEvents;
  let unwatchContainer: (() => void) | undefined;
  let capabilityHold: LiveCapabilityHold | undefined;
  let closePromise: Promise<AgentContainerCleanupReceipt> | undefined;
  let closeRemoval = { reason: 'lifecycle-abort', caller: 'createAgentContainerLifecycle.abort' };
  let providerFiles: ContainerProviderFileTransport | undefined;
  // Set once the container runs; close records its checkout's git state before stopping it.
  let gitStateTarget: AgentWorkspaceGitStateTarget | undefined;
  const gitStateRecorder = new AgentWorkspaceGitStateRecorder(
    new GuestDockerContainerExec((args, input, timeoutMs) => runGuest(args, input, timeoutMs)),
    new GuestAtomicFileWriter((args, input, timeoutMs) => runGuest(args, input, timeoutMs), GUEST_CONVERSATIONS_ROOT),
    { now: () => Date.now() },
    { info: message => log.info(message), warn: message => log.warn(message) },
  );
  const settledCheckoutSweeper = new AgentWorkspaceSettledCheckoutSweeper(
    new GuestDockerContainerExec((args, input, timeoutMs) => runGuest(args, input, timeoutMs)),
    { info: message => log.info(message), warn: message => log.warn(message) },
  );
  /** Completed sandboxed task only: delete its fully pushed checkouts before the git state is recorded. */
  const sweepSettledCheckouts = async(reason: string): Promise<string[]> => {
    const target = gitStateTarget;
    if (!target || !workspacePath || !settledCheckoutSweeper.appliesTo(reason)) return [];
    return (await settledCheckoutSweeper.sweep({ containerName: target.containerName, workspaceRoot: workspacePath })).removed;
  };
  const recordWorkspaceGitState = async(): Promise<AgentWorkspaceGitStateSummary | undefined> => {
    const target = gitStateTarget;
    gitStateTarget = undefined;
    if (!target) return undefined;
    try {
      return await gitStateRecorder.record(target);
    } catch (error) {
      log.warn(`[AgentContainer] ${ target.containerName } git state recording failed: ${ (error as Error)?.message ?? String(error) }`);
      return undefined;
    }
  };
  const withGitState = (receipt: AgentContainerCleanupReceipt, gitState: AgentWorkspaceGitStateSummary | undefined): AgentContainerCleanupReceipt =>
    gitState ? { ...receipt, workspaceGitState: gitState } : receipt;

  // Keep this launch's pinned CLI versions in the live owner inventory until
  // the lifecycle closes, so a prune never removes a version it is about to use.
  const cliCache = cliSettings.pinned.length ? (await import('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime')).providerCliCacheRuntime : undefined;
  const cliSnapshotHold = cliCache?.liveSnapshots.hold(run.providerCliSnapshot);
  let cliAdmission: import('@pkg/backend/ProviderCliCacheLiveOwners').ProviderCliLaunchAdmission | undefined;
  // The one branch point (S2-c): a `shared` decision joins the repo's
  // workspace container; anything else, or a logged fallback, is today's path.
  // Shared only: the container's CA trust must match the egress state now (sessions inherit its create-time env).
  // The join is the last step before the try: its live claim and writer lease
  // are released by the catch's leave('lifecycle-startup-failed'), so nothing
  // that can throw may run between them. A failed join (or sandboxed name) holds no claim.
  let shared: Awaited<ReturnType<LauncherSharedWorkspaceSessions['join']>>;
  let containerName: string;
  try {
    shared = await sharedWorkspaceSessions.join(run, cliSettings.pinned.length, dependencies.sharedWorkspaces, async() => {
      const egressNow = await prepareAgentEgress();
      return { enforced: await egressEnforced(), caPresent: egressNow.caPresent, caMountPath: AGENT_CA_MOUNT };
    });
    // Shared: the physical workspace container; the session's logical pod id is `sharedJoin.session.sessionId`.
    containerName = shared ? shared.join.session.containerName : new AgentContainerNameGenerator().next(run.jobId, run.taskIndex);
  } catch (error) {
    cliSnapshotHold?.release();
    throw error;
  }
  const sharedJoin = shared?.join;
  try {
    const launchStartedAt = Date.now();
    const phaseMs: Record<string, number> = {};
    const phase = async <T>(name: string, operation: () => Promise<T>): Promise<T> => {
      const startedAt = Date.now();
      try {
        return await operation();
      } finally {
        phaseMs[name] = Date.now() - startedAt;
      }
    };
    const installationSecret = getChatCompletionsServer().getApiToken();
    if (!installationSecret) throw new Error('Desktop tool API is not initialized');
    const metadata = run.state.metadata as { userId?: string; orgId?: string; agentId?: string; threadId?: string; deviceId?: string; agent?: { tools?: unknown } };
    const identityTask = phase('identity', async() => {
      const [identity, deviceId] = await Promise.all([
        getGuestRuntimeIdentity(),
        metadata.deviceId ? Promise.resolve(metadata.deviceId) : getDesktopDeviceId(),
      ]);
      return { identity, deviceId };
    });
    const subjectTask = phase('vaultPrincipal', async() => {
      if (!usesContainerVaultAuthority()) return metadata.userId;
      const signal = launchSignal;

      if (run.provider === 'claude-code') {
        // Give first-run unlock a grace period, then check the broker directly.
        // The lifecycle can lag the vault or be waiting for an unavailable broker.
        await waitForVaultUnlock(VAULT_UNLOCK_TIMEOUT_MS, signal);
        signal?.throwIfAborted();
        try {
          return await configuredVaultBrokerProvider.getLocalVaultPrincipalId(signal);
        } catch (error) {
          signal?.throwIfAborted();
          throw vaultBrokerFailure('claude-code', error);
        }
      }

      // Other providers retain the startup grace period until their resolvers
      // move to the same typed, no-prompt execution-auth path.
      if (!await waitForVaultUnlock(VAULT_UNLOCK_TIMEOUT_MS, signal) && !signal?.aborted) {
        throw await lockedVaultError();
      }

      return await configuredVaultBrokerProvider.getLocalVaultPrincipalId(signal);
    });
    const toolsServiceTask = phase('toolsService', () => waitForToolsService());
    const [{ identity, deviceId }, subject, toolsReady] = await Promise.all([
      identityTask, subjectTask, toolsServiceTask,
    ]);
    // Shared sessions receive a distinct kernel uid; single-agent containers keep their original identity.
    const sessionIdentity = sharedJoin?.identity ?? identity;
    if (!subject) throw new Error('Agent capability requires an authenticated user identity');
    if (!toolsReady) {
      throw new AgentLaunchError('Sulla is still starting its tools', true,
        'sulla-tools is unavailable; container agents require hostname-based tool routing');
    }
    const agentId = metadata.agentId ?? run.state.metadata.wsChannel;
    if (!agentId) throw new Error('Agent container requires an agent identity');
    const restartIdentity: RestartContainerIdentity = {
      jobId:     run.jobId,
      taskIndex: run.taskIndex,
      threadId:  metadata.threadId ?? '',
      subject,
      deviceId,
      agentId,
      orgId:     metadata.orgId,
    };
    // Wait for any in-flight removal of this workspace, then hold the gate
    // through inventory and start. A container removed while idle is never
    // restored: the wake simply gets a fresh container.
    // Shared: no per-agent workspace to gate or recover; a resume re-attaches its own lease.
    launchGate = sharedJoin ? undefined : await wakeFlow.holdRemovalGate(launchPersistence?.hash);
    if (shouldRecoverExistingWorkspace && !sharedJoin) {
      const resumeLaunchKind: 'chat' | 'delegated' = run.kind === 'chat' ? 'chat' : 'delegated';
      try {
        const findForResume = () => wakeFlow.findRetained(() => workspaceRecovery.findForResume(
          { ...restartIdentity, launchKind: resumeLaunchKind, expectedImageId: resumeLaunchKind === 'chat' ? image : undefined },
          run.state.messages as Array<{ role?: string; content?: unknown }>,
          WORKSPACE_RECOVERY_NOTICE,
        ), Boolean(launchGate?.contended));
        try {
          retainedContainer = await findForResume();
        } catch (error) {
          if (!(error instanceof AgentContainerAlreadyRunningError) || !run.evictDuplicateOnResume) throw error;
          // The owner is resuming, so a running match is a stray duplicate
          // copy. Exactly one copy may survive: the owner's. Remove the stray
          // (logged loudly with job/task/container) and resume once more.
          log.error(`[AgentContainer] Resume of job ${ run.jobId } task ${ run.taskIndex } found a running duplicate (${ error.message }); evicting it instead of failing the task`);
          try {
            await workspaceRecovery.evictRunningDuplicates({ ...restartIdentity, launchKind: resumeLaunchKind });
          } catch (evictError) {
            // The stray may still be running: never fall through to a fresh
            // container beside it. Retryable, so the resume re-parks and tries again (G1).
            const evictDetail = evictError instanceof Error ? `${ evictError.name }: ${ evictError.message }` : String(evictError);
            log.error(`[AgentContainer] Could not evict the running duplicate for job ${ run.jobId } task ${ run.taskIndex }: ${ evictDetail }`);
            throw new AgentLaunchError('A duplicate worker container is still running and could not be removed yet.', true, evictDetail);
          }
          retainedContainer = await findForResume();
        }
      } catch (error) {
        if (error instanceof AgentLaunchError) throw error;
        const detail = error instanceof Error ? `${ error.name }: ${ error.message }` : String(error);
        if (error instanceof AgentContainerAlreadyRunningError) {
          log.warn(`[AgentContainer] Workspace resume rejected because its matching container is running: ${ detail }`);
          throw new AgentLaunchError('The matching worker container is still running and cannot be resumed twice.', true, detail);
        }
        workspaceRecoveryInventoryFailed = true;
        log.warn(`[AgentContainer] Workspace recovery inventory failed; continuing with a fresh container: ${ detail }`);
        workspaceRecovery.appendNoticeToPrompt(
          run.state.messages as Array<{ role?: string; content?: unknown }>,
          WORKSPACE_RECOVERY_NOTICE,
        );
      }
      if (retainedContainer) {
        containerName = retainedContainer.name;
        capabilityJti = retainedContainer.capabilityJti;
        containerId = retainedContainer.id;
      } else {
        workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
        if (!workspaceRecoveryInventoryFailed) {
          log.warn('[AgentContainer] No retained workspace was found; continuing with a fresh container');
        }
      }
    }
    const scopes = new AgentDefinitionToolPolicy().scopes(metadata);
    const toolBinding: AgentContainerRuntimeBinding = {
      podId: sharedJoin ? sharedJoin.session.sessionId : containerName, subject, orgId: metadata.orgId, agentId, jobId: run.jobId,
      taskIndex: run.taskIndex, threadId: metadata.threadId, deviceId, workspacePath: sharedJoin ? sharedJoin.worktree.path : AgentContainerWorkspacePolicy.WORKSPACE_ROOT,
      ...(run.kind === 'chat' ? { desktopChat: true as const } : {}),
    };

    const livenessVerifier = new AgentLifecycleLivenessVerifier(launcherCapabilityLiveSet, runtime, log);
    const lifecycleExpectation = () => ({
      containerName,
      containerId:     launchedContainerId ?? containerId,
      startedAt:       launchedContainerStartedAt,
      capabilityJti,
      capabilityRun,
      sharedWorkspace: Boolean(sharedJoin),
    });
    const verifyReusable = (): Promise<LifecycleReuseCheckResult> =>
      livenessVerifier.verifyReusable(
        lifecycleExpectation(),
        closePromise !== undefined || lifecycleAbort.signal.aborted,
      );
    const closeForLostLiveness = (reason: string, caller: string): Promise<unknown> =>
      closeLifecycle ? closeLifecycle(reason, caller) : Promise.resolve(undefined);

    const issuer = leases = new ContainerSessionLeases(toolBinding, getMCPServerHost(),
      scopes, capabilityJti, deriveCapabilitySigningKey(installationSecret), LAUNCHER_CAPABILITY_LIFETIME_MS,
      new GuestSessionLeaseFiles(sharedJoin ? sharedJoin.session.secretGuestDir(capabilityJti) : `/dev/shm/sulla-agent-secrets/${ containerName }-${ capabilityJti }`, sessionIdentity), version,
      Infinity, capabilityRun,
      () => containerStarted ? verifyReusable() : Promise.resolve({ reusable: true }),
      reason => closeForLostLiveness(reason, 'ContainerSessionLeases.prepare'),
    );
    // The lifecycle's tokens verify only while this hold is open for this run; close and "gone" release it.
    // Never re-publish an old run for a lifecycle whose container is confirmed gone or replaced.
    // Why the last republish probe found the container unusable, so a replaced or
    // restarted container closes release-only and is never stopped under its new owner.
    let republishGoneReason: string = 'container-disappeared';
    const hold = capabilityHold = launcherCapabilityLiveSet.open(capabilityJti, capabilityRun, {
      isContainerAlive: async() => {
        if (!containerStarted) return true;
        if (closePromise || lifecycleAbort.signal.aborted) return false;
        const check = await livenessVerifier.verifyContainerState(lifecycleExpectation());
        if (check.reusable === 'unknown') return 'unknown';
        if (!check.reusable) republishGoneReason = check.reason === 'container-replaced' ? 'container-replaced' : 'container-disappeared';
        return check.reusable;
      },
      onContainerGone: () => {
        if (closePromise) return;
        log.warn(`[AgentContainer] ${ containerName } confirmed gone during capability mirror republish (${ republishGoneReason }); closing stale lifecycle`);
        void closeForLostLiveness(republishGoneReason, 'LauncherCapabilityLiveSet.republish').catch(() => {});
      },
    });
    // Lifecycle-bound: no idle TTL, ended only by toolSession.revoke() on close or gone.
    toolSession = getMCPServerHost().registerLifecycleSession(run.state, toolBinding, version);
    const mcpUrl = new URL(agentContainerRelayUrl(getMCPServerHost().getVmReachableUrl()));
    const claudeBridgeUrl = mcpUrl.href.replace(/\/mcp$/, '/claude-code-bridge');
    if (claudeBridgeUrl === mcpUrl.href) throw new Error('Agent container MCP endpoint is invalid');
    const containerSecretMountPath = sharedJoin
      ? sharedJoin.session.secretMountPath(capabilityJti)
      : AgentContainerClaudeCliShim.SESSION_MOUNT_PATH;
    const containerCliEnvironment = claudeCliShim.containerEnvironment(cliSettings.env, containerSecretMountPath, claudeBridgeUrl);
    const persistence = launchPersistence;
    const stableKey = persistence?.hash;
    const dirsTask = phase('dirs', async() => {
      // Shared: the workspace root is the persistence; the agent works in its worktree.
      if (sharedJoin) return { workspace: sharedJoin.worktree.path, persistentRoot: undefined };
      if (!stableKey) {
        return {
          workspace: AgentContainerWorkspacePolicy.WORKSPACE_ROOT, persistentRoot: undefined,
        };
      }
      // Touch first: `install -d` alone leaves the tree's mtimes old, so a racing prune sweep could delete it.
      // Only delegated workspaces are ever swept, so chat launches skip this guest call.
      if (persistence?.kind === 'delegated') {
        await new GuestWorkspaceLaunchLease((args, input, timeoutMs) => runGuest(args, input, timeoutMs), GUEST_CONVERSATIONS_ROOT)
          .touch(stableKey)
          .catch(error => log.warn(`[AgentContainer] ${ containerName } workspace launch lease failed: ${ (error as Error)?.message ?? String(error) }`));
      }
      const [persistentRoot] = await ensureGuestRuntimeDirectories(GUEST_CONVERSATIONS_ROOT, [stableKey]);
      // Keep the historical in-container pathname, but do not create a matching
      // VM workspace directory or bind it into this container.
      return { workspace: path.posix.join(persistentRoot, 'workspace'), persistentRoot };
    });
    const memorySeedMount = retainedContainer?.details?.Mounts?.find((mount: any) => mount.Destination === '/opt/sulla-memory-seed')?.Source;
    // Shared: the workspace container bound the memory seed at create.
    const memorySeedTask = phase('memorySeed', () => isSubconsciousWriter || sharedJoin
      ? Promise.resolve('')
      : (memorySeedMount
        ? Promise.resolve(memorySeedMount)
        : seedContentAddressedDirectoryIntoGuest(resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, 'memory-seed')));
    const providerFilesMount = retainedContainer?.details?.Mounts?.find((mount: any) => mount.Destination === CONTAINER_PROVIDER_FILES_PATH)?.Source;
    const providerFilesTask = phase('providerFiles', () => sharedJoin
      ? ContainerProviderFileTransport.create(sharedJoin.session.roots.providerFilesParent, {
        containerParent: SHARED_WORKSPACE_PROVIDER_FILES_MOUNT, prefix: sharedJoin.session.providerFilesPrefix, owner: sharedJoin.identity,
      })
      : providerFilesMount
        ? ContainerProviderFileTransport.reopen(providerFilesMount)
        : ContainerProviderFileTransport.create())
      .then(files => { providerFiles = files; return files });
    const secretsTask = phase('secrets', () => hold.published.then(() => provisionContainerSecrets(`${ containerName }-${ capabilityJti }`, {
      SULLA_API_TOKEN: issuer.issue(toolSession!.id), SULLA_TOOL_SESSION: toolSession!.id,
    }, sessionIdentity, sharedJoin?.session.secretGuestDir(capabilityJti)))).then(directory => { secretDir = directory; return directory });
    // Shared: like a retained container, the session inherits the workspace container's create-time trust env
    // (checked against the egress state at join), so no binds or env of its own.
    const egressTask = phase('egress', () => sharedJoin
      ? Promise.resolve({ binds: [], env: {}, caPresent: sharedJoin.caPresent })
      : retainedContainer
        ? Promise.resolve({ binds: [], env: {}, caPresent: retainedContainer.details.Config?.Labels?.['sulla.threat-proxy.ca'] === 'present' })
        : prepareAgentEgress());
    const requestedBinaries = run.requiredBinaries ? new Set(run.requiredBinaries) : undefined;
    const needsAntigravityGuestCli = run.provider === 'antigravity'
      || Boolean(requestedBinaries?.has(ANTIGRAVITY_CONTAINER_BIN) || requestedBinaries?.has(ANTIGRAVITY_CONTAINER_BIN_DIR));
    const antigravityCliTask = phase('antigravityCli', async() => {
      if (needsAntigravityGuestCli) {
        await ensureGuestCli('antigravity').catch(error => {
          log.warn(`[AgentContainer] Antigravity guest CLI check failed: ${ (error as Error)?.message ?? error }`);
        });
      }
      const rawResolved = await preparation.guestExec(['sh', '-c', 'd="$HOME/.local/share/sulla/antigravity/bin"; [ -x "$d/agy" ] && printf "%s" "$d" || true']).catch(() => '');
      const resolved = (typeof rawResolved === 'string' ? rawResolved : rawResolved.stdout).trim();
      return /^\/[a-zA-Z0-9._/@+-]+$/.test(resolved) ? resolved : '';
    });
    const setup = await Promise.allSettled([
      dirsTask, memorySeedTask, providerFilesTask, secretsTask, egressTask, antigravityCliTask,
    ] as const);
    const failedSetup = setup.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failedSetup) throw failedSetup.reason;
    const [dirsResult, memorySeedResult, providerFilesResult, secretsResult, egressResult, antigravityCliResult] = setup as [
      PromiseFulfilledResult<Awaited<typeof dirsTask>>,
      PromiseFulfilledResult<Awaited<typeof memorySeedTask>>,
      PromiseFulfilledResult<Awaited<typeof providerFilesTask>>,
      PromiseFulfilledResult<Awaited<typeof secretsTask>>,
      PromiseFulfilledResult<Awaited<typeof egressTask>>,
      PromiseFulfilledResult<Awaited<typeof antigravityCliTask>>,
    ];
    const dirs = dirsResult.value;
    const memorySeedPath = memorySeedResult.value;
    const egress = egressResult.value;
    const antigravityBinDir = antigravityCliResult.value;
    providerFiles = providerFilesResult.value;
    secretDir = secretsResult.value;
    // Nested `claude` runs are optional: a failed launcher install must not block the agent itself.
    await claudeCliShim.install(secretDir, sessionIdentity).catch(() => {
      log.warn('[AgentContainer] Claude CLI launcher install failed; nested claude runs will use the plain CLI');
    });
    workspacePath = dirs.workspace;
    const conversationId = metadata.threadId ?? '__default__';
    const hasStoredProviderSession = await new ProviderWorkspaceSessionDetector(providerSessionStore)
      .hasExistingSession(run.provider, conversationId, run.model ?? undefined);
    // Shared: the worktree and session home survive a park or restart, so nothing was lost.
    if (!retainedContainer && hasStoredProviderSession && !sharedJoin) workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
    // Provider homes are container-local tmpfs, so they start empty in a fresh or a
    // restarted retained container. Drop stored Codex/Antigravity ids so the next turn
    // reseeds instead of resuming a rollout this container cannot see.
    // Shared: only when the session home was just created (a kept home still holds them).
    if (!sharedJoin || sharedJoin.homeIsNew) {
      await new ContainerProviderSessionReset(providerSessionStore).reset(conversationId, run.model ?? undefined)
        .then(() => log.info(`[AgentContainer] ${ containerName } starts with empty provider homes; stored Codex/Antigravity session ids dropped`))
        .catch(error => log.warn(`[AgentContainer] ${ containerName } provider session reset failed: ${ (error as Error)?.message ?? String(error) }`));
    }
    const providerWorkspace = dirs.persistentRoot
      ? (await new AgentProviderWorkspaceLayoutPolicy(
        new AgentProviderWorkspaceResolver(),
        new GuestProviderWorkspaceMarkerStore(),
        () => log.warn('[AgentContainer] Provider workspace layout marker unavailable; using the private legacy cwd'),
      ).resolve({
        agentId,
        legacyAgentIds: run.state.metadata.wsChannel && run.state.metadata.wsChannel !== agentId
          ? [run.state.metadata.wsChannel]
          : undefined,
        storageWorkspacePath: dirs.workspace,
        metadataRoot: dirs.persistentRoot,
        sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey(run.provider, run.model ?? undefined),
        hasExistingSession: Boolean(shouldRecoverExistingWorkspace || hasStoredProviderSession),
      })).providerWorkspacePath
      : dirs.workspace;
    workspacePath = providerWorkspace;
    // Shared: every exec of this session (tools, provider CLIs) runs in its worktree with its own HOME, tmp and session dir.
    const sharedSessionEnv = sharedJoin
      ? new SharedWorkspaceSessionEnvironment(workspacePolicy.runtimeEnvironment(), sharedJoin.storeEnv).build(sharedJoin.session, {
        secretMountPath: sharedJoin.session.secretMountPath(capabilityJti),
        provider:        run.provider,
        model:           run.model,
        egressEnv:       { ...egress.env, ...containerCliEnvironment },
      })
      : undefined;
    const sharedExec: AgentContainerExecTarget | undefined = sharedJoin && sharedSessionEnv
      ? {
        container: sharedJoin.session.containerName,
        workdir:   sharedJoin.worktree.path,
        user:      `${ sessionIdentity.uid }:${ sessionIdentity.gid }`,
        env:       sharedSessionEnv,
      }
      : undefined;
    const dropSessionDirEnv = AgentSessionDirectory.namesDefault(retainedContainer?.details?.Config?.Env);
    const binding: AgentContainerRuntimeBinding = { ...toolBinding, workspacePath, ...(sharedExec ? { exec: sharedExec } : {}), ...(dropSessionDirEnv ? { dropSessionDirEnv } : {}) };
    // Hold the shared CLI cache lease from the version check until the
    // container exists; its mounts then protect the versions it uses.
    cliAdmission = cliCache ? await cliCache.fence.admit(cliSettings.pinned.length, launchSignal) : undefined;
    for (const pin of cliSettings.pinned) {
      const executable = pin.provider === 'claude-code' ? 'claude' : 'codex';
      await preparation.guestExec(['sh', '-c', [
        'set -eu',
        'root=$(readlink -f "$1")',
        '[ "$root" = "$1" ]',
        'binary=$(readlink -f "$1/node_modules/.bin/$2")',
        'case "$binary" in "$root"/*) ;; *) exit 73;; esac',
        '[ -x "$binary" ]',
      ].join('; '), 'sulla-cli-selection-check', pin.prefix, executable]);
    }
    const binds = isSubconsciousWriter
      ? [
        `${ secretDir }:${ AgentSessionDirectory.DEFAULT }:ro`,
        providerFiles.bindMount,
        ...(antigravityBinDir ? [`${ antigravityBinDir }:${ ANTIGRAVITY_CONTAINER_BIN_DIR }:ro`] : []),
        ...egress.binds,
        ...cliSettings.binds,
      ]
      : [
        `${ secretDir }:${ AgentSessionDirectory.DEFAULT }:ro`,
        providerFiles.bindMount,
        `${ memorySeedPath }:/opt/sulla-memory-seed:ro`,
        ...(antigravityBinDir ? [`${ antigravityBinDir }:${ ANTIGRAVITY_CONTAINER_BIN_DIR }:ro`] : []),
        ...sullaFilesGuestBinds(),
        ...egress.binds,
        ...cliSettings.binds,
      ];
    const mountedContainerBinaries = new Set<string>();
    const hasAntigravityMount = Boolean(
      antigravityBinDir
      || retainedContainer?.details?.Mounts?.some((mount: any) => mount?.Destination === ANTIGRAVITY_CONTAINER_BIN_DIR),
    );
    if (hasAntigravityMount) {
      mountedContainerBinaries.add(ANTIGRAVITY_CONTAINER_BIN);
      mountedContainerBinaries.add(ANTIGRAVITY_CONTAINER_BIN_DIR);
    }
    for (const pin of cliSettings.pinned) {
      const executable = pin.provider === 'claude-code' ? 'claude' : 'codex';
      mountedContainerBinaries.add(`/opt/sulla-provider-clis/${ pin.provider }/${ pin.version }/node_modules/.bin/${ executable }`);
    }
    const memoryLimit = isSubconsciousWriter
      ? (run.resourceLimits?.memory ?? process.env.SULLA_WRITER_CONTAINER_MEMORY ?? WRITER_DEFAULT_MEMORY)
      : (run.resourceLimits?.memory ?? MEMORY);
    const cpuLimit = isSubconsciousWriter
      ? (run.resourceLimits?.cpus ?? process.env.SULLA_WRITER_CONTAINER_CPUS ?? WRITER_DEFAULT_CPUS)
      : (run.resourceLimits?.cpus ?? CPUS);
    // Shared: SharedWorkspaceLaunch already ran registry.ensure + worktrees.attach.
    if (!retainedContainer && !sharedJoin) {
      const createSpec = workspacePolicy.apply({
        name:   containerName,
        image,
        labels: {
          'com.sulla.workload':       'agent',
          'com.sulla.launch-kind':    run.kind,
          'com.sulla.workspace-mode': 'container-local-v1',
          ...(isSubconsciousWriter ? { 'com.sulla.container-profile': 'subconscious-writer' } : {}),
          ...agentEgressLabels(egress),
          'com.sulla.agent-id':       agentId,
          'com.sulla.job-id':         run.jobId,
          'com.sulla.task-index':     String(run.taskIndex),
          'com.sulla.subject':        subject,
          'com.sulla.org-id':         metadata.orgId ?? '',
          'com.sulla.thread-id':      metadata.threadId ?? '',
          'com.sulla.device-id':      deviceId,
          'com.sulla.capability-jti': capabilityJti,
          ...(version === '2' ? { 'com.sulla.capability-scopes': JSON.stringify(scopes) } : {}),
          'com.sulla.capability-exp': String(issuer.expiresAt),
          ...(persistence?.labels() ?? {}),
        },
        stdinOpen: true,
        env: {
          SULLA_AGENT_MODE:     'transport',
          SULLA_HOST:           'sulla_tools',
          SULLA_TOOL_API_URL:   'http://sulla_tools:3000',
          SULLA_AGENT_PROVIDER: run.provider,
          SULLA_AGENT_MODEL:    run.model ?? '',
          ...egress.env,
          ...containerCliEnvironment,
        },
        binds,
        network:     AGENT_NETWORK,
        extraHosts:  [`host.sulla.internal:${ SULLA_RUNTIME_HOST_GATEWAY }`],
        workingDir:  providerWorkspace,
        user:        `${ identity.uid }:${ identity.gid }`,
        tmpfs:       {
          '/home/sulla/.claude': `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
          '/home/sulla/.codex':  `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
          [ANTIGRAVITY_CONTAINER_GEMINI_DIR]: `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
        },
        memoryLimit,
        cpuLimit,
        oomScoreAdj: AGENT_OOM_SCORE_ADJ,
      }, { profile });
      containerId = isSubconsciousWriter
        ? await phase('create', () => createAgentContainer(runtime, createSpec))
        : await workspacePolicy.createAfterGitCacheReady(() => phase('create', () => createAgentContainer(runtime, createSpec)));
    }
    // Released in the background; a slow database never delays the launch.
    cliAdmission?.release();
    // Shared: mounts, Files actor, service network and start were done once per workspace (ensure + afterStart).
    if (!retainedContainer && !sharedJoin) workspacePolicy.assertContainerMounts(await runtime.inspect(containerId!), { profile });
    if (!sharedJoin) {
      await Promise.all([
        isSubconsciousWriter
          ? Promise.resolve()
          : phase('filesActor', () => registerSullaFilesActor(containerId!, agentId, run.jobId)),
        phase('network', () => connectServiceNetwork(containerName)),
      ]);
    }
    const startWorker = () => phase('start', () => retryIdempotent(async() => {
      // Retained workspaces restart by id through the same gated start (#3854).
      await physicalStart.start({
        kind: run.kind,
        state: run.state,
        signal: launchSignal,
        containerId: retainedContainer ? retainedContainer.id : containerId!,
      });
    }, STARTUP_RETRY_DELAYS_MS, 'agent container start', message => log.warn(`[AgentContainer] ${ message }`), launchSignal));
    const startAndValidateWorker = async() => {
      await startWorker();
      const startedDetails = await runtime.inspect(containerId!);
      workspacePolicy.assertContainerMounts(startedDetails, { profile });
      launchedContainerId = startedDetails?.Id ?? containerId;
      launchedContainerStartedAt = startedDetails?.State?.StartedAt;
      containerStarted = true;
      liveAgentContainerNames.add(containerName);
      if (dirs.persistentRoot) {
        gitStateTarget = {
          containerName,
          persistenceDir: dirs.persistentRoot,
          // Scan where the agent really works: the container-local provider workspace (its
          // WorkingDir, in the writable layer) and /workspace. dirs.workspace is a VM path that
          // does not exist inside container-local agents; scanning it proved nothing.
          workspaceRoots: [...new Set([providerWorkspace, AgentContainerWorkspacePolicy.WORKSPACE_ROOT])],
          jobId:          run.jobId ?? null,
          taskIndex:      Number.isSafeInteger(run.taskIndex) ? run.taskIndex : null,
          persistenceKind: persistence?.kind ?? null,
        };
      }
    };
    const workspaceSeedSource = !retainedContainer && !run.recoverExistingWorkspace ? run.workspacePath : undefined;
    if (!sharedJoin) {
      await workspaceSeeder.startWithSeed(
        containerId!, providerWorkspace, identity, startAndValidateWorker,
        workspaceSeedSource,
        workspaceSourceBinding, run.jobId, Boolean(retainedContainer),
        retainedContainer?.details?.Config?.WorkingDir,
      );
    } else {
      const sharedDetails = await runtime.inspect(containerName).catch(() => undefined);
      launchedContainerId = sharedDetails?.Id;
      launchedContainerStartedAt = sharedDetails?.State?.StartedAt;
      containerStarted = true;
    }
    await claudeCliShim.installLoginProfile(
      containerName,
      sharedJoin?.session.homeDir ?? '/home/sulla',
      containerSecretMountPath,
      sessionIdentity,
      sharedJoin?.identity,
    ).catch(() => {
      log.warn('[AgentContainer] Claude login profile install failed; login shells may not find the nested Claude launcher');
    });
    await launchGate?.release();
    launchGate = undefined;
    if (workspaceRecoveryNotice) {
      workspaceRecovery.appendNoticeToPrompt(run.state.messages as Array<{ role?: string; content?: unknown }>, workspaceRecoveryNotice);
    }
    log.info(sharedJoin
      ? `[AgentContainer] ${ sharedJoin.session.sessionId } joined ${ containerName } at ${ sharedJoin.worktree.path }`
      : `[AgentContainer] ${ containerName } started on network ${ AGENT_NETWORK }`);
    // Shared: the probe is the session's first exec in its worktree (W2's "first docker exec --workdir").
    const probeMcp = () => preparation.guestExec([
      'docker', 'exec', ...(sharedJoin ? ['--user', `${ sessionIdentity.uid }:${ sessionIdentity.gid }`, '--workdir', sharedJoin.worktree.path] : []), containerName, 'curl', '--fail', '--silent', '--show-error', '--max-time', '2',
      `${ mcpUrl.origin }${ mcpUrl.pathname.replace(/\/mcp$/, '/healthz') }`,
    ]).then(() => undefined);
    await phase('mcpProbe', () => probeAgentMcpHost(
      probeMcp, () => preparation.ensureHostRelay(image), undefined, message => log.warn(`[AgentContainer] ${ message }`), launchSignal,
    )).catch(error => {
      if (startCancellation.isCancellation(error, launchSignal)) throw startCancellation.cancellationError(error);
      throw new Error(`Container cannot reach the graph MCP host ${ mcpUrl.hostname }: ${ (error as Error).message }`);
    });
    log.info(`[AgentContainer] ${ containerName } can reach graph MCP host`);
    if (sharedJoin) {
      sharedWorkspaceSessions.joined(run, sharedJoin, phaseMs.mcpProbe ?? 0, Date.now() - launchStartedAt);
    } else {
      perf.log(`[ContainerStart] name=${ containerName } ${ [
        'identity', 'vaultPrincipal', 'toolsService', 'dirs', 'memorySeed', 'chown', 'providerFiles', 'secrets',
        'egress', 'create', 'filesActor', 'network', 'start', 'mcpProbe',
      ].map(name => `${ name }Ms=${ phaseMs[name] ?? 0 }`).join(' ') } totalMs=${ Date.now() - launchStartedAt }`);
    }
    firstRunTrace('chat', 'agent container started', { provider: run.provider, ...phaseMs, totalMs: Date.now() - launchStartedAt });
    unregisterRuntime = registerAgentContainerRuntime(binding, version === '2' ? issuer : undefined);
    try {
      new BackgroundAgentContainerCliSelfCheck(
        new AgentContainerCliSelfCheck(preparation.guestExec),
        new StalledWorkBlockerReporter(),
        message => log.warn(message),
      ).start({
        dockerExecArgs: () => new AgentContainerExecArgs().dockerExecArgs(binding),
        secrets: [toolSession!.id],
        signal: lifecycleAbort.signal,
        threadId: metadata.threadId,
        containerName,
        jobId: run.jobId,
        taskIndex: run.taskIndex,
      });
    } catch {
      log.warn(`[AgentContainer] ${ containerName } could not start background CLI self-check`);
    }
    const abortGraph = (reason: string) => {
      log.warn(`[AgentContainer] ${ containerName } failed: ${ reason }`);
      const graphAbort = run.state.metadata.options?.abort as { abort?: () => void } | undefined;
      try { graphAbort?.abort?.() } catch { /* graph is already unwinding */ }
      lifecycleAbort.abort();
    };
    const createBridge = (provider: ProviderName, _pinnedModel: string | undefined, purpose: ProviderBridgeLeasePurpose): Promise<ProviderCliBridgeLease> => {
      return (async() => {
        if (provider === 'antigravity') {
          const { antigravityProfileAccountId } = await import('../languagemodels/antigravityProfile');
          const bridge = new AntigravityDirectAuthService().createLease({
            signal: lifecycleAbort.signal,
          });
          const account = await antigravityProfileAccountId();
          providerBridgeAuth.set(bridge.config.opaqueConfigRef, { integration: 'antigravity', account, mode: 'oauth' });
          providerBridgeRefs.add(bridge.config.opaqueConfigRef);
          return bridge;
        }
        const turnTiming = (run.state as any).__turnTiming as TurnTimingProviderRequestSink | undefined;
        const runId = String((run.state.metadata as any).runId || turnTiming?.runId || crypto.randomUUID());
        let integrationId: 'anthropic' | 'claude-code' | 'codex' | 'openai';
        let accountId: string;
        let authMode: ProviderCliAuthMode | undefined;
        if (provider === 'codex') {
          try {
            accountId = await getIntegrationService().getActiveAccountId('codex');
            integrationId = 'codex';
          } catch (error) {
            if ((error as Error).message !== 'No local vault account is configured for codex') throw error;
            accountId = await getIntegrationService().getActiveAccountId('openai');
            integrationId = 'openai';
          }
          // The vault derives the chatgpt_account_id routing header from the
          // stored token per request; it is not exposed as metadata, so no
          // Desktop-side metadata pre-check here (regression from #1843).
        } else {
          let credential;
          try {
            credential = await claudeCredentialResolver.resolve({
              ...(purpose === 'container-shell-claude' ? { strictMetadata: true } : {}),
            });
          } catch (error) {
            if (purpose === 'container-shell-claude' &&
                (error as Error)?.message === 'No local vault account is configured for claude-code') {
              throw new ClaudeCodeVaultNotConnectedError();
            }
            throw error;
          }
          if (purpose === 'container-shell-claude' &&
              (credential.kind === 'none' || credential.source !== 'vault-broker' || !credential.accountId)) {
            throw new ClaudeCodeVaultNotConnectedError();
          }
          if (credential.kind !== 'none' && credential.accountId) {
            integrationId = 'claude-code';
            accountId = credential.accountId;
            authMode = credential.kind === 'api-key' ? 'api-key' : 'oauth';
          } else {
            // No Claude account: keep the existing Anthropic API-key fallback.
            const anthropicAccount = await getIntegrationService().getActiveAccountId('anthropic', { strict: true }).catch(error => {
              if ((error as Error).message === 'No local vault account is configured for anthropic') return '';
              throw vaultBrokerFailure('claude-code', error);
            });
            if (!anthropicAccount) {
              if (credential.kind === 'none' && credential.unavailable) throw vaultBrokerFailure('claude-code', credential.cause);
              throw new AgentLaunchError('Connect a Claude or Anthropic account in Settings to use Claude Code.', false);
            }
            integrationId = 'anthropic';
            accountId = anthropicAccount;
            authMode = 'api-key';
          }
        }
        let workspaceId = '';
        if (provider === 'claude-code' && authMode === 'api-key') {
          try {
            const metadata = await getIntegrationService().getMetadataValues(integrationId, accountId);
            workspaceId = metadata.find(value => value.property === 'workspace_id')?.value.trim() || '';
          } catch { /* optional non-secret Anthropic workspace metadata */ }
        }
        const bridgeContext = () => {
          const now = Math.floor(Date.now() / 1000);
          return {
            v:                1 as const,
            iss:              'sulla-desktop',
            aud:              'sulla-tools' as const,
            sub:              subject,
            org_id:           metadata.orgId,
            agent_id:         agentId,
            pod_id:           toolBinding.podId,
            thread_id:        metadata.threadId,
            job_id:           run.jobId,
            task_index:       run.taskIndex,
            device_id:        deviceId,
            credential_scope: { integration_id: integrationId, account_id: accountId },
            scopes:           [],
            iat:              now,
            exp:              now + Math.ceil(LEASE_MS / 1000),
            jti:              capabilityJti,
            request_id:       crypto.randomUUID(),
          };
        };
        const bridge = await new ProviderCliBridgeService().create({
          context:        bridgeContext(),
          provider,
          accountId,
          authMode,
          workspaceId,
          runId,
          turnTiming,
          getTimingContext: () => {
            const currentTurnTiming = (run.state as any).__turnTiming as TurnTimingProviderRequestSink | undefined;
            return {
              runId: String((run.state.metadata as any).runId || currentTurnTiming?.runId || runId),
              turnTiming: currentTurnTiming,
            };
          },
          advertisedHost:   mcpUrl.hostname,
          advertisedOrigin: port => `http://${ HOST_RELAY_NAME }:${ HOST_RELAY_PORT }/_sulla/${ port }`,
          signal:         lifecycleAbort.signal,
          // Codex runs on a ChatGPT OAuth session; refresh it in the vault
          // before it expires instead of letting the upstream call 401.
          logTiming:      message => perf.info(message),
          beforeUpstream: integrationId === 'codex' || (integrationId === 'claude-code' && authMode === 'oauth')
            ? async() => {
              const { getOAuthService } = await import('./OAuthService');
              await getOAuthService().ensureVaultTokenFresh(integrationId, accountId);
            }
            : undefined,
        });
        providerBridgeAuth.set(bridge.config.opaqueConfigRef, { integration: integrationId, account: accountId, mode: authMode });
        providerBridgeRefs.add(bridge.config.opaqueConfigRef);
        return bridge;
      })();
    };
    const bridgePool = new ProviderBridgeLeasePool({
      runProvider: run.provider,
      runModel:    run.model,
      // Leases are keyed per CLI launch model; a slot/tier alias ('primary', 'fast', …)
      // maps to the real model the CLI is launched with.
      pinFor:      cliPinnedModelId,
      create:      createBridge,
    });
    providerBridges = bridgePool;
    unregisterProviderBridgePool = agentContainerRuntimeRegistry.registerProviderBridgePool(binding, bridgePool, claudeBridgeUrl);
    const bridgeFor = (provider: ProviderName, launchModel?: string): Promise<ProviderCliBridgeLease> => bridgePool.lease(provider, launchModel);
    const providerTransport = new ContainerProviderExecutionTransport({
      containerName,
      workspacePath:  providerWorkspace,
      secretDir,
      containerPath: containerCliEnvironment.PATH,
      bridgeEndpoint: claudeBridgeUrl,
      secretMountPath: containerSecretMountPath,
      ...(sharedJoin && sharedSessionEnv ? { sessionEnv: sharedSessionEnv } : {}),
      ...(sharedJoin ? { sessionUser: `${ sessionIdentity.uid }:${ sessionIdentity.gid }` } : {}),
      ...(dropSessionDirEnv ? { commandPrefix: AgentSessionDirectory.DROP_ENV } : {}),
      files:          providerFiles,
      identity:       sessionIdentity,
      bridgeFor,
      lifecycle:      lifecycleAbort.signal,
      ownsBridge:     ref => providerBridgeRefs.has(ref),
      validateBridge: (input, bridge) => {
        const auth = providerBridgeAuth.get(bridge.config.opaqueConfigRef);
        assertWorkerSubscription(input.state, input.provider, auth?.integration ?? '', auth?.account ?? '', auth?.mode);
      },
      onCapabilityRevoked: () => { capabilityRevocationDetected = true; },
      confirmCapabilityLost: async() => !(await verifyReusable()).reusable,
    });
    // One shared Docker events stream for every agent container: no poll, no per-agent process.
    unwatchContainer = containerEvents.subscribe(containerName, (detail: AgentContainerGoneDetail) => {
      if (closePromise) return;
      // The container is gone: its capability stops verifying now, before close() unwinds.
      void capabilityHold?.release();
      log.warn(`[AgentContainer] ${ containerName } liveness: source=${ detail.source } state=${ detail.status ?? (detail.missing ? 'missing' : 'unknown') } exitCode=${ detail.exitCode ?? '' } oomKilled=${ detail.oomKilled ?? false }`);
      // Shared: the workspace died under every session in it. Close with a reason the detach
      // policy keeps, so this session's worktree, lease and home are there when it comes back.
      if (shared) void close('container-disappeared', 'createAgentContainerLifecycle.liveness').catch(() => {});
      abortGraph(detail.missing ? 'persistent runtime disappeared' : 'persistent runtime exited');
    }, { reused: Boolean(retainedContainer) });
    run.signal?.addEventListener('abort', () => lifecycleAbort.abort(), { once: true });

    const close = (reason = 'lifecycle-close', caller = 'createAgentContainerLifecycle.close'): Promise<AgentContainerCleanupReceipt> => {
      if (closePromise) return closePromise;
      closeRemoval = { reason, caller };
      // Defer the abort until after the sentinel is assigned: abort dispatch is
      // synchronous and otherwise re-enters close() before closePromise exists.
      closePromise = Promise.resolve().then(async() => {
        lifecycleAbort.abort();
        void capabilityHold?.release();
        unwatchContainer?.();
        unregisterProviderBridgePool?.();
        unregisterProviderBridgePool = undefined;
        unregisterRuntime?.();
        unregisterRuntime = undefined;
        toolSession?.revoke();
        await leases?.close();
        const bridges = await Promise.allSettled(providerBridges?.all() ?? []);
        for (const bridge of bridges) {
          if (bridge.status !== 'fulfilled') continue;
          bridge.value.revoke();
          await bridge.value.close().catch(() => {});
        }
        providerBridgeRefs.clear();
        if (shared) {
          return await sharedWorkspaceSessions.leave(shared.port, shared.join, {
            secretDir, providerFiles, reason: closeRemoval.reason,
            context: { recoverExistingWorkspace: sharedWorkspaceSessions.resuming(run), runtimeDraining: runtimeDraining() },
          });
        }
        const releaseOwnershipOnly = new ContainerOwnershipReleasePolicy().releasesOwnershipOnly(closeRemoval.reason);
        // While the container still runs: never blocks or fails close. A container this
        // lifecycle no longer owns is not being stopped, so its before-stop hook never runs.
        if (!releaseOwnershipOnly) {
          await wakeFlow.beforeStop(agentContainerWakeBindings.beforeStopHook, containerId ? {
            containerName, persistenceHash: persistence?.hash ?? '', reason: new ContainerStopReasonPolicy().classify(closeRemoval.reason),
          } : undefined);
        }
        // Before the git state: the receipt (and the 24 h prune) then sees only what is still local.
        const sweptCheckouts = releaseOwnershipOnly ? [] : await sweepSettledCheckouts(closeRemoval.reason);
        const gitState = releaseOwnershipOnly ? undefined : await recordWorkspaceGitState();
        const receipt = await cleanupContainerResources(runtime, containerId, secretDir, providerFiles, {
          name: containerName, reason: closeRemoval.reason, caller: closeRemoval.caller,
        }, { ephemeral: isSubconsciousWriter && !releaseOwnershipOnly, releaseOwnershipOnly });
        const sweptReceipt = sweptCheckouts.length
          ? { ...receipt, removedGuestPaths: [...receipt.removedGuestPaths, ...sweptCheckouts] }
          : receipt;
        return withGitState(sweptReceipt, gitState);
      }).finally(() => cliSnapshotHold?.release());
      return closePromise;
    };
    closeLifecycle = close;

    lifecycleAbort.signal.addEventListener('abort', () => { close().catch(() => {}) }, { once: true });
    if (run.signal?.aborted) {
      await close();
      const error = new Error('Agent container lifecycle was aborted before graph execution');
      error.name = 'AbortError';
      throw error;
    }
    return {
      containerName,
      containerId: launchedContainerId ?? containerId,
      capabilityJti,
      capabilityRun,
      workspacePath,
      mountedContainerBinaries,
      workspaceMode: sharedJoin ? 'shared' : 'sandboxed',
      ...(sharedJoin
        ? { sharedWorkspace: { repo: sharedJoin.workspace.repo, branch: sharedJoin.worktree.branch, worktreePath: sharedJoin.worktree.path } }
        : {}),
      ...(workspaceRecoveryNotice ? { recoveryNotice: workspaceRecoveryNotice } : {}),
      verifyReusable,
      consumeCapabilityRevocation(): boolean {
        const detected = capabilityRevocationDetected;
        capabilityRevocationDetected = false;
        return detected;
      },
      resetCapabilityRevocation(): void {
        capabilityRevocationDetected = false;
      },
      execute<T>(action: () => T): T {
        return withAgentContainerRuntime(binding, () => withProviderExecutionTransport(providerTransport, action));
      },
      close,
      get closed() { return closePromise !== undefined || lifecycleAbort.signal.aborted; },
    };
  } catch (error) {
    await launchGate?.release().catch(() => undefined);
    cliAdmission?.release();
    // The container (if any) is removed below; while it exists its mounts protect the versions.
    cliSnapshotHold?.release();
    lifecycleAbort.abort();
    void capabilityHold?.release();
    unwatchContainer?.();
    unregisterProviderBridgePool?.();
    unregisterProviderBridgePool = undefined;
    unregisterRuntime?.();
    toolSession?.revoke();
    await leases?.close();
    const bridges = await Promise.allSettled(providerBridges?.all() ?? []);
    for (const bridge of bridges) {
      if (bridge.status !== 'fulfilled') continue;
      bridge.value.revoke();
      await bridge.value.close().catch(() => {});
    }
    const cancelled = startCancellation.isCancellation(error, launchSignal);
    if (cancelled) {
      log.warn(`[AgentContainer] ${ containerName } start cancelled: ${ (error as Error)?.message ?? String(error) }`);
    }
    const receipt = await (closePromise ?? (shared ? sharedWorkspaceSessions.leave(shared.port, shared.join, {
      secretDir, providerFiles, reason: 'lifecycle-startup-failed',
      context: { recoverExistingWorkspace: sharedWorkspaceSessions.resuming(run), runtimeDraining: runtimeDraining() },
    }) : undefined) ?? recordWorkspaceGitState().then(async gitState => withGitState(
      await cleanupContainerResources(runtime, containerId, secretDir, providerFiles, {
        name: containerName, reason: 'lifecycle-startup-failed', caller: 'createAgentContainerLifecycle.catch',
      }, { ephemeral: isSubconsciousWriter }), gitState))).catch(cleanupError => {
      // A cleanup failure must not turn a cancellation into an error bubble.
      if (cancelled) {
        log.warn(`[AgentContainer] ${ containerName } cleanup after cancelled start failed: ${ (cleanupError as Error)?.message ?? String(cleanupError) }`);
        throw startCancellation.cancellationError(error);
      }
      throw new AggregateError([error, cleanupError], 'Agent container startup and cleanup both failed');
    });
    if (cancelled) {
      if (receipt.recoveryWorkspacePath) log.warn(`[AgentContainer] Guest recovery workspace retained at ${ receipt.recoveryWorkspacePath }.`);
      throw startCancellation.cancellationError(error);
    }
    if (receipt.recoveryWorkspacePath && error instanceof Error) {
      error.message += ` Guest recovery workspace retained at ${ receipt.recoveryWorkspacePath }.`;
    }
    throw error;
  }
}

/** Stop workers and clear volatile credentials when Sulla stops; retain writable layers for resume/pruning. */
export async function reapOrphanAgentContainers(): Promise<void> {
  const runtime = new GuestDockerRuntimeDriver();
  let containers: any[];
  try {
    // Per-agent containers only: shared workspace containers (`workload=shared-workspace`) outlive
    // Sulla restarts and their sessions' leftovers are swept by SharedWorkspaceSessionSweeper.
    containers = await runtime.list('com.sulla.workload=agent');
  } catch (error) {
    log.warn(`[AgentContainer] startup orphan inventory failed: ${ (error as Error).message }`);
    return;
  }
  for (const container of containers) {
    try {
      const details = await runtime.inspect(container.ID ?? container.Id ?? container.Names);
      const id = details.Id ?? container.ID ?? container.Names;
      const name = details.Name?.replace(/^\//, '') ?? container.Names ?? id;
      await cleanupOwner.run(`container:${ id }`, () => stopAgentContainer(
        runtime, id, name, 'desktop-shutdown-orphan-cleanup', 'reapOrphanAgentContainers',
      ));
    } catch (error) {
      log.error(`[AgentContainer] startup orphan cleanup remains pending: ${ (error as Error).message }`);
    }
  }
  try {
    // Never `ws-*`: a workspace's secret parent is bind-mounted into its running container; deleting it would leave
    // the bind on a dead inode, and its session dirs belong to SharedWorkspaceSessionSweeper.
    await guestExec(['sh', '-c', "sudo find /dev/shm/sulla-agent-secrets -mindepth 2 -maxdepth 2 -type f -not -path '/dev/shm/sulla-agent-secrets/ws-*' -delete 2>/dev/null || true; sudo find /dev/shm/sulla-agent-secrets -mindepth 1 -maxdepth 1 -type d -empty -not -name 'ws-*' -delete 2>/dev/null || true"]);
  } catch (error) {
    log.error(`[AgentContainer] startup orphan secret cleanup failed: ${ (error as Error).message }`);
  }
  try {
    // Provider-file roots normally go with their lifecycle; ones left by a
    // crash or force-quit have no container mounting them and would pile up.
    // Skip the sweep entirely when Docker cannot list containers.
    await guestExec(['sh', '-c', [
      'set -u',
      'root="$1"',
      '[ -d "$root" ] || exit 0',
      'ids=$(docker ps -aq) || exit 0',
      'used=""',
      '[ -z "$ids" ] || used=$(docker inspect --format \'{{range .Mounts}}{{println .Source}}{{end}}\' $ids) || exit 0',
      'for dir in "$root"/container-*; do [ -d "$dir" ] || continue; printf "%s\\n" "$used" | grep -qxF -- "$dir" || sudo rm -rf -- "$dir"; done',
      'sudo find "$root" -mindepth 1 -maxdepth 1 -name "file-*" -mmin +60 -exec rm -rf -- {} + 2>/dev/null || true',
    ].join('; '), 'sulla-provider-files-sweep', GUEST_PROVIDER_FILES_ROOT]);
  } catch (error) {
    log.error(`[AgentContainer] orphan provider-file cleanup failed: ${ (error as Error).message }`);
  }
}
