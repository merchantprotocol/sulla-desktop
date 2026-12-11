// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';
import crypto from 'node:crypto';
import * as path from 'node:path';

import Electron from 'electron';
import { InfrastructureFailure } from '../languagemodels/providerRecovery';

import { AgentContainerCleanupOwner } from './AgentContainerCleanup';
import { AgentDefinitionToolPolicy } from './AgentDefinitionToolPolicy';
import { agentEgressLabels, prepareAgentEgress as prepareAgentEgressWith, type AgentEgress } from './agentEgress';
import {
  AgentProviderWorkspaceLayoutPolicy,
  AgentProviderWorkspaceResolver,
  GuestProviderWorkspaceMarkerStore,
  ProviderWorkspaceSessionDetector,
} from './AgentProviderWorkspace';
import { AgentContainerWorkspacePolicy } from './AgentContainerWorkspacePolicy';
import { AgentContainerAlreadyRunningError, AgentContainerNameGenerator, AgentContainerWorkspaceRecovery, type RetainedAgentContainer } from './AgentContainerWorkspaceRecovery';
import { probeAgentMcpHost, retryIdempotent, STARTUP_RETRY_DELAYS_MS } from './AgentContainerStartupRetry';
import { currentAgentContainerRuntime, registerAgentContainerRuntime, withAgentContainerRuntime, type AgentContainerRuntimeBinding, type AgentContainerRuntimeSupervisor } from './AgentContainerRuntimeRegistry';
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
import { AgentWorkspaceResumeEvidenceFinder, AgentWorkspaceRestorer, AgentWorkspaceWakeSession } from './AgentWorkspaceRestorer';
import {
  agentWorkspaceRestoreBindings,
  ContainerGitRepoCloner,
  DesktopRestoreGitCredentials,
  GuestDockerRestoreCommands,
  ContainerGitBundleRestorer,
  GuestDockerFileStreamCommands,
  GuestWorkspaceGitStateReceiptReader,
  SavedBundleFileVerifier,
} from './AgentWorkspaceRestorePorts';
import { AgentWorkspaceRestoreWakeFlow, ContainerStopReasonPolicy } from './AgentWorkspaceRestoreWakeFlow';
import { GitMirrorCache } from './gitCache/GitMirrorCache';
import { CONTAINER_GIT_CACHE_ROOT } from './gitCache/GitCachePaths';
import { withGitHubBrokerRemote } from '../tools/github/gitBrokerTransport';
import { RunActivity } from './RunActivity';
import { runTools } from './RunToolTracker';
import { getServiceLifecycleManager } from './ServiceLifecycleManager';
import { getWebSocketClientService } from './WebSocketClientService';
import { ProviderCliBridgeService, usesContainerVaultAuthority, type ProviderCliAuthMode, type ProviderCliBridgeLease, configuredVaultBrokerProvider } from '../../vault-broker';
import type { TurnTimingProviderRequestSink } from './TurnTiming';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
  type ProviderName,
  type ProviderTransportContext,
} from '../languagemodels/ProviderExecutionTransport';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import { AntigravityProviderBridge } from '../languagemodels/AntigravityProviderBridge';
import { ANTIGRAVITY_CONTAINER_BIN_DIR, ANTIGRAVITY_CONTAINER_GEMINI_DIR } from '../languagemodels/antigravityCliConfig';
import { ContainerLifecycleLostError, isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { providerSessionStore } from '../languagemodels/providerSessionStore';
import { ProviderBridgeLeasePool } from './ProviderBridgeLeasePool';
import { waitForDiskFloor } from './AgentLaunchDiskFloor';
import { claudeCredentialResolver } from '../languagemodels/credentials/ClaudeCredentialResolver';
import { vaultBrokerFailure } from '../languagemodels/failures';
import { assertWorkerSubscription } from '../languagemodels/workerSubscriptionGuard';
import { providerCliContainerSettings, type ProviderCliSnapshot } from '@pkg/shared/providerCliSelection';
import { onSteer, steerText } from '../utils/steerChannel';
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
  AGENT_NETWORK, agentCaTrust, connectServiceNetworkCommand, ensureAgentNetworkCommand,
  THREAT_PROXY_PUBLIC_DIR,
} from '@pkg/backend/threatProxyEgress';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { getChatCompletionsServer } from '@pkg/main/chatCompletionsServer';
import { getDesktopDeviceId } from '@pkg/main/deviceIdentity';
import { getSullaFilesMountManager } from '@pkg/main/sullaFilesMountManager';
import { filesGuestBindsForAnchor } from '@pkg/backend/guestMountInfo';
import { applyCurrentEgressPolicy, egressEnforced } from '@pkg/main/threat-proxy';
import { RecoveredContainerLeaseAuthority } from './RecoveredContainerLeaseAuthority';
import { ContainerSessionLeases, type SessionLeaseFiles } from './ContainerSessionLeases';
import { ToolStepRecorder } from './ToolStepRecorder';
import { deriveCapabilitySigningKey } from '@pkg/runtime/capabilityToken';
import type { ContainerRuntimeDriver, ContainerSpec } from '@pkg/runtime/containerRuntime';
import Logging from '@pkg/utils/logging';
import { AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY } from '@pkg/main/agentContainerLifecycle/AgentWorkspaceSaveRecordStore';
import paths from '@pkg/utils/paths';

import type { BaseThreadState } from '../nodes/Graph';
import { ContainerReplyStream, type ContainerReplyTextRouter } from './ContainerReplyStream';
import { StreamSegmentPolicy } from './StreamSegmentPolicy';
import { hostPort, loopbackOrigin } from '@pkg/utils/instance';

