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
import { AgentContainerPreStart } from './AgentContainerPreStart';
import { agentEgressLabels, prepareAgentEgress as prepareAgentEgressWith, type AgentEgress } from './agentEgress';
import { AgentWorkspaceBinder } from './AgentWorkspaceBinding';
import { probeAgentMcpHost, retryIdempotent, STARTUP_RETRY_DELAYS_MS } from './AgentContainerStartupRetry';
import { registerAgentContainerRuntime, withAgentContainerRuntime, type AgentContainerRuntimeBinding, type AgentContainerRuntimeSupervisor } from './AgentContainerRuntimeRegistry';
import { assertWorkspacePath, ContainerProviderFileTransport } from './ContainerProviderFileTransport';
import { buildContainerProviderKillScript } from './containerProviderKill';
import {
  chownGuestPaths,
  createGuestRuntimeDirectory,
  GUEST_AGENT_WORKSPACES_ROOT,
  GUEST_CONVERSATIONS_ROOT,
  GUEST_PROVIDER_FILES_ROOT,
  GUEST_RUNTIME_ROOT,
  ensureGuestRuntimeDirectories,
  ensureGuestWorktreeDirectories,
  getGuestRuntimeIdentity,
  inspectGuestWorkspaceForCleanup,
  removeGuestPathAtomic,
  seedContentAddressedDirectoryIntoGuest,
  seedDirectoryIntoGuest,
  seedGitWorktreeIntoGuest,
  seedGitWorktreeIntoStableGuest,
  type GuestRuntimeIdentity,
} from './GuestRuntimeTransport';
import { claimGuestWorkspace, type GuestWorkspaceClaim } from './GuestWorkspaceClaim';
import { getIntegrationService } from './IntegrationService';
import { RunActivity } from './RunActivity';
import { runTools } from './RunToolTracker';
import { getServiceLifecycleManager } from './ServiceLifecycleManager';
import { getWebSocketClientService } from './WebSocketClientService';
import { ProviderCliBridgeService, usesContainerVaultAuthority, type ProviderCliAuthMode, type ProviderCliBridgeLease, configuredVaultBrokerProvider } from '../../vault-broker';
import type { TurnTimingProviderRequestSink } from './TurnTiming';
import { redisClient } from '../database/RedisClient';
import {
  withProviderExecutionTransport,
  type ProviderExecutionTransport,
  type ProviderName,
  type ProviderTransportContext,
} from '../languagemodels/ProviderExecutionTransport';
import { cliPinnedModelId } from '../languagemodels/ModelTierResolver';
import { ContainerLifecycleLostError, isContainerLifecycleLost } from '../languagemodels/cliFaultRecovery';
import { ProviderBridgeLeasePool } from './ProviderBridgeLeasePool';
import { claudeCredentialResolver } from '../languagemodels/credentials/ClaudeCredentialResolver';
import { VaultLocked } from '../languagemodels/failures';
import { assertWorkerSubscription } from '../languagemodels/workerSubscriptionGuard';
import { providerCliContainerSettings, type ProviderCliSnapshot } from '@pkg/shared/providerCliSelection';
import { onSteer, steerText } from '../utils/steerChannel';
import { stripProtocolTagsStreaming } from '../utils/stripProtocolTags';
import { ChannelTagExtractor } from '../controllers/ChannelTagExtractor';
import type { StreamContext } from '../controllers/Extractor';
import { resolveMemorySeedDir } from '../utils/sullaPaths';

import { ensureOnDemandService, setOnDemandServiceDemand } from '@pkg/backend/onDemandServices';
import { isSullaRuntimeActive } from '@pkg/backend/sullaRuntime/state';
import { bundledImagesDir, currentBundledImageLock, ensureBundledImages, sullaRuntimeGuestDocker } from '@pkg/backend/bundledImages';
import { resolveSullaServiceImage, shouldRefreshSullaServiceImage } from '@pkg/backend/sullaServiceImages';
import {
  AGENT_NETWORK, agentCaTrust, ensureAgentNetworkCommand,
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
import type { ContainerRuntimeDriver, ContainerRuntimeStartOptions, ContainerSpec } from '@pkg/runtime/containerRuntime';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

import type { BaseThreadState } from '../nodes/Graph';
import { ContainerReplyStream, type ContainerReplyTextRouter } from './ContainerReplyStream';
import { StreamSegmentPolicy } from './StreamSegmentPolicy';
import { hostPort, loopbackOrigin } from '@pkg/utils/instance';
import { DataDiskHealthService } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import { ContainerSlotDiskFloorDeferred, DataDiskHealthFloorProbe } from '@pkg/backend/sullaRuntime/ContainerSlotGate';
import type { SlotGrant } from '@pkg/backend/sullaRuntime/ContainerSlotGate';
import { SullaSettingsModel } from '../database/models/SullaSettingsModel';
import {
  AGENT_CONTAINER_SLOT_SETTINGS, AgentContainerSlotAdmission, agentContainerSlotOwnerKey,
  getAgentContainerSlotAdmission,
} from './AgentContainerSlotAdmission';

const log = Logging.background;
const perf = Logging.perf;
const IDLE_MS = 30 * 60_000;
const LIVENESS_MAX_FAILURES = 3;
const MEMORY = process.env.SULLA_AGENT_MEMORY ?? '4g';
const CPUS = process.env.SULLA_AGENT_CPUS ?? '2';
const CONTAINER_OPERATION_TIMEOUT_MS = 15_000;
const CONTAINER_START_DEADLINE_MS = 30_000;
const CONTAINER_CREDENTIAL_SAFETY_MARGIN_MS = 60_000;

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
type AgentContainerNameOwner = { generation: symbol; dockerId?: string; state: 'creating' | 'created' | 'started' };
class AgentContainerNameOwnerRegistry {
  private readonly owners = new Map<string, AgentContainerNameOwner>();

  get(name: string): AgentContainerNameOwner | undefined { return this.owners.get(name) }

  set(name: string, owner: AgentContainerNameOwner): void { this.owners.set(name, owner) }

  clear(name: string, owner: AgentContainerNameOwner): void {
    if (this.owners.get(name) === owner) this.owners.delete(name);
  }

  markStarted(name: string, dockerId: string): void {
    const owner = this.owners.get(name);
    if (owner?.dockerId === dockerId) owner.state = 'started';
  }
}

const liveAgentContainerNames = new AgentContainerNameOwnerRegistry();
const SLOT_PROBE_TIMEOUT_MS = 5_000;

interface ContainerNameWaiter {
  resolve(release: () => void): void;
  reject(error: Error): void;
  signal?: AbortSignal;
  abortHandler?: () => void;
}

/** Serializes same-name replacement through Docker start, with cancellable FIFO waiters. */
class AgentContainerNameLeaseRegistry {
  private readonly names = new Map<string, { held: boolean; waiters: ContainerNameWaiter[] }>();

  acquire(name: string, signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(this.abortError());
    let entry = this.names.get(name);
    if (!entry) {
      entry = { held: false, waiters: [] };
      this.names.set(name, entry);
    }
    if (!entry.held) {
      entry.held = true;
      return Promise.resolve(this.createRelease(name, entry));
    }

    return new Promise((resolve, reject) => {
      const waiter: ContainerNameWaiter = { resolve, reject, signal };
      waiter.abortHandler = () => {
        const index = entry!.waiters.indexOf(waiter);
        if (index < 0) return;
        entry!.waiters.splice(index, 1);
        signal?.removeEventListener('abort', waiter.abortHandler!);
        reject(this.abortError());
        if (!entry!.held && entry!.waiters.length === 0) this.names.delete(name);
      };
      signal?.addEventListener('abort', waiter.abortHandler, { once: true });
      entry!.waiters.push(waiter);
    });
  }

  private createRelease(name: string, entry: { held: boolean; waiters: ContainerNameWaiter[] }): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = entry.waiters.shift();
      if (next) {
        if (next.abortHandler) next.signal?.removeEventListener('abort', next.abortHandler);
        if (next.signal?.aborted) {
          next.reject(this.abortError());
          this.createRelease(name, entry)();
          return;
        }
        next.resolve(this.createRelease(name, entry));
      } else {
        entry.held = false;
        this.names.delete(name);
      }
    };
  }

  private abortError(): Error {
    const error = new Error('Agent container name lease was aborted');
    error.name = 'AbortError';
    return error;
  }
}

const agentContainerNameLeases = new AgentContainerNameLeaseRegistry();

export function acquireAgentContainerNameLease(name: string, signal?: AbortSignal): Promise<() => void> {
  return agentContainerNameLeases.acquire(name, signal);
}

function clearAgentContainerNameOwner(name: string, owner: AgentContainerNameOwner): void {
  liveAgentContainerNames.clear(name, owner);
}

function markAgentContainerStarted(name: string, dockerId: string): void {
  liveAgentContainerNames.markStarted(name, dockerId);
}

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