const log = Logging.background;
const perf = Logging.perf;
const IDLE_MS = 30 * 60_000;
const LIVENESS_MAX_FAILURES = 3;
const MEMORY = process.env.SULLA_AGENT_MEMORY ?? '4g';
const CPUS = process.env.SULLA_AGENT_CPUS ?? '2';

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
const LEASE_MS = 15 * 60_000;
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
  const connected = async() => (await guestExec([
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

const RENEW_MS = 5 * 60_000;
const TRANSPORT_IMAGE_LABEL = 'com.sulla.agent.transport-version';
const WORKSPACE_RECOVERY_NOTICE = 'The previous container-local checkout is unavailable. Continue from your GitHub branch; do not assume the old working tree is available.';
interface TransportImage { image: string; version: '1' | '2' }
const TRANSPORT_IMAGE_VERSION = '2';
const TRANSPORT_COMPATIBILITY_IMAGE = `ghcr.io/merchantprotocol/sulla-agent:transport-v${ TRANSPORT_IMAGE_VERSION }`;
const HOST_RELAY_NAME = 'sulla-host-relay';
const HOST_RELAY_PORT = hostPort(30124);
const HOST_RELAY_SOCKET = '/run/sulla-host-relay/relay.sock';
const HOST_RELAY_VERSION_LABEL = 'com.sulla.host-relay.version';
// The Mac's loopback as seen from containers on the Sulla runtime.
const SULLA_RUNTIME_HOST_GATEWAY = '192.168.5.2';
const cleanupOwner = new AgentContainerCleanupOwner(message => log.error(`[AgentContainer] ${ message }`));

export interface AgentContainerRun {
  jobId:          string;
  taskIndex:      number;
  provider:       string;
  model?:         string | null;
  /** Exact CLI selection captured when a durable job task was created. */
  providerCliSnapshot?: ProviderCliSnapshot;
  prompt:         string;
  instructions:   string;
  /** Explicit existing worktree used only to seed this job's isolated clone. */
  workspacePath?: string;
  /**
   * In-process hint that this execution is a wake of an existing task. It is
   * lost on app restart, so the launcher also treats a saved-workspace record
   * or git-state receipt for `persistenceKey` as proof of a wake.
   */
  recoverExistingWorkspace?: boolean;
  /** Stable key for long-lived state. Workspace and provider homes survive container reaping; restore records are keyed by its hash. */
  persistenceKey?: string;
  state:          BaseThreadState;
  signal?:        AbortSignal;
}

export interface AgentContainerResult {
  output:                 string;
  containerName:          string;
  cleanupReceipt:         AgentContainerCleanupReceipt;
  recoveryWorkspacePath?: string;
  recoveryNotice?:        string;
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
  readonly workspacePath: string;
  /** Set when a resumed task's retained container was pruned and its checkout cannot be recovered locally. */
  readonly recoveryNotice?: string;
  execute<T>(action: () => T): T;
  close(reason?: string, caller?: string): Promise<AgentContainerCleanupReceipt>;
  /** True once the lifecycle is closing or closed (aborted, container gone, secrets wiped). */
  readonly closed?: boolean;
}

export type AgentContainerLifecycleRun = Omit<AgentContainerRun, 'prompt' | 'instructions'> & {
  kind: 'chat' | 'delegated';
  /** Old container identity used for delegated conversations before job-scoped WebSocket launches. */
  legacyConversationJobId?: string;
  recoverExistingWorkspace?: boolean;
};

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
      const starting = (error as { exitCode?: unknown })?.exitCode === 255 && !(error as { stderr?: string }).stderr?.trim();
      if (!starting || attempt >= attempts) throw error;
      console.warn(`[AgentContainer] Guest command channel not ready (attempt ${ attempt }/${ attempts }); retrying`);
      await sleep(delayMs);
    }
  }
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
class GuestDockerRuntimeDriver implements ContainerRuntimeDriver {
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

  async start(id: string): Promise<void> { await guestExec(['docker', 'start', id]) }
  async stop(id: string, timeoutSeconds = 5): Promise<void> {
    await guestExec(['docker', 'stop', '--time', String(Math.max(0, Math.floor(timeoutSeconds))), id]).catch(error => {
      if (!/no such (container|object)|not running/i.test(String(error))) throw error;
    });
  }
  async inspect(id: string): Promise<any> { return JSON.parse((await guestExec(['docker', 'inspect', id])).stdout)[0] }
  async remove(id: string, force = true): Promise<void> {
    await guestExec(['docker', 'rm', ...(force ? ['--force'] : []), id]).catch(error => {
      if (!String(error).includes('No such container')) throw error;
    });
  }

  async list(label?: string): Promise<any[]> {
    const args = ['docker', 'ps', '--all', '--format', '{{json .}}'];
    if (label) args.push('--filter', `label=${ label }`);
    const output = (await guestExec(args)).stdout.trim();
    return output ? output.split('\n').map(line => JSON.parse(line)) : [];
  }
}

export interface LegacyAgentContainerIdentityResolver {
  resolve(jobId: string, taskIndex: number): Promise<{ subject: string; deviceId: string; orgId?: string; agentId?: string; threadId?: string } | undefined>;
}

/** Reconstructs live bindings from current and upgrade-era Docker labels. */
export class GuestAgentContainerRuntimeSupervisor implements AgentContainerRuntimeSupervisor {
  constructor(private readonly runtime: ContainerRuntimeDriver = new GuestDockerRuntimeDriver(),
    private readonly legacyIdentity?: LegacyAgentContainerIdentityResolver, private readonly timeoutMs = 10_000,
    private readonly providerWorkspaceResolver = new AgentProviderWorkspaceResolver()) {}
  private readonly recovered = new RecoveredContainerLeaseAuthority((binding, scopes, lifecycle, directory, uid, gid, ceiling, containerId) => {
    const secret = getChatCompletionsServer().getApiToken();
    if (!secret) throw new Error('Desktop tool API is not initialized');
    const files = new GuestSessionLeaseFiles(directory, { uid, gid });
    return new ContainerSessionLeases(binding, getMCPServerHost(), scopes, lifecycle, deriveCapabilitySigningKey(secret),
      LEASE_MS, {
        replace: async(name, value) => {
          const current = await this.withTimeout(this.runtime.inspect(containerId), 'recover lease');
          if (!current?.State?.Running || current.Config?.Labels?.['com.sulla.capability-jti'] !== lifecycle) {
            throw new Error('Recovered container lifecycle ended');
          }
          await files.replace(name, value);
        },
        remove: name => files.remove(name),
      }, '1', ceiling); // Cold inventory cannot prove a live parent session generation.
  });
  recoveredLeases(...args: Parameters<RecoveredContainerLeaseAuthority['issuer']>) { return this.recovered.issuer(...args); }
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
      this.recovered.remember(binding, details, details.Id ?? container.ID ?? container.Id);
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
      // A create-success/start-failure still needs FinishedAt for retention;
      // starting it without attaching sends no prompt, then stop it at once.
      if (!runtime.stop) throw new Error('Container runtime does not support stopping retained worker containers');
      await runtime.start(id);
      await runtime.stop(id, 5);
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
async function startHostRelay(image: string): Promise<void> {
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
  const bridgeVersion = crypto.createHash('sha256').update(bridge).update(healthProbe).update('compose-project:sulla;compose-service:host-relay').digest('hex').slice(0, 12);
  const inspectRelay = () => guestExec(['docker', 'inspect', '--format',
    `{{index .Config.Labels "${ HOST_RELAY_VERSION_LABEL }"}} {{.State.Running}}`, HOST_RELAY_NAME])
    .then(({ stdout }) => {
      const [version = '', running = ''] = stdout.trim().split(' ');

      return { version, running: running === 'true' };
    })
    .catch(() => null);
  const current = await inspectRelay();

  if (current?.version === bridgeVersion) {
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
      '--network', AGENT_NETWORK, ...(nativeRuntime ? [] : ['--volume', '/run/sulla-host-relay:/run/sulla-host-relay']),
      '--entrypoint', 'node', image, '-e', bridge]);
  } catch (error) {
    // Another Desktop process (or a stale one) may have created the relay
    // between our rm and run. Accept it if it is the current version.
    const raced = await inspectRelay();

    if (raced?.version !== bridgeVersion) throw error;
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
    const { stdout } = await guestExec(['docker', 'ps', '--quiet', '--filter', 'label=com.sulla.workload=agent']);

    return stdout.trim().length > 0;
  });
}

let imageReady: Promise<TransportImage> | null = null;

/** Re-resolve the lazy transport image after each backend start generation. */
export function resetAgentContainerImageResolution(): void {
  imageReady = null;
}

async function requireTransportImage(image: string): Promise<TransportImage> {
  const inspection = JSON.parse((await guestExec(['docker', 'image', 'inspect', image])).stdout) as Array<{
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
      const compatible = [TRANSPORT_COMPATIBILITY_IMAGE, 'ghcr.io/merchantprotocol/sulla-agent:transport-v1'];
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

function containerEnvironment(run: AgentContainerRun, token: string, sessionId: string, toolApiUrl: string): {
  env:     Record<string, string>;
  secrets: Record<string, string>;
} {
  const env: Record<string, string> = {
    SULLA_HOST:                   'sulla_tools',
    SULLA_TOOL_API_URL:           toolApiUrl,
    SULLA_AGENT_PROVIDER:         run.provider,
    SULLA_AGENT_MODEL:            run.model ?? '',
  };
  const secrets: Record<string, string> = {
    SULLA_API_TOKEN:              token,
    SULLA_TOOL_SESSION:           sessionId,
    SULLA_AGENT_INSTRUCTIONS_B64: Buffer.from(run.instructions).toString('base64'),
  };
  return { env, secrets };
}

async function provisionContainerSecrets(
  containerName: string,
  secrets: Record<string, string>,
  identity: GuestRuntimeIdentity,
): Promise<string> {
  const secretDir = `/dev/shm/sulla-agent-secrets/${ containerName }`;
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
      '[ "$(stat -c %u:%g "$1")" = "$2:$3" ]',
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
): Promise<AgentContainerCleanupReceipt> {
  const failures: unknown[] = [];
  const receipt: AgentContainerCleanupReceipt = {
    removedGuestPaths:       [],
    retainedGuestPaths:      [],
    workspaceDecisionReason: 'worker workspace is held in the retained container writable layer',
  };
  let containerStopped = !containerId;
  if (containerId) {
    await cleanupOwner.run(`container:${ containerId }`, () => stopAgentContainer(runtime, containerId, removal.name, removal.reason, removal.caller))
      .then(async() => {
        containerStopped = true;
        await unregisterSullaFilesActor(containerId);
      })
      .catch(error => failures.push(error));
  }
  if (containerStopped && providerFiles) {
    try { await providerFiles.dispose() } catch (error) { failures.push(error) }
  }
  if (containerStopped && secretDir) {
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
    await guestExec(['python3', '-c', [
      'import os, sys, tempfile',
      'target, uid, gid = sys.argv[1:]',
      'fd, tmp = tempfile.mkstemp(dir=os.path.dirname(os.path.dirname(target)))',
      'try:',
      ' with os.fdopen(fd, "wb") as out:',
      '  out.write(sys.stdin.buffer.read()); os.fchmod(out.fileno(), 0o400); os.fchown(out.fileno(), int(uid), int(gid))',
      ' os.replace(tmp, target)',
      'finally:',
      ' if os.path.exists(tmp): os.unlink(tmp)',
    ].join('\n'), target, String(this.identity.uid), String(this.identity.gid)], value);
  }

  async remove(name: string): Promise<void> {
    await guestExec(['rm', '-f', '--', this.target(name)]);
  }

  private target(name: string): string {
    if (!/^\/dev\/shm\/sulla-agent-secrets\/[A-Za-z0-9_.-]+$/.test(this.directory) ||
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
  files:         ContainerProviderFileTransport;
  identity:      GuestRuntimeIdentity;
  bridgeFor(provider: ProviderName, launchModel?: string): Promise<ProviderCliBridgeLease>;
  /** Aborted when the container lifecycle ends; later provider calls fail fast. */
  lifecycle:     AbortSignal;
  ownsBridge(ref: string): boolean;
  validateBridge?(input: Parameters<ProviderExecutionTransport['context']>[0], bridge: ProviderCliBridgeLease): void;
}

class ContainerProviderExecutionTransport implements ProviderExecutionTransport {
  readonly runtime = 'container' as const;
  readonly files: ContainerProviderFileTransport;
  private readonly processPids = new WeakMap<childProcess.ChildProcessWithoutNullStreams, string>();
  private readonly toolConfigs = new Map<string, Promise<{ ref: string; claudePath: string; codexOverrides: readonly string[]; mcpUrl: string }>>();

  constructor(private readonly options: ContainerProviderTransportOptions) {
    this.files = options.files;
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

    let providerConfig = bridge.config;
    if (input.provider === 'antigravity') {
      const capability = bridge.config.environment.SULLA_ANTIGRAVITY_CAPABILITY;
      if (!capability) throw new Error('Antigravity container bridge is missing its opaque capability.');
      await this.configureAntigravityHome(capability);
      providerConfig = {
        ...bridge.config,
        environment: Object.freeze({}),
      };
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
    const args = ['exec', '--', 'docker', 'exec', '--interactive', '--workdir', cwd];
    const environment: Record<string, string> = {};
    for (const [key, value] of Object.entries(command.env ?? {})) {
      if (!/^[A-Z][A-Z0-9_]*$/.test(key) || typeof value !== 'string' || /[\0\r\n]/.test(value)) {
        throw new Error(`Container provider environment contains invalid ${ key }`);
      }
      environment[key] = value;
    }
    args.push(
      this.options.containerName,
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
    if (request.context.provider === 'codex') {
      proc.once('close', () => this.cleanupCodexPluginTemp());
    }
    return proc;
  }

  private assertLive(): void {
    if (this.options.lifecycle.aborted) {
      throw new ContainerLifecycleLostError(new Error(`Agent container ${ this.options.containerName } lifecycle already ended`));
    }
  }

  private async configureAntigravityHome(capability: string): Promise<void> {
    const payload = AntigravityProviderBridge.buildContainerTokenPayload(capability);
    await guestExec(
      [
        'docker', 'exec', '--interactive', this.options.containerName, '/bin/sh', '-c',
        `set -eu; umask 077; dir="${ ANTIGRAVITY_CONTAINER_GEMINI_DIR }/antigravity-cli"; mkdir -p "$dir"; tmp="$dir/.antigravity-oauth-token.$$.tmp"; trap 'rm -f "$tmp"' EXIT; base64 -d > "$tmp"; chmod 0600 "$tmp"; mv "$tmp" "$dir/antigravity-oauth-token"; trap - EXIT`,
      ],
      Buffer.from(payload, 'utf8').toString('base64'),
    );
  }

  private async configureCodexHome(): Promise<void> {
    await guestExec([
      'docker', 'exec', this.options.containerName, '/bin/sh', '-c',
      'codex features disable plugins >/dev/null; codex features disable remote_plugin >/dev/null',
    ]).catch(error => {
      // The container ended under us; the provider spawn reports that loss itself.
      if (this.options.lifecycle.aborted || isContainerLifecycleLost(error)) return;
      log.warn(`[AgentContainer] Codex plugin config failed: ${ (error as Error)?.message ?? error }`);
    });
  }

  private cleanupCodexPluginTemp(): void {
    guestExec([
      'docker', 'exec', this.options.containerName, '/bin/sh', '-c', [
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
    const run = guestExec(['docker', 'exec', this.options.containerName, '/bin/sh', '-c', script, 'sulla-kill', pidFile, signal]);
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
      const target = `/run/secrets/sulla-agent/${ configName }`;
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
/**
 * Builds the wake/restore collaborators both launch paths share, bound to the
 * guest VM, the startup registrations and the Mac's saved-record directory.
 */
class LaunchWorkspaceRestoreFactory {
  private readonly logger = { info: (message: string) => log.info(message), warn: (message: string) => log.warn(message) };
  private readonly guest = (args: string[], input?: string, timeoutMs?: number) => runGuest(args, input, timeoutMs);

  wakeFlow(): AgentWorkspaceRestoreWakeFlow {
    return new AgentWorkspaceRestoreWakeFlow(agentWorkspaceRestoreBindings.removalGate, this.logger);
  }

  /** Decides from durable evidence whether a launch is a wake, so restore survives app restarts. */
  wakeSession(flow: AgentWorkspaceRestoreWakeFlow): AgentWorkspaceWakeSession {
    return new AgentWorkspaceWakeSession(
      flow,
      new AgentWorkspaceResumeEvidenceFinder(agentWorkspaceRestoreBindings.lookup, this.receipts(), this.logger),
      this.logger,
    );
  }

  restorer(toolSessionId: string): AgentWorkspaceRestorer {
    const context = () => getMCPServerHost().peekToolSession(toolSessionId)?.executionContext;
    return new AgentWorkspaceRestorer({
      lookup:   agentWorkspaceRestoreBindings.lookup,
      receipts: this.receipts(),
      cloner:   new ContainerGitRepoCloner(
        new GuestDockerRestoreCommands(this.guest),
        new DesktopRestoreGitCredentials({
          usesVaultAuthority: usesContainerVaultAuthority,
          withBrokerRemote:   (remoteUrl, use) => withGitHubBrokerRemote(context(), remoteUrl, use),
          integrationToken:   async() => (await getIntegrationService().getIntegrationValue('github', 'token'))?.value,
        }),
        { ensure: (owner, repo) => new GitMirrorCache().ensure(owner, repo, context()) },
        CONTAINER_GIT_CACHE_ROOT,
        this.logger,
      ),
      bundles: new ContainerGitBundleRestorer(
        new SavedBundleFileVerifier(path.join(Electron.app.getPath('userData'), AGENT_WORKSPACE_SAVE_RECORD_DIRECTORY)),
        new GuestDockerFileStreamCommands(() => paths.sullaRuntime),
      ),
      logger: this.logger,
    });
  }

  private receipts(): GuestWorkspaceGitStateReceiptReader {
    return new GuestWorkspaceGitStateReceiptReader(this.guest, GUEST_CONVERSATIONS_ROOT, this.logger);
  }
}

export async function createAgentContainerLifecycle(run: AgentContainerLifecycleRun): Promise<AgentContainerLifecycle> {
  const cliSettings = providerCliContainerSettings(run.providerCliSnapshot);
  const { image, version } = await ensureAgentImage().catch((error) => {
    throw new AgentLaunchError('Sulla is still loading its assistant', true, (error as Error)?.message ?? String(error));
  });
  log.info('[AgentContainer] Image ready');
  await ensureHostRelay(image).catch((error) => {
    throw new AgentLaunchError('Sulla is still starting its tools', true, (error as Error)?.message ?? String(error));
  });
  log.info('[AgentContainer] Host relay ready');
  const launchSignal = run.signal ?? run.state.metadata.options?.abort?.signal;
  await waitForDiskFloor(launchSignal, message => log.warn(`[AgentContainer] ${ message }`), {
    execGuest: (args, signal) => guestExec(args, undefined, signal).then(result => result.stdout),
  });
  if (launchSignal?.aborted) {
    const error = new Error('Agent container lifecycle was aborted before provisioning');
    error.name = 'AbortError';
    throw error;
  }
  const runtime = new GuestDockerRuntimeDriver();
  const workspacePolicy = new AgentContainerWorkspacePolicy();
  const workspaceRecovery = new AgentContainerWorkspaceRecovery(runtime);
  const workspaceSeeder = new ContainerWorkspaceSeeder();
  const workspaceSourceBinding = currentAgentContainerRuntime();
  // A persistence key selects the stable workspace/home directories; it does
  // not mean this is a resumed run. Fresh tasks must not depend on recovery
  // inventory being available.
  const shouldRecoverExistingWorkspace = Boolean(run.recoverExistingWorkspace);
  const launchPersistence = AgentPersistenceKey.from(run.persistenceKey);
  const launchRestore = new LaunchWorkspaceRestoreFactory();
  const wakeResumer = launchRestore.wakeFlow();
  // Holds the removal gate from inventory through restore; released after restore or on failure.
  const wake = launchRestore.wakeSession(wakeResumer);
  let workspaceRestoreNeeded = false;
  let containerName: string = new AgentContainerNameGenerator().next(run.jobId, run.taskIndex);
  let capabilityJti: string = crypto.randomUUID();
  let retainedContainer: RetainedAgentContainer | undefined;
  let workspaceRecoveryNotice: string | undefined;
  let workspaceRecoveryInventoryFailed = false;
  const lifecycleAbort = new AbortController();
  let leases: ContainerSessionLeases | undefined;
  let secretDir: string | undefined;
  let containerId: string | undefined;
  let workspacePath: string | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let providerBridges: ProviderBridgeLeasePool | undefined;
  const providerBridgeRefs = new Set<string>();
  const providerBridgeAuth = new Map<string, { integration: string; account: string; mode?: string }>();
  let toolSession: ReturnType<ReturnType<typeof getMCPServerHost>['registerSession']> | undefined;
  let renewTimer: ReturnType<typeof setInterval> | undefined;
  let livenessTimer: ReturnType<typeof setInterval> | undefined;
  let checkingLiveness = false;
  let livenessFailures = 0;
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
      const signal = run.state.metadata.options?.abort?.signal;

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
    // The caller's hint is lost on app restart; durable evidence (a saved
    // record, else the git-state receipt) also marks this launch as a wake.
    await wake.decide(shouldRecoverExistingWorkspace, launchPersistence?.hash);
    const findRetainedContainer = () => workspaceRecovery.find({ ...restartIdentity, launchKind: run.kind });
    if (wake.callerRequested) {
      try {
        // Wait for any in-flight save/remove of this workspace, then hold the
        // gate through inventory, start and restore (C3 break-it: wake during removal).
        const inventory = await wake.inventory(launchPersistence?.hash, findRetainedContainer);
        retainedContainer = inventory.retained;
        // No retained container means its container-local workspace is gone:
        // restore it after the new container starts (C3/C4).
        workspaceRestoreNeeded = inventory.restoreNeeded;
        if (!retainedContainer && !workspaceRestoreNeeded) workspaceRecovery.appendNoticeToPrompt(run.state.messages as Array<{ role?: string; content?: unknown }>, WORKSPACE_RECOVERY_NOTICE);
      } catch (error) {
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
        // A restore replaces this notice with its own outcome once the container runs.
        workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
        if (!workspaceRecoveryInventoryFailed) {
          log.warn(workspaceRestoreNeeded
            ? '[AgentContainer] No retained container was found; its workspace will be restored into a fresh container'
            : '[AgentContainer] No retained workspace was found; continuing with a fresh container');
        }
      }
    } else if (wake.resuming) {
      // Evidence-only wake (e.g. after an app restart): never reuse a retained
      // container the caller did not ask for; restore only when none exists.
      workspaceRestoreNeeded = (await wake.inventory(launchPersistence?.hash, findRetainedContainer)).restoreNeeded;
      if (workspaceRestoreNeeded) {
        workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
        log.warn(`[AgentContainer] Saved ${ wake.resumeEvidence } found and no retained container; its workspace will be restored into a fresh container`);
      }
    }
    const scopes = new AgentDefinitionToolPolicy().scopes(metadata);
    const toolBinding: AgentContainerRuntimeBinding = {
      podId: containerName, subject, orgId: metadata.orgId, agentId, jobId: run.jobId,
      taskIndex: run.taskIndex, threadId: metadata.threadId, deviceId, workspacePath: AgentContainerWorkspacePolicy.WORKSPACE_ROOT,
      ...(run.kind === 'chat' ? { desktopChat: true as const } : {}),
    };

    const issuer = leases = new ContainerSessionLeases(toolBinding, getMCPServerHost(),
      scopes, capabilityJti, deriveCapabilitySigningKey(installationSecret), LEASE_MS,
      new GuestSessionLeaseFiles(`/dev/shm/sulla-agent-secrets/${ containerName }-${ capabilityJti }`, identity), version);
    toolSession = getMCPServerHost().registerSession(run.state, IDLE_MS + 5 * 60_000, toolBinding, version);
    const persistence = launchPersistence;
    const stableKey = persistence?.hash;
    const dirsTask = phase('dirs', async() => {
      if (!stableKey) {
        return {
          workspace: AgentContainerWorkspacePolicy.WORKSPACE_ROOT, claudeHome: undefined, codexHome: undefined, antigravityHome: undefined, persistentRoot: undefined,
        };
      }
      // Touch first: `install -d` alone leaves the tree's mtimes old, so a racing prune sweep could delete it.
      // Only delegated workspaces are ever swept, so chat launches skip this guest call.
      if (persistence?.kind === 'delegated') {
        await new GuestWorkspaceLaunchLease((args, input, timeoutMs) => runGuest(args, input, timeoutMs), GUEST_CONVERSATIONS_ROOT)
          .touch(stableKey)
          .catch(error => log.warn(`[AgentContainer] ${ containerName } workspace launch lease failed: ${ (error as Error)?.message ?? String(error) }`));
      }
      const [persistentRoot, , claudeHome, codexHome, antigravityHome] = await ensureGuestRuntimeDirectories(
        GUEST_CONVERSATIONS_ROOT,
        [stableKey, `${ stableKey }/home`, `${ stableKey }/home/claude`, `${ stableKey }/home/codex`, `${ stableKey }/home/antigravity`],
      );
      // Keep the historical in-container pathname, but do not create a matching
      // VM workspace directory or bind it into this container.
      return { workspace: path.posix.join(persistentRoot, 'workspace'), claudeHome, codexHome, antigravityHome, persistentRoot };
    });
    const memorySeedMount = retainedContainer?.details?.Mounts?.find((mount: any) => mount.Destination === '/opt/sulla-memory-seed')?.Source;
    const memorySeedTask = phase('memorySeed', () => memorySeedMount
      ? Promise.resolve(memorySeedMount)
      : seedContentAddressedDirectoryIntoGuest(resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, 'memory-seed'));
    const providerFilesMount = retainedContainer?.details?.Mounts?.find((mount: any) => mount.Destination === CONTAINER_PROVIDER_FILES_PATH)?.Source;
    const providerFilesTask = phase('providerFiles', () => providerFilesMount
      ? ContainerProviderFileTransport.reopen(providerFilesMount)
      : ContainerProviderFileTransport.create())
      .then(files => { providerFiles = files; return files });
    const secretsTask = phase('secrets', () => provisionContainerSecrets(`${ containerName }-${ capabilityJti }`, {
      SULLA_API_TOKEN: issuer.issue(toolSession!.id), SULLA_TOOL_SESSION: toolSession!.id,
    }, identity)).then(directory => { secretDir = directory; return directory });
    const egressTask = phase('egress', () => retainedContainer
      ? Promise.resolve({ binds: [], env: {}, caPresent: retainedContainer.details.Config?.Labels?.['sulla.threat-proxy.ca'] === 'present' })
      : prepareAgentEgress());
    const antigravityCliTask = phase('antigravityCli', async() => {
      if (run.provider === 'antigravity') {
        await ensureGuestCli('antigravity').catch(error => {
          log.warn(`[AgentContainer] Antigravity guest CLI check failed: ${ (error as Error)?.message ?? error }`);
        });
      }
      const rawResolved = await guestExec(['sh', '-c', 'd="$HOME/.local/share/sulla/antigravity/bin"; [ -x "$d/agy" ] && printf "%s" "$d" || true']).catch(() => '');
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
    workspacePath = dirs.workspace;
    const conversationId = metadata.threadId ?? '__default__';
    const hasStoredProviderSession = await new ProviderWorkspaceSessionDetector(providerSessionStore)
      .hasExistingSession(run.provider, conversationId, run.model ?? undefined);
    if (!retainedContainer && hasStoredProviderSession) workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
    const providerWorkspace = dirs.persistentRoot
      ? (await new AgentProviderWorkspaceLayoutPolicy(
        new AgentProviderWorkspaceResolver(),
        new GuestProviderWorkspaceMarkerStore(),
        () => log.warn('[AgentContainer] Provider workspace layout marker unavailable; using the private legacy cwd'),
      ).resolve({
        agentId,
        storageWorkspacePath: dirs.workspace,
        metadataRoot: dirs.persistentRoot,
        sessionKey: AgentProviderWorkspaceLayoutPolicy.sessionKey(run.provider, run.model ?? undefined),
        hasExistingSession: Boolean(shouldRecoverExistingWorkspace || hasStoredProviderSession),
      })).providerWorkspacePath
      : dirs.workspace;
    workspacePath = providerWorkspace;
    const binding = { ...toolBinding, workspacePath };
    for (const pin of cliSettings.pinned) {
      const executable = pin.provider === 'claude-code' ? 'claude' : 'codex';
      await guestExec(['sh', '-c', [
        'set -eu',
        'root=$(readlink -f "$1")',
        '[ "$root" = "$1" ]',
        'binary=$(readlink -f "$1/node_modules/.bin/$2")',
        'case "$binary" in "$root"/*) ;; *) exit 73;; esac',
        '[ -x "$binary" ]',
      ].join('; '), 'sulla-cli-selection-check', pin.prefix, executable]);
    }
    const binds = [
      `${ secretDir }:/run/secrets/sulla-agent:ro`,
      providerFiles.bindMount,
      `${ memorySeedPath }:/opt/sulla-memory-seed:ro`,
      ...(dirs.claudeHome ? [`${ dirs.claudeHome }:/home/sulla/.claude:rw`] : []),
      ...(dirs.codexHome ? [`${ dirs.codexHome }:/home/sulla/.codex:rw`] : []),
      ...(dirs.antigravityHome ? [`${ dirs.antigravityHome }:${ ANTIGRAVITY_CONTAINER_GEMINI_DIR }:rw`] : []),
      ...(antigravityBinDir ? [`${ antigravityBinDir }:${ ANTIGRAVITY_CONTAINER_BIN_DIR }:ro`] : []),
      ...sullaFilesGuestBinds(),
      ...egress.binds,
      ...cliSettings.binds,
    ];
    if (!retainedContainer) {
      containerId = await workspacePolicy.createAfterGitCacheReady(() => phase('create', () => createAgentContainer(runtime, workspacePolicy.apply({
        name:   containerName,
        image,
        labels: {
          'com.sulla.workload':       'agent',
          'com.sulla.launch-kind':    run.kind,
          'com.sulla.workspace-mode': 'container-local-v1',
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
          ...cliSettings.env,
        },
        binds,
        network:     AGENT_NETWORK,
        extraHosts:  [`host.sulla.internal:${ SULLA_RUNTIME_HOST_GATEWAY }`],
        workingDir:  providerWorkspace,
        user:        `${ identity.uid }:${ identity.gid }`,
        tmpfs:       dirs.persistentRoot ? undefined : {
          '/home/sulla/.claude': `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
          '/home/sulla/.codex':  `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
          [ANTIGRAVITY_CONTAINER_GEMINI_DIR]: `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
        },
        memoryLimit: MEMORY,
        cpuLimit:    CPUS,
        oomScoreAdj: AGENT_OOM_SCORE_ADJ,
      }))));
    }
    await Promise.all([
      phase('filesActor', () => registerSullaFilesActor(containerId!, agentId, run.jobId)),
      phase('network', () => connectServiceNetwork(containerName)),
    ]);
    const startWorker = () => phase('start', () => retryIdempotent(async() => {
      if (retainedContainer) await workspaceRecovery.start(retainedContainer);
      else await runtime.start(containerId!);
      liveAgentContainerNames.add(containerName);
      if (dirs.persistentRoot) {
        gitStateTarget = {
          containerName,
          persistenceDir: dirs.persistentRoot,
          workspaceRoot:  dirs.workspace,
          jobId:          run.jobId ?? null,
          taskIndex:      Number.isSafeInteger(run.taskIndex) ? run.taskIndex : null,
          persistenceKind: persistence?.kind ?? null,
        };
      }
    }, STARTUP_RETRY_DELAYS_MS, 'agent container start', message => log.warn(`[AgentContainer] ${ message }`)));
    // A restore clones into an empty workspace, so it never gets the seed.
    const workspaceSeedSource = !retainedContainer && !wake.callerRequested && !workspaceRestoreNeeded ? run.workspacePath : undefined;
    await workspaceSeeder.startWithSeed(
      containerId!, providerWorkspace, identity, startWorker,
      workspaceSeedSource,
      workspaceSourceBinding, run.jobId, Boolean(retainedContainer),
    );
    if (workspaceRestoreNeeded && persistence) {
      // The container runs and its lease is issued: re-clone the saved branches
      // before the first prompt. A failed restore always keeps the fallback notice.
      const restorer = launchRestore.restorer(toolSession!.id);
      const outcome = await phase('workspaceRestore', () => restorer.restore({
        persistenceHash: persistence.hash, containerName, workspaceRoot: providerWorkspace,
      }));
      workspaceRecoveryNotice = restorer.noticeFor(outcome);
    }
    await wake.release();
    if (workspaceRecoveryNotice) {
      workspaceRecovery.appendNoticeToPrompt(run.state.messages as Array<{ role?: string; content?: unknown }>, workspaceRecoveryNotice);
    }
    log.info(`[AgentContainer] ${ containerName } started on network ${ AGENT_NETWORK }`);
    const mcpUrl = new URL(agentContainerRelayUrl(getMCPServerHost().getVmReachableUrl()));
    const probeMcp = () => guestExec([
      'docker', 'exec', containerName, 'curl', '--fail', '--silent', '--show-error', '--max-time', '2',
      `${ mcpUrl.origin }${ mcpUrl.pathname.replace(/\/mcp$/, '/healthz') }`,
    ]).then(() => undefined);
    await phase('mcpProbe', () => probeAgentMcpHost(
      probeMcp, () => ensureHostRelay(image), undefined, message => log.warn(`[AgentContainer] ${ message }`),
    )).catch(error => {
      throw new Error(`Container cannot reach the graph MCP host ${ mcpUrl.hostname }: ${ (error as Error).message }`);
    });
    log.info(`[AgentContainer] ${ containerName } can reach graph MCP host`);
    perf.log(`[ContainerStart] name=${ containerName } ${ [
      'identity', 'vaultPrincipal', 'toolsService', 'dirs', 'memorySeed', 'chown', 'providerFiles', 'secrets',
      'egress', 'create', 'filesActor', 'network', 'start', 'workspaceRestore', 'mcpProbe',
    ].map(name => `${ name }Ms=${ phaseMs[name] ?? 0 }`).join(' ') } totalMs=${ Date.now() - launchStartedAt }`);
    firstRunTrace('chat', 'agent container started', { provider: run.provider, ...phaseMs, totalMs: Date.now() - launchStartedAt });
    unregisterRuntime = registerAgentContainerRuntime(binding, version === '2' ? issuer : undefined);
    const abortGraph = (reason: string) => {
      log.warn(`[AgentContainer] ${ containerName } failed: ${ reason }`);
      const graphAbort = run.state.metadata.options?.abort as { abort?: () => void } | undefined;
      try { graphAbort?.abort?.() } catch { /* graph is already unwinding */ }
      lifecycleAbort.abort();
    };
    const createBridge = (provider: ProviderName, _pinnedModel: string | undefined): Promise<ProviderCliBridgeLease> => {
      return (async() => {
        if (provider === 'antigravity') {
          const [{ antigravityProfileAccountId }, bridge] = await Promise.all([
            import('../languagemodels/antigravityProfile'),
            new AntigravityProviderBridge().create({
              advertisedHost:   mcpUrl.hostname,
              advertisedOrigin: port => `http://${ HOST_RELAY_NAME }:${ HOST_RELAY_PORT }/_sulla/${ port }`,
              signal:           lifecycleAbort.signal,
              logTiming:        message => perf.info(message),
            }),
          ]);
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
          const credential = await claudeCredentialResolver.resolve();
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
            pod_id:           containerName,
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
          beforeUpstream: integrationId === 'codex'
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
    const bridgeFor = (provider: ProviderName, launchModel?: string): Promise<ProviderCliBridgeLease> => bridgePool.lease(provider, launchModel);
    const providerTransport = new ContainerProviderExecutionTransport({
      containerName,
      workspacePath:  providerWorkspace,
      secretDir,
      files:          providerFiles,
      identity,
      bridgeFor,
      lifecycle:      lifecycleAbort.signal,
      ownsBridge:     ref => providerBridgeRefs.has(ref),
      validateBridge: (input, bridge) => {
        const auth = providerBridgeAuth.get(bridge.config.opaqueConfigRef);
        assertWorkerSubscription(input.state, input.provider, auth?.integration ?? '', auth?.account ?? '', auth?.mode);
      },
    });
    renewTimer = setInterval(() => {
      issuer.renew(toolSession!.id, () => getMCPServerHost().rebindSession(toolSession!.id, run.state, LEASE_MS, binding))
        .catch(() => { if (!closePromise) abortGraph('capability renewal failed'); });
    }, RENEW_MS);
    renewTimer.unref();
    livenessTimer = setInterval(() => {
      if (checkingLiveness || closePromise) return;
      checkingLiveness = true;
      runtime.inspect(containerName).then(details => {
        livenessFailures = 0;
        if (!closePromise && details?.State?.Running !== true) {
          log.warn(`[AgentContainer] ${ containerName } liveness: state=${ details?.State?.Status } exitCode=${ details?.State?.ExitCode } oomKilled=${ details?.State?.OOMKilled }`);
          abortGraph('persistent runtime exited');
        }
      }).catch(error => {
        if (closePromise) return;
        // A failed inspect is not proof the container is gone: the guest exec path can
        // hiccup under load. Only "No such container" or repeated failures end it.
        const message = (error as Error)?.message ?? String(error);
        const gone = /no such (container|object)/i.test(message);
        livenessFailures++;
        log.warn(`[AgentContainer] ${ containerName } liveness inspect failed (${ livenessFailures }/${ LIVENESS_MAX_FAILURES }): ${ message }`);
        if (gone || livenessFailures >= LIVENESS_MAX_FAILURES) abortGraph('persistent runtime disappeared');
      }).finally(() => {
        checkingLiveness = false;
      });
    }, 15_000);
    livenessTimer.unref();
    run.signal?.addEventListener('abort', () => lifecycleAbort.abort(), { once: true });

    const close = (reason = 'lifecycle-close', caller = 'createAgentContainerLifecycle.close'): Promise<AgentContainerCleanupReceipt> => {
      if (closePromise) return closePromise;
      closeRemoval = { reason, caller };
      // Defer the abort until after the sentinel is assigned: abort dispatch is
      // synchronous and otherwise re-enters close() before closePromise exists.
      closePromise = Promise.resolve().then(async() => {
        lifecycleAbort.abort();
        if (renewTimer) clearInterval(renewTimer);
        if (livenessTimer) clearInterval(livenessTimer);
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
        // While the container still runs: never blocks or fails close.
        await wakeResumer.beforeStop(agentWorkspaceRestoreBindings.beforeStopHook, containerId ? {
          containerName, persistenceHash: persistence?.hash ?? '', reason: new ContainerStopReasonPolicy().classify(closeRemoval.reason),
        } : undefined);
        const gitState = await recordWorkspaceGitState();
        return withGitState(await cleanupContainerResources(runtime, containerId, secretDir, providerFiles, {
          name: containerName, reason: closeRemoval.reason, caller: closeRemoval.caller,
        }), gitState);
      });
      return closePromise;
    };

    lifecycleAbort.signal.addEventListener('abort', () => { close().catch(() => {}) }, { once: true });
    if (run.signal?.aborted) {
      await close();
      const error = new Error('Agent container lifecycle was aborted before graph execution');
      error.name = 'AbortError';
      throw error;
    }
    return {
      containerName,
      workspacePath,
      ...(workspaceRecoveryNotice ? { recoveryNotice: workspaceRecoveryNotice } : {}),
      execute<T>(action: () => T): T {
        return withAgentContainerRuntime(binding, () => withProviderExecutionTransport(providerTransport, action));
      },
      close,
      get closed() { return closePromise !== undefined || lifecycleAbort.signal.aborted; },
    };
  } catch (error) {
    await wake.release().catch(() => undefined);
    lifecycleAbort.abort();
    if (renewTimer) clearInterval(renewTimer);
    if (livenessTimer) clearInterval(livenessTimer);
    unregisterRuntime?.();
    toolSession?.revoke();
    await leases?.close();
    const bridges = await Promise.allSettled(providerBridges?.all() ?? []);
    for (const bridge of bridges) {
      if (bridge.status !== 'fulfilled') continue;
      bridge.value.revoke();
      await bridge.value.close().catch(() => {});
    }
    const receipt = await (closePromise ?? recordWorkspaceGitState().then(async gitState => withGitState(
      await cleanupContainerResources(runtime, containerId, secretDir, providerFiles, {
        name: containerName, reason: 'lifecycle-startup-failed', caller: 'createAgentContainerLifecycle.catch',
      }), gitState))).catch(cleanupError => {
      throw new AggregateError([error, cleanupError], 'Agent container startup and cleanup both failed');
    });
    if (receipt.recoveryWorkspacePath && error instanceof Error) {
      error.message += ` Guest recovery workspace retained at ${ receipt.recoveryWorkspacePath }.`;
    }
    throw error;
  }
}

export async function runAgentContainer(run: AgentContainerRun): Promise<AgentContainerResult> {
  const { image, version } = await ensureAgentImage();
  await ensureHostRelay(image);
  const runtime = new GuestDockerRuntimeDriver();
  const workspacePolicy = new AgentContainerWorkspacePolicy();
  const workspaceRecovery = new AgentContainerWorkspaceRecovery(runtime);
  const workspaceSeeder = new ContainerWorkspaceSeeder();
  const workspaceSourceBinding = currentAgentContainerRuntime();
  let containerName: string = new AgentContainerNameGenerator().next(run.jobId, run.taskIndex);
  let session: ReturnType<ReturnType<typeof getMCPServerHost>['registerSession']> | undefined;
  let secretDir: string | undefined;
  let capabilityJti: string = crypto.randomUUID();
  let leases: ContainerSessionLeases | undefined;
  let containerId: string | undefined;
  const workspacePath = AgentContainerWorkspacePolicy.WORKSPACE_ROOT;
  let workspaceRecoveryNotice: string | undefined;
  let workspaceRecoveryInventoryFailed = false;
  let unregisterRuntime: (() => void) | undefined;
  let retainedContainer: RetainedAgentContainer | undefined;
  const launchRestore = new LaunchWorkspaceRestoreFactory();
  const launchPersistence = AgentPersistenceKey.from(run.persistenceKey);
  // Same wake rules as createAgentContainerLifecycle: gate, inventory and restore.
  const wake = launchRestore.wakeSession(launchRestore.wakeFlow());
  let workspaceRestoreNeeded = false;
  try {
    const identity = await getGuestRuntimeIdentity();
    const installationSecret = getChatCompletionsServer().getApiToken();
    if (!installationSecret) throw new Error('Desktop tool API is not initialized');
    const metadata = run.state.metadata as { userId?: string; orgId?: string; agentId?: string; threadId?: string; deviceId?: string; agent?: { tools?: unknown } };
    const deviceId = metadata.deviceId ?? await getDesktopDeviceId();
    const subject = usesContainerVaultAuthority()
      ? await configuredVaultBrokerProvider.getLocalVaultPrincipalId(run.state.metadata.options?.abort?.signal)
      : metadata.userId;
    if (!subject) throw new Error('Agent capability requires an authenticated user identity');
    await wake.decide(Boolean(run.recoverExistingWorkspace), launchPersistence?.hash);
    const findRetainedContainer = () => workspaceRecovery.find({
      jobId: run.jobId, taskIndex: run.taskIndex, threadId: metadata.threadId ?? '', subject, deviceId,
      launchKind: 'delegated', agentId: metadata.agentId ?? run.state.metadata.wsChannel, orgId: metadata.orgId,
    });
    if (wake.callerRequested) {
      try {
        const inventory = await wake.inventory(launchPersistence?.hash, findRetainedContainer);
        retainedContainer = inventory.retained;
        workspaceRestoreNeeded = inventory.restoreNeeded;
        if (!retainedContainer && !workspaceRestoreNeeded) workspaceRecovery.appendNoticeToPrompt(run.state.messages as Array<{ role?: string; content?: unknown }>, WORKSPACE_RECOVERY_NOTICE);
      } catch (error) {
        if (error instanceof AgentContainerAlreadyRunningError) throw error;
        const detail = error instanceof Error ? `${ error.name }: ${ error.message }` : String(error);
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
          log.warn(workspaceRestoreNeeded
            ? '[AgentContainer] No retained container was found; its workspace will be restored into a fresh container'
            : '[AgentContainer] No retained workspace was found; continuing with a fresh container');
        }
      }
    } else if (wake.resuming) {
      workspaceRestoreNeeded = (await wake.inventory(launchPersistence?.hash, findRetainedContainer)).restoreNeeded;
      if (workspaceRestoreNeeded) {
        workspaceRecoveryNotice = WORKSPACE_RECOVERY_NOTICE;
        log.warn(`[AgentContainer] Saved ${ wake.resumeEvidence } found and no retained container; its workspace will be restored into a fresh container`);
      }
    }
    const scopes = new AgentDefinitionToolPolicy().scopes(metadata);
    const toolBinding: AgentContainerRuntimeBinding = {
      podId: containerName, subject, orgId: metadata.orgId,
      agentId: metadata.agentId ?? run.state.metadata.wsChannel, jobId: run.jobId,
      taskIndex: run.taskIndex, threadId: metadata.threadId, deviceId, workspacePath,
    };
    const issuer = leases = new ContainerSessionLeases(toolBinding, getMCPServerHost(),
      scopes, capabilityJti, deriveCapabilitySigningKey(installationSecret), LEASE_MS,
      new GuestSessionLeaseFiles(`/dev/shm/sulla-agent-secrets/${ containerName }-${ capabilityJti }`, identity), version);
    session = getMCPServerHost().registerSession(run.state, IDLE_MS + 5 * 60_000, toolBinding, version);
    const toolsServiceHealthy = await waitForToolsService();
    if (!toolsServiceHealthy) throw new Error('sulla-tools is unavailable; container agents require hostname-based tool routing');
    const configuration = containerEnvironment(
      run, issuer.issue(session.id), session.id, 'http://sulla_tools:3000',
    );
    const retainedMemorySeed = retainedContainer?.details?.Mounts?.find((mount: any) => mount.Destination === '/opt/sulla-memory-seed')?.Source;
    const memorySeedPath = retainedMemorySeed ?? await seedContentAddressedDirectoryIntoGuest(
      resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, 'memory-seed',
    );
    secretDir = await provisionContainerSecrets(`${ containerName }-${ capabilityJti }`, configuration.secrets, identity);
    const egress = retainedContainer
      ? { binds: [], env: {}, caPresent: retainedContainer.details.Config?.Labels?.['sulla.threat-proxy.ca'] === 'present' }
      : await prepareAgentEgress();
    const binds = [
      `${ secretDir }:/run/secrets/sulla-agent:rw`,
      `${ memorySeedPath }:/opt/sulla-memory-seed:ro`,
      ...sullaFilesGuestBinds(),
      ...egress.binds,
    ];
    if (!retainedContainer) {
      containerId = await workspacePolicy.createAfterGitCacheReady(() => runtime.create(workspacePolicy.apply({
        name:   containerName,
        image,
        labels: {
          'com.sulla.workload':       'agent',
          'com.sulla.launch-kind':    'delegated',
          'com.sulla.workspace-mode': 'container-local-v1',
          ...(launchPersistence?.labels() ?? {}),
          ...agentEgressLabels(egress),
          'com.sulla.agent-id':       metadata.agentId ?? run.state.metadata.wsChannel,
          'com.sulla.job-id':         run.jobId,
          'com.sulla.task-index':     String(run.taskIndex),
          'com.sulla.subject':        subject,
          'com.sulla.org-id':         metadata.orgId ?? '',
          'com.sulla.thread-id':      metadata.threadId ?? '',
          'com.sulla.device-id':      deviceId,
          'com.sulla.capability-jti': capabilityJti,
          ...(version === '2' ? { 'com.sulla.capability-scopes': JSON.stringify(scopes) } : {}),
          'com.sulla.capability-exp': String(issuer.expiresAt),
        },
        stdinOpen:   true,
        env:         { ...configuration.env, ...egress.env },
        binds,
        network:     AGENT_NETWORK,
        extraHosts:  [`host.sulla.internal:${ SULLA_RUNTIME_HOST_GATEWAY }`],
        workingDir:  workspacePath,
        user:        `${ identity.uid }:${ identity.gid }`,
        tmpfs:       {
          '/home/sulla/.claude': `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
          '/home/sulla/.codex':  `rw,uid=${ identity.uid },gid=${ identity.gid },mode=0700`,
        },
        memoryLimit: MEMORY,
        cpuLimit:    CPUS,
        oomScoreAdj: AGENT_OOM_SCORE_ADJ,
      })));
    }
    const startedContainerId = containerId!;
    await registerSullaFilesActor(startedContainerId, metadata.agentId ?? run.state.metadata.wsChannel, run.jobId);
    await connectServiceNetwork(containerName);
    const binding = { ...toolBinding, workspacePath };
    unregisterRuntime = registerAgentContainerRuntime(binding, version === '2' ? issuer : undefined);
    const workspaceSeedSource = !retainedContainer && !wake.callerRequested && !workspaceRestoreNeeded ? run.workspacePath : undefined;
    await workspaceSeeder.startWithSeed(
      startedContainerId, workspacePath, identity,
      async() => {
        if (retainedContainer) await workspaceRecovery.start(retainedContainer);
        else await runtime.start(startedContainerId);
        liveAgentContainerNames.add(containerName);
      },
      workspaceSeedSource,
      workspaceSourceBinding, run.jobId, Boolean(retainedContainer),
    );
    if (workspaceRestoreNeeded && launchPersistence) {
      const restorer = launchRestore.restorer(session.id);
      workspaceRecoveryNotice = restorer.noticeFor(await restorer.restore({
        persistenceHash: launchPersistence.hash, containerName, workspaceRoot: workspacePath,
      }));
    }
    await wake.release();
    if (workspaceRecoveryNotice) {
      workspaceRecovery.appendNoticeToPrompt(run.state.messages as Array<{ role?: string; content?: unknown }>, workspaceRecoveryNotice);
    }
    const prompt = workspaceRecoveryNotice
      ? `${ run.prompt }\n\n[Workspace recovery notice] ${ workspaceRecoveryNotice }`
      : run.prompt;

    return await new Promise((resolve, reject) => {
      const args = [
        'exec', '--', 'docker', 'attach', '--interactive', startedContainerId,
      ];
      const proc = childProcess.spawn(paths.sullaRuntime, args, {
        env:   { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'] as ['pipe', 'pipe', 'pipe'],
      });
      let output = '';
      let providerBuffer = '';
      let settled = false;
      let abortForceTimer: ReturnType<typeof setTimeout> | undefined;
      const pendingSteers = new Set<string>();
      let idleTimer: ReturnType<typeof setTimeout>;
      const unsubscribeSteer = onSteer(run.state, message => {
        const text = steerText(message).trim();
        if (!text || settled || proc.stdin.destroyed || proc.stdin.writableEnded) return false;
        try {
          const id = crypto.randomUUID();
          pendingSteers.add(id);
          proc.stdin.write(`${ JSON.stringify({ type: 'steer', id, message: text }) }\n`, error => {
            if (error) pendingSteers.delete(id);
          });
          return true;
        } catch {
          return false;
        }
      });
      const renewTimer = setInterval(() => {
        issuer.renew(session!.id, () => getMCPServerHost().rebindSession(session!.id, run.state, LEASE_MS, binding))
          .catch(() => log.warn('[AgentContainer] Capability renewal failed'));
      }, RENEW_MS);
      const resetIdle = () => {
        clearTimeout(idleTimer);
        idleTimer = setTimeout(() => {
          log.warn(`[AgentContainer] ${ containerName } idle for 30 minutes; reaping`);
          cleanupOwner.run(`container:${ startedContainerId }`, () => stopAgentContainer(
            runtime, startedContainerId, containerName, 'job-idle-timeout', 'runAgentContainer.resetIdle',
          )).catch(cleanupError => {
            log.error(`[AgentContainer] idle cleanup remains pending for ${ startedContainerId }: ${ (cleanupError as Error).message }`);
          });
          proc.kill('SIGTERM');
        }, IDLE_MS);
      };
      const finish = async(error?: Error) => {
        if (settled) return;
        settled = true;
        runTools.clear(run.state.metadata);
        clearTimeout(idleTimer);
        clearInterval(renewTimer);
        if (abortForceTimer) clearTimeout(abortForceTimer);
        unsubscribeSteer();
        unregisterRuntime?.();
        unregisterRuntime = undefined;
        session?.revoke();
        // Finalize the reply before cleanup: stopping takes seconds and
        // may throw, and neither may hold back or drop the answer's last bubble.
        replyStream.close(run.signal?.aborted ? 'stopped' : error ? 'failed' : 'completed');
        emitProvider('', 'thinking_complete').catch(() => {});
        await leases?.close();
        let cleanupReceipt: AgentContainerCleanupReceipt;
        try {
          cleanupReceipt = await cleanupContainerResources(runtime, startedContainerId, secretDir, undefined, {
            name: containerName, reason: error ? 'job-finished-with-error' : 'job-finished', caller: 'runAgentContainer.finish',
          });
        } catch (cleanupError) {
          reject(new AggregateError(error ? [error, cleanupError] : [cleanupError], 'Agent container cleanup remains pending'));
          return;
        }
        if (error) {
          if (cleanupReceipt.recoveryWorkspacePath) {
            error.message += ` Guest recovery workspace retained at ${ cleanupReceipt.recoveryWorkspacePath }.`;
          }
          reject(error);
        }
        else resolve({
          output: output.slice(-200_000),
          containerName,
          cleanupReceipt,
          recoveryWorkspacePath: cleanupReceipt.recoveryWorkspacePath,
          ...(workspaceRecoveryNotice ? { recoveryNotice: workspaceRecoveryNotice } : {}),
        });
      };
      const emitProvider = async(content: string, kind: string, replyStreamId?: string, replyDisposition?: 'interim' | 'final', replySegment?: number) => {
        const metadata = run.state.metadata as any;
        const channel = metadata.parentWsChannel || metadata.wsChannel;
        const threadId = metadata.parentConversationId || metadata.threadId;
        if (!channel || !threadId) return;
        await getWebSocketClientService().send(channel, {
          type: 'assistant_message',
          data: {
            content, role: 'assistant', kind, thread_id: threadId, timestamp: Date.now(),
            ...(replyStreamId ? { replyStreamId } : {}),
            ...(replyStreamId && replySegment !== undefined ? { replySegment } : {}),
            ...(replyDisposition ? { replyDisposition } : {}),
          },
        }).catch(() => {});
      };
      const metadata = run.state.metadata as any;
      const timing = (run.state as any).__turnTiming ?? metadata.turnTiming;
      const providerName = String(run.provider ?? '').toLowerCase();
      const stepProvider = providerName.includes('codex') ? 'codex' : providerName.includes('claude') ? 'claude' : 'api';
      const stepRunId = typeof timing?.runId === 'string' ? timing.runId : typeof metadata.runId === 'string' ? metadata.runId : crypto.randomUUID();
      // A container subprocess owns its provider stream and lifetime. Keep a
      // local recorder even if the parent turn has one: closing this process
      // must not fail the parent's still-running native tool call.
      const activeStepRecorder = new ToolStepRecorder({
        runId: stepRunId, provider: stepProvider, clock: { now: () => Date.now() }, timing, signal: run.signal,
      });
      const startedClaudeToolIds = new Set<string>();
      proc.once('close', () => { void activeStepRecorder.closeOpenSteps() });
      // Same segment rules as BaseNode: one bubble per continuous reply, one id per bubble.
      const replyStream = new ContainerReplyStream(
        (content, kind, replyStreamId, replyDisposition, replySegment) => { emitProvider(content, kind, replyStreamId, replyDisposition, replySegment).catch(() => {}) },
        new StreamSegmentPolicy(() => crypto.randomUUID()),
        undefined,
        // One channel router per run: a <channel:…> block is held whole across
        // bubbles, delivered once, and shown only as its A2A marker.
        new AgentContainerChannelTagStream({
          state: run.state,
          threadId: String(run.state.metadata.threadId || ''),
          channel: String(run.state.metadata.wsChannel || 'sulla-desktop'),
        }, new ChannelTagExtractor()),
      );
      const processProviderLine = (line: string) => {
        let event: any;
        try { event = JSON.parse(line) } catch { return }
        RunActivity.recordProviderStreamEvent(run.state.metadata, event);
        if (event.type === 'sulla.steer.ack' && typeof event.id === 'string') {
          if (pendingSteers.delete(event.id)) RunActivity.touch(run.state.metadata);
          return;
        }
        replyStream.handleProviderEvent(event);
        if ((event.type === 'item.started' || event.type === 'item.completed') && event.item) {
          const item = event.item;
          const kind = item.item_type ?? item.type;
          const isTool = ['command_execution', 'mcp_tool_call', 'file_change', 'web_search'].includes(kind);
          // Codex: a command or tool call is in flight from started to completed.
          if (typeof item.id === 'string' && isTool) {
            if (event.type === 'item.started') runTools.started(run.state.metadata, item.id, kind === 'command_execution' ? 'a command' : String(item.tool ?? kind));
            else runTools.finished(run.state.metadata, item.id);
          }
          if (kind === 'reasoning') void activeStepRecorder.recordCodexItem(event.type, item);
          if (typeof item.id === 'string' && isTool) void activeStepRecorder.recordCodexItem(event.type, item);
        }
        const nested = event.event;
        if (nested?.type === 'content_block_start' && nested.content_block?.type === 'thinking') {
          activeStepRecorder.startReasoningSpan(`claude-${ String(nested.index ?? 'thinking') }`);
        }
        if (nested?.type === 'content_block_stop' && nested.content_block?.type === 'thinking') {
          activeStepRecorder.finishReasoningSpan(`claude-${ String(nested.index ?? 'thinking') }`);
        }
        if (nested?.type === 'content_block_start' && nested.content_block?.type === 'tool_use') {
          // Claude Code: in flight until its tool_result comes back in a user message.
          if (typeof nested.content_block.id === 'string') runTools.started(run.state.metadata, nested.content_block.id, nested.content_block.name === 'Bash' ? 'a command' : String(nested.content_block.name ?? 'a tool'));
        }
        if (nested?.type === 'content_block_stop' && nested.content_block?.type === 'tool_use' &&
          typeof nested.content_block.id === 'string' && !startedClaudeToolIds.has(nested.content_block.id)) {
          const { id, name, input } = nested.content_block;
          const toolName = String(name ?? 'tool');
          startedClaudeToolIds.add(id);
          void activeStepRecorder.recordClaudeToolStart(id, toolName, input);
        }
        if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block?.type !== 'tool_use' || typeof block.id !== 'string' || startedClaudeToolIds.has(block.id)) continue;
            const name = String(block.name ?? 'tool');
            startedClaudeToolIds.add(block.id);
            void activeStepRecorder.recordClaudeToolStart(block.id, name, block.input);
          }
        }
        if (event.type === 'user' && Array.isArray(event.message?.content)) {
          for (const block of event.message.content) {
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') runTools.finished(run.state.metadata, block.tool_use_id);
            if (block?.type === 'tool_result' && typeof block.tool_use_id === 'string') activeStepRecorder.recordClaudeToolResult(block.tool_use_id, block.is_error === true);
          }
        }
      };
      const onData = (chunk: Buffer, parseProvider = false) => {
        resetIdle();
        RunActivity.touch(run.state.metadata);
        const text = chunk.toString('utf8');
        output += text;
        if (output.length > 400_000) output = output.slice(-200_000);
        if (parseProvider) {
          const lines = `${ providerBuffer }${ text }`.split('\n');
          providerBuffer = lines.pop() ?? '';
          if (providerBuffer.length > 200_000) providerBuffer = providerBuffer.slice(-200_000);
          for (const line of lines) if (line.trim()) processProviderLine(line);
        }
      };
      proc.stdout.on('data', chunk => onData(chunk, true));
      proc.stderr.on('data', chunk => onData(chunk, false));
      proc.stdin.on('error', error => {
        if ((error as NodeJS.ErrnoException).code !== 'EPIPE' && !settled) finish(error).catch(reject);
      });
      proc.once('error', error => { finish(error).catch(reject) });
      proc.once('close', code => { finish(code === 0 ? undefined : new Error(`Agent container exited ${ code }: ${ output.slice(-4_000) }`)).catch(reject) });
      if (run.signal) {
        run.signal.addEventListener('abort', () => {
          proc.stdin.write(`${ JSON.stringify({ type: 'cancel' }) }\n`, () => {});
          abortForceTimer = setTimeout(() => {
            cleanupOwner.run(`container:${ startedContainerId }`, () => stopAgentContainer(
              runtime, startedContainerId, containerName, 'job-abort-timeout', 'runAgentContainer.abortForceTimer',
            )).catch(error => {
              log.error(`[AgentContainer] abort cleanup remains pending for ${ startedContainerId }: ${ (error as Error).message }`);
            });
          }, 6_000);
          abortForceTimer.unref();
        }, { once: true });
      }
      resetIdle();
      proc.stdin.write(`${ JSON.stringify({ type: 'start', prompt }) }\n`, () => {});
    });
  } catch (error) {
    await wake.release().catch(() => undefined);
    unregisterRuntime?.();
    session?.revoke();
    await leases?.close();
    const receipt = await cleanupContainerResources(runtime, containerId, secretDir, undefined, {
      name: containerName, reason: 'job-startup-failed', caller: 'runAgentContainer.catch',
    }).catch(cleanupError => {
      throw new AggregateError([error, cleanupError], 'Agent container startup and cleanup both failed');
    });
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
    await guestExec(['sh', '-c', 'sudo find /dev/shm/sulla-agent-secrets -mindepth 2 -maxdepth 2 -type f -delete 2>/dev/null || true; sudo find /dev/shm/sulla-agent-secrets -mindepth 1 -maxdepth 1 -type d -empty -delete 2>/dev/null || true']);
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