function withOperationTimeout<T>(operation: () => PromiseLike<T> | T, action: string, timeoutMs = CONTAINER_OPERATION_TIMEOUT_MS): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new AgentLaunchError(
      `Sulla could not ${ action } within ${ timeoutMs / 1000 } seconds. Please retry.`, true, `${ action } timed out`,
    )), timeoutMs);
    Promise.resolve().then(() => operation()).then(
      value => { clearTimeout(timeout); resolve(value) },
      error => { clearTimeout(timeout); reject(error) },
    );
  });
}

export function assertAgentContainerCapabilityFresh(expiresAtSeconds: number, nowMs = Date.now()): void {
  if (!Number.isFinite(expiresAtSeconds) || expiresAtSeconds * 1000 - nowMs <= CONTAINER_CREDENTIAL_SAFETY_MARGIN_MS) {
    throw new AgentLaunchError(
      'Sulla could not start the assistant because its credentials are about to expire. Please retry to refresh them.',
      true,
      'container capability expires within the 60-second safety margin',
    );
  }
}

export async function startAgentContainerWithFreshCapability(
  assertCredentialsFresh: () => void,
  start: () => Promise<void>,
): Promise<void> {
  assertCredentialsFresh();
  await start();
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

const RENEW_MS = 5 * 60_000;
const TRANSPORT_IMAGE_LABEL = 'com.sulla.agent.transport-version';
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
  state:          BaseThreadState;
  /** In-memory parent turn whose live container may receive the soft-cap exemption. */
  parentState?:   BaseThreadState;
  signal?:        AbortSignal;
  onWaiting?:     (message: string) => void;
  onQueueWait?:   (durationMs: number) => void;
}

export interface AgentContainerResult {
  output:                 string;
  containerName:          string;
  cleanupReceipt:         AgentContainerCleanupReceipt;
  recoveryWorkspacePath?: string;
}

export interface AgentContainerCleanupReceipt {
  removedGuestPaths:       string[];
  retainedGuestPaths:      string[];
  recoveryWorkspacePath?:  string;
  workspaceDecisionReason: string;
}

export interface AgentContainerLifecycle {
  readonly containerName: string;
  readonly workspacePath: string;
  execute<T>(action: () => T): T;
  close(reason?: string, caller?: string): Promise<AgentContainerCleanupReceipt>;
  /** True once the lifecycle is closing or closed (aborted, container gone, secrets wiped). */
  readonly closed?: boolean;
}

export type AgentContainerLifecycleRun = Omit<AgentContainerRun, 'prompt' | 'instructions'> & {
  kind: 'chat' | 'delegated';
  /** Stable key for long-lived chat state. Workspace and provider homes survive container reaping. */
  persistenceKey?: string;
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

function guestExec(args: string[], input?: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      const error = new Error('Guest command was aborted');
      error.name = 'AbortError';
      reject(error);
      return;
    }
    const proc = childProcess.spawn(paths.sullaRuntime, ['exec', '--', ...args], {
      env:   { ...process.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let forceKill: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    proc.stdout.on('data', chunk => { stdout += String(chunk) });
    proc.stderr.on('data', chunk => { stderr += String(chunk) });
    const command = args.slice(0, 4).join(' ');
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (abortHandler) options.signal?.removeEventListener('abort', abortHandler);
      reject(error);
      try { proc.kill('SIGTERM') } catch { /* process may already have exited */ }
      forceKill = setTimeout(() => { try { proc.kill('SIGKILL') } catch { /* process may already have exited */ } }, 250);
      forceKill.unref?.();
    };
    proc.once('error', error => fail(new GuestExecError(
      `sulla-runtime exec ${ command } failed to start: ${ error.message }`, null, command, '',
    )));
    proc.once('close', code => {
      if (forceKill) clearTimeout(forceKill);
      if (settled) return;
      settled = true;
      if (timeout) clearTimeout(timeout);
      if (abortHandler) options.signal?.removeEventListener('abort', abortHandler);
      if (code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const detail = stderr.trim() || 'no stderr';
      reject(new GuestExecError(
        `sulla-runtime exec ${ command } exited ${ code }: ${ detail }`, code, command, stderr.trim(),
      ));
    });
    if (options.timeoutMs && options.timeoutMs > 0) {
      timeout = setTimeout(() => fail(new GuestExecError(
        `sulla-runtime exec ${ command } timed out after ${ options.timeoutMs }ms`, null, command, '',
      )), options.timeoutMs);
    }
    if (options.signal) {
      abortHandler = () => {
        const error = new Error('Guest command was aborted');
        error.name = 'AbortError';
        fail(error);
      };
      options.signal.addEventListener('abort', abortHandler, { once: true });
      if (options.signal.aborted) abortHandler();
    }
    if (input !== undefined) proc.stdin.end(input);
    else proc.stdin.end();
  });
}

/** Docker runtime adapter for Electron, whose Docker daemon lives in the Sulla VM. */
export class GuestDockerRuntimeDriver implements ContainerRuntimeDriver {
  constructor(private readonly runGuestExec = guestExec) {}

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
    return (await withOperationTimeout(
      () => this.runGuestExec(args, undefined, { timeoutMs: CONTAINER_OPERATION_TIMEOUT_MS }), 'create assistant container',
    )).stdout.trim();
  }

  async start(id: string, options: ContainerRuntimeStartOptions = {}): Promise<void> {
    const timeoutMs = Math.min(options.timeoutMs ?? CONTAINER_START_DEADLINE_MS, CONTAINER_START_DEADLINE_MS);
    await withOperationTimeout(
      () => this.runGuestExec(['docker', 'start', id], undefined, { timeoutMs, signal: options.signal }), 'start assistant container', timeoutMs,
    );
  }
  async inspect(id: string): Promise<any> {
    return JSON.parse((await withOperationTimeout(
      () => this.runGuestExec(['docker', 'inspect', id], undefined, { timeoutMs: CONTAINER_OPERATION_TIMEOUT_MS }), 'inspect assistant container',
    )).stdout)[0];
  }
  async remove(id: string, force = true): Promise<void> {
    await withOperationTimeout(
      () => this.runGuestExec(['docker', 'rm', ...(force ? ['--force'] : []), id], undefined, { timeoutMs: CONTAINER_OPERATION_TIMEOUT_MS }), 'remove assistant container',
    ).catch(error => {
      if (!String(error).includes('No such container')) throw error;
    });
  }

  async list(label?: string): Promise<any[]> {
    const args = ['docker', 'ps', '--all', '--format', '{{json .}}'];
    if (label) args.push('--filter', `label=${ label }`);
    const output = (await this.runGuestExec(args)).stdout.trim();
    return output ? output.split('\n').map(line => JSON.parse(line)) : [];
  }

  async listAgentContainerIds(): Promise<readonly string[]> {
    const output = (await this.runGuestExec([
      'docker', 'ps', '--quiet', '--no-trunc', '--filter', 'label=com.sulla.workload=agent',
    ], undefined, { timeoutMs: SLOT_PROBE_TIMEOUT_MS })).stdout;

    return [...new Set(output.split(/\r?\n/).map(id => id.trim()).filter(Boolean))];
  }
}

/** One gate is shared for this guest daemon; callers pass their launch runtime only to the first construction. */
function slotAdmissionFor(runtime: GuestDockerRuntimeDriver): AgentContainerSlotAdmission {
  const existing = getAgentContainerSlotAdmission();
  if (existing) return existing;

  return getAgentContainerSlotAdmission(() => new AgentContainerSlotAdmission({
    inventory: { listAgentContainerIds: () => runtime.listAgentContainerIds() },
    capSettings: {
      // Soft limit: verified-live children may exceed this count; the disk floor is hard for every birth.
      readCap: () => SullaSettingsModel.getSetting(AGENT_CONTAINER_SLOT_SETTINGS.softCap.property, AGENT_CONTAINER_SLOT_SETTINGS.softCap.defaultValue),
    },
    diskFloorSettings: {
      readFloorBytes: () => SullaSettingsModel.getSetting(AGENT_CONTAINER_SLOT_SETTINGS.diskFloorBytes.property, AGENT_CONTAINER_SLOT_SETTINGS.diskFloorBytes.defaultValue),
    },
    diskProbe: new DataDiskHealthFloorProbe(new DataDiskHealthService({
      execCommand: async(_options: unknown, ...command: string[]) =>
        (await guestExec(command, undefined, { timeoutMs: SLOT_PROBE_TIMEOUT_MS })).stdout,
    } as any)),
  }))!;
}

export interface LegacyAgentContainerIdentityResolver {
  resolve(jobId: string, taskIndex: number): Promise<{ subject: string; deviceId: string; orgId?: string; agentId?: string; threadId?: string } | undefined>;
}

/** Reconstructs live bindings from current and upgrade-era Docker labels. */
export class GuestAgentContainerRuntimeSupervisor implements AgentContainerRuntimeSupervisor {
  constructor(private readonly runtime: ContainerRuntimeDriver = new GuestDockerRuntimeDriver(),
    private readonly legacyIdentity?: LegacyAgentContainerIdentityResolver, private readonly timeoutMs = 10_000) {}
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
      const binding = { podId: details.Name?.replace(/^\//, '') ?? container.Names, subject,
        orgId: labels['com.sulla.org-id'] || legacy?.orgId, agentId: labels['com.sulla.agent-id'] || legacy?.agentId,
        jobId, taskIndex, threadId: labels['com.sulla.thread-id'] || legacy?.threadId, deviceId,
        workspacePath: details?.Config?.WorkingDir ?? '', origin: 'inventory' as const };
      this.recovered.remember(binding, details, details.Id ?? container.ID ?? container.Id);
      bindings.push(binding);
    }
    return bindings;
  }
}

export async function removeAgentContainer(
  runtime: ContainerRuntimeDriver,
  id: string,
  name: string,
  reason: string,
  caller: string,
): Promise<void> {
  log.info(`[AgentContainer] remove name=${ safeName(name) } reason=${ safeName(reason) } caller=${ safeName(caller) }`);
  const ownerAtRemoval = liveAgentContainerNames.get(name);
  try {
    await withOperationTimeout(() => runtime.remove(id), 'remove the previous assistant container');
    await withOperationTimeout(() => getAgentContainerSlotAdmission()?.notifyRemoved(id) ?? Promise.resolve(), 'confirm assistant container removal').catch(error => {
      log.warn(`[AgentContainer] Slot inventory did not confirm removal of ${ safeName(id) }: ${ (error as Error)?.message ?? error }`);
    });
  } finally {
    if (ownerAtRemoval?.dockerId === id) clearAgentContainerNameOwner(name, ownerAtRemoval);
  }
}

async function revokeStaleContainerCapability(labels: Record<string, string>): Promise<void> {
  const jti = labels['com.sulla.capability-jti'];
  if (jti) await withOperationTimeout(
    () => redisClient.set(`sulla:capability:revoked:${ jti }`, '1', Math.ceil(LEASE_MS / 1000)),
    'revoke the previous assistant capability',
  );
}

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
  const owner = liveAgentContainerNames.get(name);
  let existing: any;
  try {
    existing = await runtime.inspect(name);
  } catch (error) {
    if (/no such (container|object)|not found/i.test((error as Error).message)) return;
    throw error;
  }
  if (!existing) {
    if (owner?.state === 'started') clearAgentContainerNameOwner(name, owner);
    return;
  }
  const isStopped = existing.State?.Running === false && existing.State?.Restarting !== true && existing.State?.Status !== 'created';
  if (owner && (owner.state === 'creating' || !isStopped)) {
    throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'legacy container name is owned by a live lifecycle');
  }
  if (owner?.dockerId && owner.dockerId !== existing.Id) {
    throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'container name ownership changed during retirement');
  }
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
  await revokeStaleContainerCapability(labels);
  await removeAgentContainer(runtime, existing.Id, name, 'delegated-runtime-restart', 'createAgentContainerLifecycle');
  await unregisterSullaFilesActor(existing.Id);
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
  // Chat personas can change on the same thread. The create-conflict path
  // verifies the principal and thread, revokes the old lease and removes its
  // Files actor before creating the replacement with its own capability.
  if (kind === 'chat') return await prepare();
  if (legacyJobId && legacyJobId !== identity.jobId) {
    await retireRestartContainer(runtime, { ...identity, jobId: legacyJobId, taskIndex: 0 });
  }
  await retireRestartContainer(runtime, identity);
  return await prepare();
}

export interface AgentContainerBirthAdmission {
  admission: AgentContainerSlotAdmission;
  state: BaseThreadState;
  parentState?: BaseThreadState;
  ownerKey: string;
  signal?: AbortSignal;
  onWaiting?: (message: string) => void;
  onQueueWait?: (durationMs: number) => void;
  /** A slot reserved before workspace seeding; consumed by the first create attempt. */
  preAdmittedGrant?: SlotGrant;
  /** Set by the lifecycle while it holds the same-name lease through Docker start. */
  nameLeaseHeld?: boolean;
  /** The same-task incumbent was already retired before count admission. */
  incumbentRetired?: boolean;
  /** Prevent a delayed conflict retry from creating or booting with stale credentials. */
  assertCredentialsFresh?: () => void;
  /** Allows the birth helper to release/reacquire its same-name lease around admission waits. */
  releaseNameLease?: () => void;
  acquireNameLease?: () => Promise<void>;
  /** Refreshes the per-birth capability after a disk-floor queue wait. */
  refreshCredentials?: () => Promise<void>;
}

function throwIfAgentContainerBirthAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const error = new Error('Agent container birth was aborted while waiting for a slot');
  error.name = 'AbortError';
  throw error;
}

async function retireConflictingContainerBeforeAdmission(runtime: ContainerRuntimeDriver, spec: ContainerSpec): Promise<string | undefined> {
  const owner = liveAgentContainerNames.get(spec.name);
  let existing: any;
  try {
    existing = await runtime.inspect(spec.name);
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    if (/not found|no such (container|object)|does not exist/i.test(message)) return undefined;
    throw new AgentLaunchError('Sulla could not inspect the previous assistant container before admission.', true, message);
  }
  if (!existing) {
    if (owner?.state === 'started') clearAgentContainerNameOwner(spec.name, owner);
    return undefined;
  }
  const isStopped = existing.State?.Running === false && existing.State?.Restarting !== true && existing.State?.Status !== 'created';
  if (owner && (owner.state === 'creating' || !isStopped)) {
    throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'container name is owned by a live lifecycle');
  }
  if (owner?.dockerId && owner.dockerId !== existing.Id) {
    throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'container name ownership changed during replacement');
  }
  if (existing.Config?.Labels?.['com.sulla.workload'] !== 'agent') {
    throw new AgentLaunchError('Sulla could not safely replace the conflicting assistant container.', false, 'container name is owned by another workload');
  }
  if (spec.labels) {
    const actual = existing.Config?.Labels ?? {};
    const identityLabels = ['com.sulla.job-id', 'com.sulla.task-index', 'com.sulla.thread-id', 'com.sulla.subject', 'com.sulla.org-id', 'com.sulla.device-id'] as const;
    if (identityLabels.some(label => spec.labels![label] !== undefined && actual[label] !== spec.labels![label])) {
      throw new AgentLaunchError('Sulla could not safely replace the conflicting assistant container.', false, 'container name belongs to another agent task');
    }
  }
  const id = existing.Id ?? spec.name;
  await revokeStaleContainerCapability(existing.Config?.Labels ?? {});
  await removeAgentContainer(runtime, id, spec.name, 'stale-container-replacement', 'createAgentContainerLifecycle');
  if (existing.Id) await unregisterSullaFilesActor(existing.Id);

  return existing.Id;
}

async function createContainerOnce(
  runtime: ContainerRuntimeDriver,
  spec: ContainerSpec,
  birth: AgentContainerBirthAdmission,
  preserveUnboundGrantForCaller: boolean,
): Promise<string> {
  throwIfAgentContainerBirthAborted(birth.signal);
  const preAdmittedGrant = birth.preAdmittedGrant;
  birth.preAdmittedGrant = undefined;
  const grant = preAdmittedGrant ?? await birth.admission.acquire(
    birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait,
  );
  if (grant.warningReason) log.warn(`[AgentContainer] ${ grant.warningReason }`);
  let dockerId: string | undefined;
  let bound = false;
  try {
    const dispatch = () => runtime.create(spec);
    dockerId = await birth.admission.dispatchWithDiskFloor(birth.signal, birth.assertCredentialsFresh, dispatch,
      warning => log.warn(`[AgentContainer] ${ warning }`));
    await birth.admission.bindContainer(grant.reservationId, dockerId);
    bound = true;
    throwIfAgentContainerBirthAborted(birth.signal);

    return dockerId;
  } catch (error) {
    const retryNameConflict = !dockerId && /conflict|already in use/i.test((error as Error)?.message ?? String(error));
    if (retryNameConflict || (preserveUnboundGrantForCaller && !dockerId)) birth.preAdmittedGrant = grant;
    if (dockerId) {
      await removeAgentContainer(runtime, dockerId, spec.name, 'container-birth-aborted', 'createAgentContainerLifecycle').catch(() => {});
    }
    if (bound && dockerId) await birth.admission.releaseContainerReservation(dockerId).catch(() => {});
    if (!retryNameConflict && !(preserveUnboundGrantForCaller && !dockerId)) await birth.admission.release(grant.reservationId).catch(() => {});

    throw error;
  }
}

export async function createAgentContainer(
  runtime: ContainerRuntimeDriver,
  spec: ContainerSpec,
  birth: AgentContainerBirthAdmission,
): Promise<string> {
  const ownsNameLease = !birth.nameLeaseHeld;
  let releaseNameLease = ownsNameLease ? await agentContainerNameLeases.acquire(spec.name, birth.signal) : undefined;
  if (ownsNameLease) birth.nameLeaseHeld = true;
  const releaseAttemptLease = () => {
    if (ownsNameLease) {
      birth.nameLeaseHeld = false;
      releaseNameLease?.();
      releaseNameLease = undefined;
    } else birth.releaseNameLease?.();
  };
  const reacquireAttemptLease = async() => {
    if (ownsNameLease) {
      releaseNameLease = await agentContainerNameLeases.acquire(spec.name, birth.signal);
      birth.nameLeaseHeld = true;
    } else if (birth.acquireNameLease) await birth.acquireNameLease();
    else throw new Error('Agent container disk deferral cannot reacquire its name lease');
  };
  const owner: AgentContainerNameOwner = { generation: Symbol(spec.name), state: 'creating' };
  const retiredDockerIds = new Set<string>();
  // The lifecycle that supplied a pre-admitted grant owns its final release.
  const preserveUnboundGrantForCaller = birth.preAdmittedGrant !== undefined;
  try {
    try {
      if (!birth.incumbentRetired) {
        const retiredId = await retireConflictingContainerBeforeAdmission(runtime, spec);
        if (retiredId) retiredDockerIds.add(retiredId);
      }
      liveAgentContainerNames.set(spec.name, owner);
      const id = await createContainerOnce(runtime, spec, birth, preserveUnboundGrantForCaller);
      owner.dockerId = id;
      owner.state = 'created';
      return id;
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      if (!/conflict|already in use/i.test(message)) throw error;
      let existing: any;
      try {
        existing = await withOperationTimeout(() => runtime.inspect(spec.name), 'inspect the previous assistant container');
      } catch (inspectError) {
        const inspectMessage = (inspectError as Error)?.message ?? String(inspectError);
        if (!/not found|no such (container|object)|does not exist/i.test(inspectMessage)) {
          throw new AgentLaunchError('Sulla could not safely replace a stale assistant container. Please retry.', true, message);
        }
      }
      const currentOwner = liveAgentContainerNames.get(spec.name);
      if (currentOwner && currentOwner !== owner) {
        throw new AgentLaunchError('This chat is already using its assistant container. Please retry in a moment.', true, 'container name is owned by a live lifecycle');
      }
      if (existing && existing.Config?.Labels?.['com.sulla.workload'] !== 'agent') {
        throw new AgentLaunchError('Sulla could not safely replace the conflicting assistant container.', false, 'container name is owned by another workload');
      }
      if (existing && spec.labels) {
        const expected = spec.labels;
        const actual = existing.Config?.Labels ?? {};
        const identityLabels = ['com.sulla.job-id', 'com.sulla.task-index', 'com.sulla.thread-id', 'com.sulla.subject', 'com.sulla.org-id', 'com.sulla.device-id'] as const;
        if (identityLabels.some(label => expected[label] !== undefined && actual[label] !== expected[label])) {
          throw new AgentLaunchError('Sulla could not safely replace the conflicting assistant container.', false, 'container name belongs to another agent task');
        }
      }
      try {
        if (existing) {
          // Pre-admission retirement can race with Docker's by-name conflict
          // response. Do not repeat destructive cleanup for the same confirmed
          // incumbent; a second ID still receives the full identity guard above.
          if (!existing.Id || !retiredDockerIds.has(existing.Id)) {
            await revokeStaleContainerCapability(existing.Config?.Labels ?? {});
            await withOperationTimeout(
              () => removeAgentContainer(runtime, existing.Id ?? spec.name, spec.name, 'stale-container-replacement', 'createAgentContainerLifecycle'),
              'remove the previous assistant container',
            );
            if (existing.Id) await withOperationTimeout(() => unregisterSullaFilesActor(existing.Id), 'remove the previous assistant Files actor');
          }
        }
        const id = await createContainerOnce(runtime, spec, birth, preserveUnboundGrantForCaller);
        owner.dockerId = id;
        owner.state = 'created';
        return id;
      } catch (retryError) {
        if (retryError instanceof ContainerSlotDiskFloorDeferred) throw retryError;
        if ((retryError as Error)?.name === 'AbortError') throw retryError;
        if (retryError instanceof AgentLaunchError && retryError.detail.includes('safety margin')) throw retryError;
        throw new AgentLaunchError('Sulla could not start the assistant container because its previous instance is still being removed. Please retry.', true, (retryError as Error)?.message ?? String(retryError));
      }
    }
  } catch (error) {
    if (error instanceof ContainerSlotDiskFloorDeferred) {
      if (!owner.dockerId) clearAgentContainerNameOwner(spec.name, owner);
      const queuedGrant = birth.preAdmittedGrant;
      birth.preAdmittedGrant = undefined;
      if (queuedGrant) await birth.admission.release(queuedGrant.reservationId).catch(() => {});
      releaseAttemptLease();
      birth.preAdmittedGrant = await birth.admission.acquire(
        birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait,
      );
      if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
      throwIfAgentContainerBirthAborted(birth.signal);
      await reacquireAttemptLease();
      await birth.refreshCredentials?.();
      birth.assertCredentialsFresh?.();
      return await createAgentContainer(runtime, spec, birth);
    }
    if (!owner.dockerId) clearAgentContainerNameOwner(spec.name, owner);
    throw error;
  } finally {
    if (ownsNameLease) {
      birth.nameLeaseHeld = false;
      releaseNameLease?.();
    }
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
      // The transport-v1 fallback keeps ordinary tools usable, but Clerk requires transport v2; relaunch after the current image is available.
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

async function unregisterSullaFilesActor(containerId: string): Promise<void> {
  if (!/^[a-f0-9]{64}$/.test(containerId)) return;
  await guestExec(
    ['sh', '-c', 'sudo rm -f "/var/lib/sulla/files-fuse/actors/$1"', 'sh', containerId],
    undefined,
    { timeoutMs: CONTAINER_OPERATION_TIMEOUT_MS },
  );
}

async function cleanupContainerResources(
  runtime: ContainerRuntimeDriver,
  containerId: string | undefined,
  secretDir: string | undefined,
  providerFiles?: ContainerProviderFileTransport,
  workspacePath?: string,
  guestPaths: string[] = [],
  removal: { name: string; reason: string; caller: string } = {
    name: containerId ?? 'unknown', reason: 'resource-cleanup', caller: 'cleanupContainerResources',
  },
  workspaceClaim?: GuestWorkspaceClaim,
): Promise<AgentContainerCleanupReceipt> {
  const failures: unknown[] = [];
  const receipt: AgentContainerCleanupReceipt = {
    removedGuestPaths:       [],
    retainedGuestPaths:      [],
    workspaceDecisionReason: workspacePath ? 'workspace cleanup not evaluated' : 'no guest workspace was created',
  };
  let containerRemoved = !containerId;
  if (containerId) {
    await cleanupOwner.run(`container:${ containerId }`, () => removeAgentContainer(runtime, containerId, removal.name, removal.reason, removal.caller))
      .then(async() => {
        containerRemoved = true;
        await unregisterSullaFilesActor(containerId);
      })
      .catch(error => failures.push(error));
  }
  if (containerRemoved) {
    if (providerFiles) {
      try { await providerFiles.dispose() } catch (error) { failures.push(error) }
    }
    for (const guestPath of guestPaths) {
      try {
        await removeGuestPathAtomic(guestPath);
        receipt.removedGuestPaths.push(guestPath);
      } catch (error) {
        failures.push(error);
      }
    }
    if (workspacePath) {
      let decision: Awaited<ReturnType<typeof inspectGuestWorkspaceForCleanup>>;
      try {
        decision = await inspectGuestWorkspaceForCleanup(workspacePath);
      } catch (error) {
        decision = {
          remove: false,
          reason: `workspace retained because its cleanup state could not be inspected safely: ${ (error as Error)?.message ?? error }`,
        };
      }
      receipt.workspaceDecisionReason = decision.reason;
      if (decision.remove) {
        try {
          await removeGuestPathAtomic(workspacePath);
          receipt.removedGuestPaths.push(workspacePath);
        } catch (error) {
          failures.push(error);
        }
      } else if (!decision.persistent) {
        receipt.retainedGuestPaths.push(workspacePath);
        receipt.recoveryWorkspacePath = workspacePath;
      }
    }
  } else if (workspacePath) {
    receipt.workspaceDecisionReason = 'workspace retained because the container could not be removed safely';
    receipt.retainedGuestPaths.push(workspacePath);
    receipt.recoveryWorkspacePath = workspacePath;
  }
  if (secretDir) {
    await cleanupOwner.run(`secrets:${ secretDir }`, () => removeContainerSecrets(secretDir)).catch(error => failures.push(error));
  }
  // Never release use ownership while a container might still be running. A
  // failed release leaves only a dead holder that confirmed cleanup reclaims.
  if (containerRemoved && workspaceClaim) {
    await workspaceClaim.release().catch(error => log.warn(`[AgentContainer] workspace claim release deferred to cleanup reconciliation: ${ (error as Error)?.message ?? error }`));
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

/** Seed an isolated guest-owned clone; never mount host files or shared Git metadata. */
async function prepareCheckout(source: string | undefined, jobKey: string): Promise<string | undefined> {
  if (!source) return undefined;
  return await seedGitWorktreeIntoGuest(source, jobKey);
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
  private readonly toolConfigs = new Map<string, Promise<{ ref: string; claudePath: string; codexOverrides: readonly string[] }>>();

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
        providerConfig:          bridge.config,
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

  private ensureToolConfig(sessionId: string): Promise<{ ref: string; claudePath: string; codexOverrides: readonly string[] }> {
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
export async function createAgentContainerLifecycle(run: AgentContainerLifecycleRun): Promise<AgentContainerLifecycle> {
  throwIfAgentContainerBirthAborted(run.signal);
  const runtime = new GuestDockerRuntimeDriver();
  const admission = slotAdmissionFor(runtime);
  const containerName = `sulla-agent-${ safeName(run.jobId) }-${ run.taskIndex }`;
  const birth: AgentContainerBirthAdmission = {
    admission,
    state: run.state,
    parentState: run.parentState,
    ownerKey: agentContainerSlotOwnerKey(run.jobId, run.taskIndex),
    signal: run.signal,
    onWaiting: run.onWaiting,
    onQueueWait: run.onQueueWait,
  };
  let releaseNameLease: (() => void) | undefined;
  const releaseContainerName = () => {
    const release = releaseNameLease;
    releaseNameLease = undefined;
    birth.nameLeaseHeld = false;
    release?.();
  };
  const acquireContainerName = async() => {
    releaseNameLease = await acquireAgentContainerNameLease(containerName, run.signal);
    birth.nameLeaseHeld = true;
  };
  birth.releaseNameLease = releaseContainerName;
  birth.acquireNameLease = acquireContainerName;
  const preStart = new AgentContainerPreStart(guestExec);
  const capabilityJti = crypto.randomUUID();
  const lifecycleAbort = new AbortController();
  let leases: ContainerSessionLeases | undefined;
  let secretDir: string | undefined;
  let containerId: string | undefined;
  let workspacePath: string | undefined;
  let recoveredLegacyWorkspace = false;
  let workspaceClaim: GuestWorkspaceClaim | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let slotLifecycleId: string | undefined;
  const guestRuntimePaths: string[] = [];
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

  try {
    await acquireContainerName();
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
    const metadata = run.state.metadata as { userId?: string; orgId?: string; agentId?: string; threadId?: string; deviceId?: string; allowedToolNames?: string[] };
    // Identity resolution is read-only. Resolve it and retire only an incumbent
    // with the same task identity before admission, otherwise a restart at the
    // cap can wait forever while its own stale container occupies the last slot.
    const identityTask = phase('identity', async() => {
      const [identity, deviceId] = await Promise.all([
        getGuestRuntimeIdentity(),
        metadata.deviceId ? Promise.resolve(metadata.deviceId) : getDesktopDeviceId(),
      ]);
      return { identity, deviceId };
    });
    const subjectTask = phase('vaultPrincipal', async() => {
      if (!usesContainerVaultAuthority()) return metadata.userId;
      const signal = run.signal;

      if (run.provider === 'claude-code') {
        if (!await waitForVaultUnlock(VAULT_UNLOCK_TIMEOUT_MS, signal) && !signal?.aborted) {
          throw new VaultLocked('claude-code', { cause: 'Vault not ready after the startup grace period' });
        }
        return await configuredVaultBrokerProvider.getLocalVaultPrincipalId(signal).catch(error => {
          if (error instanceof Error && error.name === 'AbortError') throw error;
          throw new VaultLocked('claude-code', { cause: error });
        });
      }

      if (!await waitForVaultUnlock(VAULT_UNLOCK_TIMEOUT_MS, signal) && !signal?.aborted) {
        throw await lockedVaultError();
      }

      return await configuredVaultBrokerProvider.getLocalVaultPrincipalId(signal);
    });
    const [{ identity, deviceId }, subject] = await Promise.all([identityTask, subjectTask]);
    if (!subject) throw new Error('Agent capability requires an authenticated user identity');
    const agentId = metadata.agentId ?? run.state.metadata.wsChannel;
    if (!agentId) throw new Error('Agent container requires an agent identity');
    const restartIdentity: RestartContainerIdentity = {
      jobId: run.jobId, taskIndex: run.taskIndex, threadId: metadata.threadId ?? '',
      subject, deviceId, agentId, orgId: metadata.orgId,
    };
    if (run.legacyConversationJobId && run.legacyConversationJobId !== run.jobId) {
      await phase('retireLegacyIncumbent', () => retireRestartContainer(runtime, {
        ...restartIdentity, jobId: run.legacyConversationJobId!, taskIndex: 0,
      }));
    }
    await phase('retireIncumbent', () => retireRestartContainer(runtime, restartIdentity));
    birth.incumbentRetired = true;

    // Hold an admission reservation before workspace seeding, guest writes or
    // capability/session creation. A waiter spends no finite credentials while
    // the data disk is below its floor or the soft count cap is full.
    releaseContainerName();
    birth.preAdmittedGrant = await phase('slotAdmission', () =>
      admission.acquire(birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait));
    throwIfAgentContainerBirthAborted(run.signal);
    await acquireContainerName();
    const cliSettings = providerCliContainerSettings(run.providerCliSnapshot);
    const { image, version } = await phase('image', () => ensureAgentImage().catch((error) => {
      throw new AgentLaunchError('Sulla is still loading its assistant', true, (error as Error)?.message ?? String(error));
    }));
    log.info('[AgentContainer] Image ready');
    throwIfAgentContainerBirthAborted(run.signal);
    await phase('hostRelay', () => ensureHostRelay(image).catch((error) => {
      throw new AgentLaunchError('Sulla is still starting its tools', true, (error as Error)?.message ?? String(error));
    }));
    log.info('[AgentContainer] Host relay ready');
    const toolsServiceTask = phase('toolsService', () => waitForToolsService());
    const toolsReady = await toolsServiceTask;
    if (!toolsReady) {
      throw new AgentLaunchError('Sulla is still starting its tools', true,
        'sulla-tools is unavailable; container agents require hostname-based tool routing');
    }
    const allowed = metadata.allowedToolNames;
    const scopes = allowed === undefined || allowed.includes('exec') ? ['*'] : allowed;
    const toolBinding: AgentContainerRuntimeBinding = {
      podId: containerName, subject, orgId: metadata.orgId, agentId, jobId: run.jobId,
      taskIndex: run.taskIndex, threadId: metadata.threadId, deviceId, workspacePath: run.workspacePath ?? '',
    };
    const jobKey = `${ safeName(run.jobId) }-${ run.taskIndex }`;
    const stableKey = run.persistenceKey
      ? crypto.createHash('sha256').update(run.persistenceKey).digest('hex').slice(0, 32)
      : undefined;
    const dirsTask = phase('dirs', () => prepareAgentContainerWorkspace(runtime, run.kind, restartIdentity, run.legacyConversationJobId, async() => {
      const operations = {
        createEphemeral: (key: string) => createGuestRuntimeDirectory(GUEST_AGENT_WORKSPACES_ROOT, `${ key }-`),
        seedEphemeral:   seedGitWorktreeIntoGuest,
        prepareStableSource: () => ensureGuestWorktreeDirectories(identity),
        seedStable:      (source: string, target: string, key?: string) => seedGitWorktreeIntoStableGuest(source, target, key, { image }),
      };
      if (!stableKey) {
        const workspace = await AgentWorkspaceBinder.bind({ jobKey, source: run.workspacePath }, operations);
        const dirs = {
          workspace,
          claudeHome: undefined,
          codexHome: undefined,
          persistentRoot: undefined,
        };
        workspaceClaim = await claimGuestWorkspace(dirs.workspace, containerName);
        return dirs;
      }
      const [persistentRoot, persistentWorkspace, , claudeHome, codexHome] = await ensureGuestRuntimeDirectories(
        GUEST_CONVERSATIONS_ROOT,
        [stableKey, `${ stableKey }/workspace`, `${ stableKey }/home`, `${ stableKey }/home/claude`, `${ stableKey }/home/codex`],
      );
      workspaceClaim = await claimGuestWorkspace(persistentWorkspace, containerName);
      const workspace = await AgentWorkspaceBinder.bind({
        jobKey, source: run.workspacePath, stableWorkspace: persistentWorkspace, recoverExisting: run.recoverExistingWorkspace,
      }, operations);
      if (workspace !== persistentWorkspace) {
        await workspaceClaim.release();
        workspaceClaim = await claimGuestWorkspace(workspace, containerName);
        recoveredLegacyWorkspace = true;
      }
      const dirs = { workspace, claudeHome, codexHome, persistentRoot };
      return dirs;
    }));
    const memorySeedTask = phase('memorySeed', () => seedContentAddressedDirectoryIntoGuest(
      resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, 'memory-seed',
    ));
    const providerFilesTask = phase('providerFiles', () => ContainerProviderFileTransport.create())
      .then(files => { providerFiles = files; return files });
    const egressTask = phase('egress', () => prepareAgentEgress());
    const chownTask = phase('chown', async() => {
      const dirs = await dirsTask;
      await chownGuestPaths([dirs.workspace], identity);
    });
    const setup = await Promise.allSettled([
      dirsTask, memorySeedTask, providerFilesTask, egressTask, chownTask,
    ] as const);
    const failedSetup = setup.find((result): result is PromiseRejectedResult => result.status === 'rejected');
    if (failedSetup) throw failedSetup.reason;
    const [dirsResult, memorySeedResult, providerFilesResult, egressResult] = setup as [
      PromiseFulfilledResult<Awaited<typeof dirsTask>>,
      PromiseFulfilledResult<Awaited<typeof memorySeedTask>>,
      PromiseFulfilledResult<Awaited<typeof providerFilesTask>>,
      PromiseFulfilledResult<Awaited<typeof egressTask>>,
      PromiseFulfilledResult<Awaited<typeof chownTask>>,
    ];
    const dirs = dirsResult.value;
    const memorySeedPath = memorySeedResult.value;
    const egress = egressResult.value;
    providerFiles = providerFilesResult.value;
    workspacePath = dirs.workspace;
    // Resolving the directory changes no session claim. Rebinding here would invalidate the lease just provisioned.
    const binding = { ...toolBinding, workspacePath };
    const providerWorkspace = workspacePath;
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
    const earlyGrant = birth.preAdmittedGrant;
    if (!earlyGrant) throw new Error('Agent container admission reservation was lost during workspace preparation');
    releaseContainerName();
    birth.preAdmittedGrant = await phase('slotAdmissionRecheck', () =>
      admission.recheck(birth.ownerKey, birth.parentState ?? birth.state, earlyGrant, birth.signal, birth.onWaiting, birth.onQueueWait));
    throwIfAgentContainerBirthAborted(run.signal);
    await acquireContainerName();
    if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
    throwIfAgentContainerBirthAborted(run.signal);
    const installationSecret = getChatCompletionsServer().getApiToken();
    if (!installationSecret) throw new Error('Desktop tool API is not initialized');
    const issuer = leases = new ContainerSessionLeases(toolBinding, getMCPServerHost(),
      scopes, capabilityJti, deriveCapabilitySigningKey(installationSecret), LEASE_MS,
      new GuestSessionLeaseFiles(`/dev/shm/sulla-agent-secrets/${ containerName }-${ capabilityJti }`, identity), version);
    toolSession = getMCPServerHost().registerSession(run.state, IDLE_MS + 5 * 60_000, toolBinding, version);
    const capability = issuer.issue(toolSession.id);
    birth.assertCredentialsFresh = () => assertAgentContainerCapabilityFresh(issuer.expiresAt);
    secretDir = await phase('secrets', () => provisionContainerSecrets(`${ containerName }-${ capabilityJti }`, {
      SULLA_API_TOKEN: capability, SULLA_TOOL_SESSION: toolSession.id,
    }, identity));
    const binds = [
      `${ secretDir }:/run/secrets/sulla-agent:ro`,
      `${ workspacePath }:${ workspacePath }:rw`,
      '/mnt/worktrees:/mnt/worktrees:rw',
      providerFiles.bindMount,
      `${ memorySeedPath }:/opt/sulla-memory-seed:ro`,
      ...(dirs.claudeHome ? [`${ dirs.claudeHome }:/home/sulla/.claude:rw`] : []),
      ...(dirs.codexHome ? [`${ dirs.codexHome }:/home/sulla/.codex:rw`] : []),
      ...sullaFilesGuestBinds(),
      ...egress.binds,
      ...cliSettings.binds,
    ];
    const containerSpec: ContainerSpec = {
      name:   containerName,
      image,
      labels: {
        'com.sulla.workload':       'agent',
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
      },
      autoRemove: true,
      stdinOpen:  true,
      env:        {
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
      },
      memoryLimit: MEMORY,
      cpuLimit:    CPUS,
      oomScoreAdj: AGENT_OOM_SCORE_ADJ,
    };
    let filesActorAttemptId = crypto.randomUUID();
    const createAndPrepareContainer = async() => {
      containerSpec.labels!['com.sulla.capability-exp'] = String(issuer.expiresAt);
      containerId = await phase('create', () => createAgentContainer(runtime, containerSpec, birth));
      filesActorAttemptId = crypto.randomUUID();
      // Files publication and network membership use one abortable wall-clock budget.
      await phase('preStart', () => preStart.prepare(containerId!, agentId, run.jobId, filesActorAttemptId, run.signal));
    };
    birth.refreshCredentials = async() => {
      if (!toolSession || !leases) return;
      await leases.renew(toolSession.id, () => getMCPServerHost().rebindSession(
        toolSession!.id, run.state, IDLE_MS + 5 * 60_000, binding,
      ));
    };
    await createAndPrepareContainer();
    await phase('start', async() => {
      for (;;) {
        try {
          await retryIdempotent(
            remainingMs => admission.dispatchWithDiskFloor(
              run.signal,
              birth.assertCredentialsFresh,
              () => runtime.start(containerId!, { timeoutMs: remainingMs, signal: run.signal }),
              warning => log.warn(`[AgentContainer] ${ warning }`),
            ), STARTUP_RETRY_DELAYS_MS, 'agent container start', message => log.warn(`[AgentContainer] ${ message }`),
            {
              signal: run.signal, timeoutMs: CONTAINER_START_DEADLINE_MS,
              shouldRetry: error => !(error instanceof ContainerSlotDiskFloorDeferred),
            },
          );
          return;
        } catch (error) {
          if (!(error instanceof ContainerSlotDiskFloorDeferred)) {
            // A failed start has an uncertain outcome until the exact ID is reconciled.
            const aborted = error instanceof Error && error.name === 'AbortError';
            const observed = containerId
              ? await withOperationTimeout(() => runtime.inspect(containerId!), 'reconcile assistant container start outcome').catch(() => undefined)
              : undefined;
            if (!aborted && (observed?.State?.Running === true || observed?.State?.Status === 'running')) {
              birth.assertCredentialsFresh?.();
              return;
            }
            birth.assertCredentialsFresh?.();
            throw error;
          }

          // A disk-floor deferral is not a successful start, even if an earlier
          // start attempt had an ambiguous response. Reconcile and remove only
          // this immutable ID before releasing capacity and joining admission.
          const deferredId = containerId!;
          const observed = await withOperationTimeout(
            () => runtime.inspect(deferredId), 'reconcile deferred assistant container start',
          ).catch(() => undefined);
          if (observed?.State?.Running === true || observed?.State?.Status === 'running') {
            log.warn(`[AgentContainer] Removing ambiguous running container ${ safeName(deferredId) } before disk-floor requeue`);
          }
          await preStart.fenceFilesActor(deferredId, filesActorAttemptId);
          await removeAgentContainer(runtime, deferredId, containerName, 'disk-floor-deferral', 'createAgentContainerLifecycle.start');
          await admission.releaseContainerReservation(deferredId).catch(() => {});
          containerId = undefined;
          releaseContainerName();
          birth.preAdmittedGrant = await admission.acquire(
            birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait,
          );
          if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
          throwIfAgentContainerBirthAborted(run.signal);
          await acquireContainerName();
          await birth.refreshCredentials?.();
          birth.assertCredentialsFresh?.();
          await createAndPrepareContainer();
        }
      }
    });
    markAgentContainerStarted(containerName, containerId!);
    releaseContainerName();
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
      'egress', 'create', 'filesActor', 'network', 'start', 'mcpProbe',
    ].map(name => `${ name }Ms=${ phaseMs[name] ?? 0 }`).join(' ') } totalMs=${ Date.now() - launchStartedAt }`);
    firstRunTrace('chat', 'agent container started', { provider: run.provider, ...phaseMs, totalMs: Date.now() - launchStartedAt });
    unregisterRuntime = registerAgentContainerRuntime(binding, version === '2' ? issuer : undefined);
    slotLifecycleId = admission.registerLiveLifecycle(run.state);
    const abortGraph = (reason: string) => {
      log.warn(`[AgentContainer] ${ containerName } failed: ${ reason }`);
      const graphAbort = run.state.metadata.options?.abort as { abort?: () => void } | undefined;
      try { graphAbort?.abort?.() } catch { /* graph is already unwinding */ }
      lifecycleAbort.abort();
    };
    const createBridge = (provider: ProviderName, _pinnedModel: string | undefined): Promise<ProviderCliBridgeLease> => {
      return (async() => {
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
            const anthropicAccount = await getIntegrationService().getActiveAccountId('anthropic').catch(() => '');
            if (!anthropicAccount) {
              throw new VaultLocked('claude-code', { cause: credential.kind === 'none' && credential.unavailable ? 'Claude credential authority unavailable' : 'No connected Claude or Anthropic account' });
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
        if (slotLifecycleId) admission.unregisterLiveLifecycle(run.state, slotLifecycleId);
        slotLifecycleId = undefined;
        toolSession?.revoke();
        await leases?.close();
        const bridges = await Promise.allSettled(providerBridges?.all() ?? []);
        for (const bridge of bridges) {
          if (bridge.status !== 'fulfilled') continue;
          bridge.value.revoke();
          await bridge.value.close().catch(() => {});
        }
        providerBridgeRefs.clear();
        await redisClient.set(`sulla:capability:revoked:${ capabilityJti }`, '1', Math.max(1, (leases?.expiresAt ?? 0) - Math.floor(Date.now() / 1000))).catch(() => {});
        return await cleanupContainerResources(runtime, containerId, secretDir, providerFiles, recoveredLegacyWorkspace ? undefined : workspacePath, guestRuntimePaths, {
          name: containerName, reason: closeRemoval.reason, caller: closeRemoval.caller,
        }, workspaceClaim);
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
      workspacePath: providerWorkspace,
      execute<T>(action: () => T): T {
        return withAgentContainerRuntime(binding, () => withProviderExecutionTransport(providerTransport, action));
      },
      close,
      get closed() { return closePromise !== undefined || lifecycleAbort.signal.aborted; },
    };
  } catch (error) {
    if (birth.preAdmittedGrant) {
      const reservationId = birth.preAdmittedGrant.reservationId;
      birth.preAdmittedGrant = undefined;
      await admission.release(reservationId).catch(() => {});
    }
    lifecycleAbort.abort();
    if (renewTimer) clearInterval(renewTimer);
    if (livenessTimer) clearInterval(livenessTimer);
    unregisterRuntime?.();
    if (slotLifecycleId) admission.unregisterLiveLifecycle(run.state, slotLifecycleId);
    slotLifecycleId = undefined;
    toolSession?.revoke();
    await leases?.close();
    const bridges = await Promise.allSettled(providerBridges?.all() ?? []);
    for (const bridge of bridges) {
      if (bridge.status !== 'fulfilled') continue;
      bridge.value.revoke();
      await bridge.value.close().catch(() => {});
    }
    await redisClient.set(`sulla:capability:revoked:${ capabilityJti }`, '1', Math.max(1, (leases?.expiresAt ?? 0) - Math.floor(Date.now() / 1000))).catch(() => {});
    const receipt = await (closePromise ??
      cleanupContainerResources(runtime, containerId, secretDir, providerFiles, recoveredLegacyWorkspace ? undefined : workspacePath, guestRuntimePaths, {
        name: containerName, reason: 'lifecycle-startup-failed', caller: 'createAgentContainerLifecycle.catch',
      }, workspaceClaim)).catch(cleanupError => {
      if (containerId) void admission.releaseContainerReservation(containerId).catch(() => {});
      throw new AggregateError([error, cleanupError], 'Agent container startup and cleanup both failed');
    });
    if (containerId) await admission.releaseContainerReservation(containerId).catch(() => {});
    if (receipt.recoveryWorkspacePath && error instanceof Error) {
      error.message += ` Guest recovery workspace retained at ${ receipt.recoveryWorkspacePath }.`;
    }
    throw error;
  } finally {
    releaseContainerName();
  }
}

export async function runAgentContainer(run: AgentContainerRun): Promise<AgentContainerResult> {
  throwIfAgentContainerBirthAborted(run.signal);
  const runtime = new GuestDockerRuntimeDriver();
  const admission = slotAdmissionFor(runtime);
  const containerName = `sulla-agent-${ safeName(run.jobId) }-${ run.taskIndex }`;
  const birth: AgentContainerBirthAdmission = {
    admission,
    state: run.state,
    parentState: run.parentState,
    ownerKey: agentContainerSlotOwnerKey(run.jobId, run.taskIndex),
    signal: run.signal,
    onWaiting: run.onWaiting,
    onQueueWait: run.onQueueWait,
  };
  let releaseNameLease: (() => void) | undefined;
  const releaseContainerName = () => {
    const release = releaseNameLease;
    releaseNameLease = undefined;
    birth.nameLeaseHeld = false;
    release?.();
  };
  const acquireContainerName = async() => {
    releaseNameLease = await acquireAgentContainerNameLease(containerName, run.signal);
    birth.nameLeaseHeld = true;
  };
  birth.releaseNameLease = releaseContainerName;
  birth.acquireNameLease = acquireContainerName;
  const preStart = new AgentContainerPreStart(guestExec);
  let image: string;
  let version: TransportImage['version'];
  let session: ReturnType<ReturnType<typeof getMCPServerHost>['registerSession']> | undefined;
  let secretDir: string | undefined;
  const capabilityJti = crypto.randomUUID();
  let leases: ContainerSessionLeases | undefined;
  let containerId: string | undefined;
  let workspacePath: string | undefined;
  let workspaceClaim: GuestWorkspaceClaim | undefined;
  let unregisterRuntime: (() => void) | undefined;
  let slotLifecycleId: string | undefined;
  const guestRuntimePaths: string[] = [];
  try {
    await acquireContainerName();
    const identity = await getGuestRuntimeIdentity();
    const metadata = run.state.metadata as { userId?: string; orgId?: string; agentId?: string; threadId?: string; deviceId?: string; allowedToolNames?: string[] };
    const deviceId = metadata.deviceId ?? await getDesktopDeviceId();
    const subject = usesContainerVaultAuthority()
      ? await configuredVaultBrokerProvider.getLocalVaultPrincipalId(run.signal)
      : metadata.userId;
    if (!subject) throw new Error('Agent capability requires an authenticated user identity');
    await retireRestartContainer(runtime, {
      jobId: run.jobId, taskIndex: run.taskIndex, threadId: metadata.threadId ?? '', subject,
      deviceId, agentId: metadata.agentId ?? run.state.metadata.wsChannel, orgId: metadata.orgId,
    });
    birth.incumbentRetired = true;
    releaseContainerName();
    birth.preAdmittedGrant = await admission.acquire(
      birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait,
    );
    if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
    throwIfAgentContainerBirthAborted(run.signal);
    await acquireContainerName();
    ({ image, version } = await ensureAgentImage());
    await ensureHostRelay(image);
    const allowed = metadata.allowedToolNames;
    const scopes = allowed === undefined || allowed.includes('exec') ? ['*'] : allowed;
    const toolBinding: AgentContainerRuntimeBinding = {
      podId: containerName, subject, orgId: metadata.orgId,
      agentId: metadata.agentId ?? run.state.metadata.wsChannel, jobId: run.jobId,
      taskIndex: run.taskIndex, threadId: metadata.threadId, deviceId, workspacePath: run.workspacePath ?? '',
    };
    const toolsServiceHealthy = await waitForToolsService();
    if (!toolsServiceHealthy) throw new Error('sulla-tools is unavailable; container agents require hostname-based tool routing');
    const jobKey = `${ safeName(run.jobId) }-${ run.taskIndex }`;
    const checkout = await prepareCheckout(run.workspacePath, jobKey);
    workspacePath = checkout ?? await createGuestRuntimeDirectory(GUEST_AGENT_WORKSPACES_ROOT, `${ jobKey }-`);
    workspaceClaim = await claimGuestWorkspace(workspacePath, containerName);
    const memorySeedPath = await seedDirectoryIntoGuest(resolveMemorySeedDir(), `${ GUEST_RUNTIME_ROOT }/memory-seed`, `${ jobKey }-`);
    guestRuntimePaths.push(memorySeedPath);
    await chownGuestPaths([workspacePath, memorySeedPath], identity);
    const egress = await prepareAgentEgress();
    const earlyGrant = birth.preAdmittedGrant;
    if (!earlyGrant) throw new Error('Agent container admission reservation was lost during workspace preparation');
    releaseContainerName();
    birth.preAdmittedGrant = await admission.recheck(
      birth.ownerKey, birth.parentState ?? birth.state, earlyGrant, birth.signal, birth.onWaiting, birth.onQueueWait,
    );
    throwIfAgentContainerBirthAborted(run.signal);
    await acquireContainerName();
    if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
    throwIfAgentContainerBirthAborted(run.signal);
    const installationSecret = getChatCompletionsServer().getApiToken();
    if (!installationSecret) throw new Error('Desktop tool API is not initialized');
    const issuer = leases = new ContainerSessionLeases(toolBinding, getMCPServerHost(),
      scopes, capabilityJti, deriveCapabilitySigningKey(installationSecret), LEASE_MS,
      new GuestSessionLeaseFiles(`/dev/shm/sulla-agent-secrets/${ containerName }-${ capabilityJti }`, identity), version);
    session = getMCPServerHost().registerSession(run.state, IDLE_MS + 5 * 60_000, toolBinding, version);
    const token = issuer.issue(session.id);
    birth.assertCredentialsFresh = () => assertAgentContainerCapabilityFresh(issuer.expiresAt);
    birth.refreshCredentials = async() => {
      if (!session || !leases) return;
      await leases.renew(session.id, () => getMCPServerHost().rebindSession(
        session!.id, run.state, IDLE_MS + 5 * 60_000, toolBinding,
      ));
    };
    const configuration = containerEnvironment(run, token, session.id, 'http://sulla_tools:3000');
    secretDir = await provisionContainerSecrets(`${ containerName }-${ capabilityJti }`, configuration.secrets, identity);
    const binds = [
      `${ secretDir }:/run/secrets/sulla-agent:rw`,
      `${ workspacePath }:${ workspacePath }:rw`,
      `${ memorySeedPath }:/opt/sulla-memory-seed:ro`,
      ...sullaFilesGuestBinds(),
      ...egress.binds,
    ];
    const containerSpec: ContainerSpec = {
      name:   containerName,
      image,
      labels: {
        'com.sulla.workload':       'agent',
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
      autoRemove:  true,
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
    };
    let filesActorAttemptId = crypto.randomUUID();
    const createAndPrepareContainer = async() => {
      containerSpec.labels!['com.sulla.capability-exp'] = String(leases!.expiresAt);
      containerId = await createAgentContainer(runtime, containerSpec, birth);
      filesActorAttemptId = crypto.randomUUID();
      await preStart.prepare(containerId, metadata.agentId ?? run.state.metadata.wsChannel, run.jobId, filesActorAttemptId, run.signal);
    };
    await createAndPrepareContainer();
    const binding = { ...toolBinding, workspacePath };
    for (;;) {
      try {
        // No await follows the freshness check before the attached Docker-start dispatch.
        await admission.assertDiskFloorForDispatch(
          run.signal, birth.assertCredentialsFresh, warning => log.warn(`[AgentContainer] ${ warning }`),
        );
        unregisterRuntime = registerAgentContainerRuntime(binding, version === '2' ? issuer : undefined);
        slotLifecycleId = admission.registerLiveLifecycle(run.state);
        break;
      } catch (error) {
        if (!(error instanceof ContainerSlotDiskFloorDeferred)) throw error;
        const deferredId = containerId!;
        const observed = await withOperationTimeout(
          () => runtime.inspect(deferredId), 'reconcile deferred attached assistant start',
        ).catch(() => undefined);
        if (observed?.State?.Running === true || observed?.State?.Status === 'running') {
          log.warn(`[AgentContainer] Removing ambiguous running container ${ safeName(deferredId) } before attached disk-floor requeue`);
        }
        unregisterRuntime?.();
        unregisterRuntime = undefined;
        if (slotLifecycleId) admission.unregisterLiveLifecycle(run.state, slotLifecycleId);
        slotLifecycleId = undefined;
        await preStart.fenceFilesActor(deferredId, filesActorAttemptId);
        await removeAgentContainer(runtime, deferredId, containerName, 'disk-floor-deferral', 'runAgentContainer.start');
        await admission.releaseContainerReservation(deferredId).catch(() => {});
        containerId = undefined;
        releaseContainerName();
        birth.preAdmittedGrant = await admission.acquire(
          birth.ownerKey, birth.parentState ?? birth.state, birth.signal, birth.onWaiting, birth.onQueueWait,
        );
        if (birth.preAdmittedGrant.warningReason) log.warn(`[AgentContainer] ${ birth.preAdmittedGrant.warningReason }`);
        throwIfAgentContainerBirthAborted(run.signal);
        await acquireContainerName();
        await birth.refreshCredentials?.();
        birth.assertCredentialsFresh?.();
        await createAndPrepareContainer();
      }
    }
    const startedContainerId = containerId!;

    return await new Promise((resolve, reject) => {
      const args = ['exec', '--', 'docker', 'start', '--attach', '--interactive', startedContainerId];
      const proc = childProcess.spawn(paths.sullaRuntime, args, {
        env:   { ...process.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      proc.once('spawn', () => {
        void retryIdempotent(async() => {
          throwIfAgentContainerBirthAborted(run.signal);
          const details = await withOperationTimeout(
            () => runtime.inspect(startedContainerId), 'confirm attached assistant container start',
          );
          throwIfAgentContainerBirthAborted(run.signal);
          if (details?.State?.Running !== true && details?.State?.Status !== 'running') {
            throw new Error('Agent container has not reached the running state');
          }
        }, STARTUP_RETRY_DELAYS_MS, 'agent container start confirmation', message => log.warn(`[AgentContainer] ${ message }`),
        { signal: run.signal, timeoutMs: CONTAINER_START_DEADLINE_MS })
          .then(() => {
            if (run.signal?.aborted || liveAgentContainerNames.get(containerName)?.dockerId !== startedContainerId) {
              const error = new Error('Attached agent container start confirmation arrived for a stale or canceled birth');
              error.name = run.signal?.aborted ? 'AbortError' : 'AgentContainerGenerationError';
              throw error;
            }
            markAgentContainerStarted(containerName, startedContainerId);
            releaseContainerName();
          })
          .catch(error => proc.emit('error', error));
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
          cleanupOwner.run(`container:${ startedContainerId }`, () => removeAgentContainer(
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
        if (slotLifecycleId) admission.unregisterLiveLifecycle(run.state, slotLifecycleId);
        slotLifecycleId = undefined;
        session?.revoke();
        // Finalize the reply before cleanup: container removal takes seconds and
        // may throw, and neither may hold back or drop the answer's last bubble.
        replyStream.close(run.signal?.aborted ? 'stopped' : error ? 'failed' : 'completed');
        emitProvider('', 'thinking_complete').catch(() => {});
        await leases?.close();
        await redisClient.set(`sulla:capability:revoked:${ capabilityJti }`, '1', Math.max(1, (leases?.expiresAt ?? 0) - Math.floor(Date.now() / 1000))).catch(() => {});
        let cleanupReceipt: AgentContainerCleanupReceipt;
        try {
          cleanupReceipt = await cleanupContainerResources(runtime, startedContainerId, secretDir, undefined, workspacePath, guestRuntimePaths, {
            name: containerName, reason: error ? 'job-finished-with-error' : 'job-finished', caller: 'runAgentContainer.finish',
          }, workspaceClaim);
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
            cleanupOwner.run(`container:${ startedContainerId }`, () => removeAgentContainer(
              runtime, startedContainerId, containerName, 'job-abort-timeout', 'runAgentContainer.abortForceTimer',
            )).catch(error => {
              log.error(`[AgentContainer] abort cleanup remains pending for ${ startedContainerId }: ${ (error as Error).message }`);
            });
          }, 6_000);
          abortForceTimer.unref();
        }, { once: true });
      }
      resetIdle();
      proc.stdin.write(`${ JSON.stringify({ type: 'start', prompt: run.prompt }) }\n`, () => {});
    });
  } catch (error) {
    if (birth.preAdmittedGrant) {
      const reservationId = birth.preAdmittedGrant.reservationId;
      birth.preAdmittedGrant = undefined;
      await admission.release(reservationId).catch(() => {});
    }
    unregisterRuntime?.();
    if (slotLifecycleId) admission.unregisterLiveLifecycle(run.state, slotLifecycleId);
    slotLifecycleId = undefined;
    session?.revoke();
    await leases?.close();
    await redisClient.set(`sulla:capability:revoked:${ capabilityJti }`, '1', Math.max(1, (leases?.expiresAt ?? 0) - Math.floor(Date.now() / 1000))).catch(() => {});
    const receipt = await cleanupContainerResources(runtime, containerId, secretDir, undefined, workspacePath, guestRuntimePaths, {
      name: containerName, reason: 'job-startup-failed', caller: 'runAgentContainer.catch',
    }, workspaceClaim).catch(cleanupError => {
      if (containerId) void admission.releaseContainerReservation(containerId).catch(() => {});
      throw new AggregateError([error, cleanupError], 'Agent container startup and cleanup both failed');
    });
    if (containerId) await admission.releaseContainerReservation(containerId).catch(() => {});
    if (receipt.recoveryWorkspacePath && error instanceof Error) {
      error.message += ` Guest recovery workspace retained at ${ receipt.recoveryWorkspacePath }.`;
    }
    throw error;
  } finally {
    releaseContainerName();
  }
}

/** Remove agent containers and their secrets when Sulla stops (never at startup: it races starting chats). */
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
      const labels = details?.Config?.Labels ?? {};
      const jti = labels['com.sulla.capability-jti'];
      const exp = Number(labels['com.sulla.capability-exp'] ?? 0);
      if (jti) await redisClient.set(`sulla:capability:revoked:${ jti }`, '1', Math.max(Math.ceil(LEASE_MS / 1000), exp - Math.floor(Date.now() / 1000))).catch(() => {});
      const id = details.Id ?? container.ID ?? container.Names;
      const name = details.Name?.replace(/^\//, '') ?? container.Names ?? id;
      await cleanupOwner.run(`container:${ id }`, () => removeAgentContainer(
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
