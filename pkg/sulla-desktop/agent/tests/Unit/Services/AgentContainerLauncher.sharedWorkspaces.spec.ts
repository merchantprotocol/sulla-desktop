// SPDX-License-Identifier: GPL-2.0-or-later
// S2-c launcher wiring: the real createAgentContainerLifecycle with only the guest subprocess faked.
import '../../Support/TestHomeEnv';

import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentContainerLifecycle } from '../../../services/AgentContainerLauncher';
import { createAgentContainerLifecycle, reapOrphanAgentContainers, resetAgentContainerImageResolution, AgentLaunchError } from '../../../services/AgentContainerLauncher';
import { agentContainerWakeBindings } from '../../../services/AgentContainerWakeBindings';
import { CONTAINER_PROVIDER_FILES_PATH } from '../../../services/ContainerProviderFileTransport';
import { GUEST_AGENT_WORKSPACES_ROOT, GUEST_PROVIDER_FILES_ROOT, GUEST_RUNTIME_ROOT } from '../../../services/GuestRuntimeTransport';
import { SharedWorkspaceLayout } from '../../../services/workspaces/SharedWorkspaceLayout';
import { SharedWorkspaceSession } from '../../../services/workspaces/SharedWorkspaceSession';
import { SharedWorkspaceSessionBusyError } from '../../../services/workspaces/SharedWorkspaceErrors';
import { StalledWorkBlockerReporter } from '../../../services/StalledWorkBlockerReporter';
import { providerCliSnapshotForSelection } from '@pkg/shared/providerCliSelection';
import { getProviderExecutionTransport } from '../../../languagemodels/ProviderExecutionTransport';
import { runCommand } from '../../../tools/util/CommandRunner';

import { getMCPServerHost } from '@pkg/main/MCPServerHost';

import type { BaseThreadState } from '../../../nodes/Graph';

const edges = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  getApiToken: vi.fn(() => 'fixture-desktop'),
  getGuestRuntimeIdentity: vi.fn(async() => ({ uid: 1000, gid: 1000 })),
  createGuestRuntimeDirectory: vi.fn(async() => '/fixture/work'),
  seedContentAddressedDirectoryIntoGuest: vi.fn(async() => ''),
  seedDirectoryIntoGuest: vi.fn(async() => ''),
  chownGuestPaths: vi.fn(async() => {}),
  providerFilesDispose: vi.fn(async() => {}),
  createProviderFiles: vi.fn(),
  cliHold: vi.fn(),
}));
beforeEach(() => {
  edges.seedContentAddressedDirectoryIntoGuest.mockImplementation(async() => `${ GUEST_RUNTIME_ROOT }/memory-seed/memory-seed-${ 'a'.repeat(64) }`);
  edges.createGuestRuntimeDirectory.mockImplementation(async() => `${ GUEST_AGENT_WORKSPACES_ROOT }/fixture`);
  edges.createProviderFiles.mockImplementation(async() => ({ bindMount: `${ GUEST_PROVIDER_FILES_ROOT }/container-abcdefgh1234:${ CONTAINER_PROVIDER_FILES_PATH }:ro`, dispose: edges.providerFilesDispose }));
});
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: edges.spawn, execFile: edges.execFile }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test', getPath: () => '/tmp' } } }));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ getChatCompletionsServer: () => ({ getApiToken: edges.getApiToken }) }));
vi.mock('@pkg/main/power/WakeAdmissionRuntime', () => ({ getWakeAdmission: () => ({
  readiness: () => ({ ready: true }),
  onHumanWakeEvidence: () => undefined,
  admitStart: async(_request: unknown, start: (signal: AbortSignal) => unknown) => start(new AbortController().signal),
}) }));
vi.mock('../../../services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({ send: async() => true }) }));
vi.mock('../../../services/AgentLaunchDiskPressureNotice', () => ({ AgentLaunchDiskPressureNotice: class { notice(): void {} } }));
vi.mock('@pkg/backend/sullaServiceImages', () => ({ resolveSullaServiceImage: () => ({ image: 'fixture:v1' }), shouldRefreshSullaServiceImage: () => false }));
vi.mock('@pkg/main/sullaFilesMountManager', () => ({ getSullaFilesMountManager: () => ({ guestMountAvailable: () => false }) }));
vi.mock('@pkg/main/threat-proxy', () => ({ egressEnforced: async() => false, applyCurrentEgressPolicy: async() => {} }));
vi.mock('@pkg/agent/utils/sullaPaths', async original => ({ ...await original<object>(), resolveMemorySeedDir: () => '/fixture/seed' }));
vi.mock('../../../services/GuestRuntimeTransport', async original => ({ ...await original<object>(),
  getGuestRuntimeIdentity: edges.getGuestRuntimeIdentity, createGuestRuntimeDirectory: edges.createGuestRuntimeDirectory,
  seedContentAddressedDirectoryIntoGuest: edges.seedContentAddressedDirectoryIntoGuest, seedDirectoryIntoGuest: edges.seedDirectoryIntoGuest,
  chownGuestPaths: edges.chownGuestPaths, ContainerWorkspaceSeeder: class { async startWithSeed(_id: string, _ws: string, _identity: unknown, start: () => Promise<void>) { await start() } }, ensureGuestRuntimeDirectory: async(parent: string, name: string) => `${ parent }/${ name }`, ensureGuestRuntimeDirectories: async(root: string, names: string[]) => names.map(n => `${ root }/${ n }`), removeGuestPathAtomic: async() => {}, inspectGuestWorkspaceForCleanup: async() => ({ remove: true }),
}));
vi.mock('../../../services/GuestWorkspaceClaim', () => ({ claimGuestWorkspace: async() => ({ release: async() => {} }) }));
vi.mock('../../../services/ContainerProviderFileTransport', async original => ({ ...await original<object>(),
  ContainerProviderFileTransport: { create: edges.createProviderFiles, reopen: edges.createProviderFiles },
}));
vi.mock('@pkg/main/vmStorageRetention/ProviderCliCacheRuntime', () => ({ providerCliCacheRuntime: { liveSnapshots: { hold: edges.cliHold }, fence: { admit: async() => ({ release: () => {} }) } } }));
vi.mock('@pkg/vault-broker', async original => ({ ...await original<object>(), usesContainerVaultAuthority: () => false }));
vi.mock('../../../database/models/WorkFileClaimModel', () => ({ WorkFileClaimModel: { listActive: async() => [] } }));
vi.mock('../../../database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, scan: async() => ['0', []], onReady: () => {} } }));

const state = {
  messages: [],
  metadata: {
    action: 'use_tools', threadId: 'thread', wsChannel: 'sulla-desktop', agentId: 'agent', deviceId: 'device', userId: 'owner',
    llmModel: '', llmLocal: false, cycleComplete: false, waitingForUser: false, isSubAgent: false, subAgentDepth: 0,
    options: {}, currentNodeId: '', consecutiveSameNode: 0, iterations: 0, revisionCount: 0, maxIterationsReached: false,
    memory: { knowledgeBaseContext: '', chatSummariesContext: '' },
    subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
    finalSummary: '', finalState: 'running', returnTo: null,
    allowedToolNames: ['meta/ping'],
  },
} as unknown as BaseThreadState;

/** What `docker inspect` reports for a container created with these `docker create` args (binds and tmpfs echoed back). */
function inspectCreated(args: string[]) {
  const binds = volumesOf(args);
  const tmpfs = Object.fromEntries(args.flatMap((a, i) => args[i - 1] === '--tmpfs' ? [[a.slice(0, a.indexOf(':')), a.slice(a.indexOf(':') + 1)]] : []));
  const bindMounts = binds.map(bind => {
    const [source, destination, mode = 'rw'] = bind.split(':');
    return { Type: 'bind', Source: source, Destination: destination, RW: mode !== 'ro', Mode: mode, Propagation: 'rprivate' };
  });
  const tmpfsMounts = Object.keys(tmpfs).map(destination => ({ Type: 'tmpfs', Destination: destination, RW: true }));
  return { Id: 'a'.repeat(64), State: { Running: true, Status: 'running' }, HostConfig: { Binds: binds, Tmpfs: tmpfs }, Mounts: [...bindMounts, ...tmpfsMounts] };
}

/** Every guest command the launcher ran (`sulla-runtime exec -- <args>`), with a Docker that answers "running". */
function fakeGuest() {
  const calls: string[][] = [];
  resetAgentContainerImageResolution();
  vi.stubEnv('SULLA_AGENT_IMAGE', 'fixture:v1');
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({})));
  let createArgs: string[] = [];
  // Set by retain(): the created container, stopped, as a later resume finds it.
  let retained: { env: string[]; running: boolean } | undefined;
  const respond = (args: string[]): string => {
    if (args.slice(0, 3).join(' ') === 'docker image inspect') {
      return JSON.stringify([{ Id: 'sha256:' + '1'.repeat(64), Config: { Labels: { 'com.sulla.agent.transport-version': '2' } } }]);
    }
    if (args.includes('sulla-provider-workspace-marker')) return '__SULLA_PROVIDER_LAYOUT_MISSING__';
    if (args.includes('sulla-guest-id') || args.join(' ').includes('id -u')) return '1000\n1000';
    if (args[0] === 'docker' && args[1] === 'create') { createArgs = args; return 'a'.repeat(64) }
    if (retained && args[0] === 'docker' && args[1] === 'ps') return JSON.stringify({ ID: 'a'.repeat(64), Names: nameOf(createArgs) });
    if (retained && args[0] === 'docker' && args[1] === 'start') retained.running = true;
    if (retained && args[0] === 'docker' && args[1] === 'inspect') {
      return JSON.stringify([{
        ...inspectCreated(createArgs), Name: `/${ nameOf(createArgs) }`,
        State:  { Running: retained.running, Status: retained.running ? 'running' : 'exited' },
        Config: {
          Labels: Object.fromEntries(labelsOf(createArgs).map(label => [label.slice(0, label.indexOf('=')), label.slice(label.indexOf('=') + 1)])),
          Env: retained.env, WorkingDir: createArgs[createArgs.indexOf('--workdir') + 1],
        },
      }]);
    }
    if (args[0] === 'docker' && args[1] === 'inspect') return JSON.stringify([inspectCreated(createArgs)]);
    return '';
  };
  edges.execFile.mockImplementation((_bin: string, argv: string[], _opts: unknown, cb: (e: null, out: string, err: string) => void) => {
    calls.push(argv);
    queueMicrotask(() => cb(null, respond(argv.slice(2)), ''));
    return { stdin: new PassThrough() };
  });
  edges.spawn.mockImplementation((_cmd: string, argv: string[]) => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const args = argv.slice(2);
    calls.push(argv);
    p.stdin.on('data', () => {});
    if (args.includes('--attach')) return p;
    queueMicrotask(() => { p.stdout.write(respond(args)); p.emit('close', 0) });
    return p;
  });
  const guestArgs = () => calls.map(argv => argv.slice(2));
  const retain = (env: string[]) => { retained = { env, running: false }; calls.length = 0 };
  return { calls, guestArgs, retain, created: () => guestArgs().find(a => a[0] === 'docker' && a[1] === 'create') };
}

function labelsOf(args: string[]) { return args.flatMap((a, i) => args[i - 1] === '--label' ? [a] : []) }
function volumesOf(args: string[]) { return args.flatMap((a, i) => args[i - 1] === '--volume' ? [a] : []) }
function nameOf(args: string[]) { return args[args.indexOf('--name') + 1] }

function preparation() {
  const probes: string[][] = [];
  return {
    probes,
    ensureAgentImage: async() => ({ image: 'fixture:v1', version: '2' as const }),
    ensureHostRelay: async() => undefined,
    guestExec: async(args: string[]) => { probes.push(args); return { stdout: '', stderr: '' } as any },
  };
}
const admission = { waitUntilAwake: async() => undefined, admit: async(_k: unknown, _s: unknown, _sig: unknown, start: (s: AbortSignal) => unknown) => start(new AbortController().signal) } as any;

const sharedDecision = { mode: 'shared' as const, repo: 'acme/widgets', rule: 'code-with-repo' as any, reason: 'r' };

function fakeSharedPort(opts: { outcome?: 'joined' | 'sandboxed' | 'throw'; error?: Error; jobId?: string } = {}) {
  const layout = SharedWorkspaceLayout.forRepo('acme/widgets');
  const session = SharedWorkspaceSession.for(layout, opts.jobId ?? 'job1', 0);
  const workspace = { repo: layout.repo, containerName: layout.containerName, checkoutPath: layout.root, storeVolume: 'v' };
  const worktree = { workspace, branch: 'sulla/job1-t0', path: `${ layout.root }/wt/sulla-job1-t0`, readOnly: false };
  const join = { session, workspace, worktree, identity: { uid: 10_001, gid: 1000 }, caPresent: false, homeIsNew: true, storeEnv: {}, decision: sharedDecision,
    timings: { imageMs: 0, ensureMs: 0, checkMs: 0, attachMs: 0, dirsMs: 0 } };
  const port = {
    join: vi.fn(async() => {
      if (opts.outcome === 'throw') throw opts.error ?? new Error('boom');
      return opts.outcome === 'sandboxed' ? { kind: 'sandboxed' as const, reason: 'no workspace' } : { kind: 'joined' as const, join };
    }),
    leave: vi.fn(async() => ({ action: 'keep', reports: [], summary: 'kept', workspaceGitState: undefined } as any)),
  };
  return { port, join, layout, session, worktree };
}

function run(extra: object = {}) {
  return { kind: 'delegated' as const, jobId: 'job1', taskIndex: 0, state, provider: 'codex', persistenceKey: 'delegated:job1:0', ...extra } as any;
}

function deps(extra: object = {}) {
  const prep = preparation();
  const events = { subscribe: vi.fn(() => () => {}) };
  return { prep, events, dependencies: { startAdmission: admission, preparation: prep, containerEvents: events, ...extra } as any };
}

async function withHost<T>(fn: () => Promise<T>): Promise<T> {
  const host = getMCPServerHost();
  const port = host['port']; host['port'] = 1;
  try { return await fn() } finally { host['port'] = port; vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetAgentContainerImageResolution() }
}

describe('sandboxed launches are unchanged by shared workspaces', () => {
  // Story: Agents that don't share a repo workspace keep running in their own sulla-agent container exactly as before
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (W8 coexistence)
  // Catches: a launch with no decision / mode none / sandboxed / pinned sandboxed loading the workspace services or changing container naming, labels, secret mount, exec target or close
  it.each([
    ['no workspace decision', {}],
    ['mode none', { workspace: { mode: 'none', rule: 'chat', reason: 'r' } }],
    ['mode sandboxed', { workspace: { mode: 'sandboxed', rule: 'sandboxed', reason: 'r' } }],
    ['pinned sandboxed with a shared decision', { workspace: sharedDecision, pinnedWorkspaceMode: 'sandboxed' }],
  ])('%s: own container, agent labels, secret bind, plain docker exec, before-stop hook on close', async(_name, extra) => {
    const guest = fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    const hook = vi.fn(async() => undefined);
    agentContainerWakeBindings.useBeforeStopHook({ beforeStop: hook });
    await withHost(async() => {
      let lifecycle: AgentContainerLifecycle | undefined;
      try {
        lifecycle = await createAgentContainerLifecycle(run(extra), dependencies);
        const create = guest.created()!;
        expect(nameOf(create)).toMatch(/^sulla-agent-/);
        expect(lifecycle.containerName).toBe(nameOf(create));
        expect(labelsOf(create)).toContain('com.sulla.workload=agent');
        expect(volumesOf(create).some(v => v.endsWith(':/run/secrets/sulla-agent:ro'))).toBe(true);
        expect(create.some(a => a.startsWith('SULLA_AGENT_SESSION_DIR='))).toBe(false);
        expect(lifecycle.workspaceMode).toBe('sandboxed');
        expect(lifecycle.sharedWorkspace).toBeUndefined();
        expect(shared.port.join).not.toHaveBeenCalled();

        // The agent's shell command goes `docker exec -i <container>` with no workdir/env flags.
        await lifecycle.execute(() => runCommand('echo', ['hi']));
        const exec = guest.guestArgs().find(a => a[0] === 'docker' && a[1] === 'exec' && a.includes('/bin/bash'))!;
        expect(exec.slice(0, 4)).toEqual(['docker', 'exec', '-i', lifecycle.containerName]);
        expect(exec[4]).toBe('/bin/bash');

        const receipt = await lifecycle.close('delegated-job-finished');
        expect(receipt).toBeDefined();
        expect(hook).toHaveBeenCalledWith(expect.objectContaining({ containerName: lifecycle.containerName, reason: 'close' }));
        expect(guest.guestArgs().some(a => a[0] === 'docker' && a[1] === 'stop')).toBe(true);
      } finally {
        agentContainerWakeBindings.useBeforeStopHook(undefined);
        await lifecycle?.close().catch(() => undefined);
      }
    });
  });
});

describe('shared workspace join', () => {
  // Story: one agent can never use another agent's identity: everything a shared session runs or owns is its own kernel user
  // Asked: 2026-12-30 · Source: Jonathon, agent-container CLI fix brief (PR #4922)
  // Catches: an exec, probe, lease file or provider-file dir left on the shared workspace user
  // Story: Agents that share a repo run inside the repo's one workspace container, each in its own worktree, and closing never stops that container
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: wrong container/pod id, exec missing --workdir/--env, a per-agent container created beside the workspace, close stopping the shared container
  it('joins sulla-ws-<owner>--<repo> with a virtual pod id, execs in the worktree, and leaves without stopping the container', async() => {
    const guest = fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies, prep } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const lifecycle = await createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies);
      try {
        expect(lifecycle.workspaceMode).toBe('shared');
        expect(lifecycle.containerName).toBe('sulla-ws-acme--widgets');
        expect(lifecycle.sharedWorkspace).toEqual({ repo: 'acme/widgets', branch: 'sulla/job1-t0', worktreePath: shared.worktree.path });
        expect(lifecycle.workspacePath).toBe(shared.worktree.path);
        expect(guest.created()).toBeUndefined();
        expect(shared.port.join).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'job1', taskIndex: 0, decision: sharedDecision }));
        // The first exec of the session is the MCP probe, in its worktree.
        expect(prep.probes.some(a => a.join(' ').startsWith(`docker exec --user 10001:1000 --workdir ${ shared.worktree.path } sulla-ws-acme--widgets curl`))).toBe(true);

        // Agent commands target the physical container with the session's worktree and env.
        await lifecycle.execute(() => runCommand('pwd', []));
        const exec = guest.guestArgs().find(a => a[0] === 'docker' && a[1] === 'exec' && a.includes('/bin/bash'))!;
        expect(exec.slice(0, 7)).toEqual(['docker', 'exec', '-i', '--user', '10001:1000', '--workdir', shared.worktree.path]);
        const secrets = guest.guestArgs().find(a => a.includes('sulla-container-secrets'))!;
        expect(secrets.slice(-2)).toEqual(['10001', '1000']);
        expect(edges.createProviderFiles).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ owner: { uid: 10_001, gid: 1000 } }));
        expect(exec).toContain('--env');
        expect(exec.some(a => a.startsWith('HOME='))).toBe(true);
        expect(exec.some(a => a.startsWith('SULLA_AGENT_SESSION_DIR=/run/secrets/sulla-ws/sulla-wss-job1-0.'))).toBe(true);
        expect(exec[exec.indexOf('/bin/bash') - 1]).toBe('sulla-ws-acme--widgets');
      } finally {
        await lifecycle.close('delegated-job-finished');
      }
      expect(shared.port.leave).toHaveBeenCalledTimes(1);
      expect(edges.providerFilesDispose).toHaveBeenCalled();
      expect(guest.guestArgs().some(a => a[0] === 'docker' && (a[1] === 'stop' || a[1] === 'rm'))).toBe(false);
    });
  });

  // Story: A launch that fails after joining a shared workspace gives its session back so the retry can start
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: a startup failure leaving the session joined (retry then refused as busy)
  it('releases the session when startup fails after the join', async() => {
    fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    edges.createProviderFiles.mockRejectedValueOnce(new Error('provider files unavailable'));
    await withHost(async() => {
      await expect(createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies)).rejects.toThrow();
      expect(shared.port.leave).toHaveBeenCalledTimes(1);
      expect(shared.port.leave).toHaveBeenCalledWith(shared.join, 'lifecycle-startup-failed', expect.anything());
    });
  });

  // Story: A task already live in a workspace is told to retry later, not duplicated
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: SharedWorkspaceSessionBusyError surfacing as a terminal failure
  it('maps a duplicate live session to a retryable launch error', async() => {
    fakeGuest();
    const shared = fakeSharedPort({ outcome: 'throw', error: new SharedWorkspaceSessionBusyError('job1#0', 'sulla-ws-acme--widgets') });
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      await expect(createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies)).rejects.toMatchObject({ name: 'AgentLaunchError', retryable: true });
    });
  });
});

describe('resume rules', () => {
  // Story: A task that ran in a shared worktree is never silently moved into a private container on wake
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (pinned shared resume)
  // Catches: a pinned-shared resume falling back to sandboxed (abandoning its worktree) instead of re-parking to retry
  it.each([
    ['fallback', { outcome: 'sandboxed' as const }],
    ['join error', { outcome: 'throw' as const, error: new Error('guest down') }],
  ])('pinned shared + %s throws a retryable AgentLaunchError and creates no container', async(_name, portOpts) => {
    const guest = fakeGuest();
    const shared = fakeSharedPort(portOpts);
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const error = await createAgentContainerLifecycle(run({ workspace: sharedDecision, pinnedWorkspaceMode: 'shared', recoverExistingWorkspace: true }), dependencies).catch(e => e);
      expect(error).toBeInstanceOf(AgentLaunchError);
      expect(error.retryable).toBe(true);
      expect(guest.created()).toBeUndefined();
      expect(shared.port.join).toHaveBeenCalledWith(expect.objectContaining({ recoverExistingWorkspace: true }));
    });
  });

  // Story: A pinned-shared task whose decision later changed still goes back to retry, not to a private container
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c
  // Catches: an edited agent definition moving a running shared task out of its worktree
  it('pinned shared with a decision that is no longer shared is a retryable error', async() => {
    const guest = fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const error = await createAgentContainerLifecycle(run({ workspace: { mode: 'sandboxed', rule: 'sandboxed', reason: 'r' }, pinnedWorkspaceMode: 'shared' }), dependencies).catch(e => e);
      expect(error).toMatchObject({ name: 'AgentLaunchError', retryable: true });
      expect(guest.created()).toBeUndefined();
    });
  });

  // Story: A task that ran before shared workspaces shipped keeps its own container on wake (its unpushed work lives there)
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (upgrade rule)
  // Catches: an unpinned recover with a shared decision joining a fresh shared worktree, or throwing
  it('unpinned + recoverExistingWorkspace + shared decision runs sandboxed without joining or throwing', async() => {
    const guest = fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const lifecycle = await createAgentContainerLifecycle(run({ workspace: sharedDecision, recoverExistingWorkspace: true }), dependencies);
      try {
        expect(lifecycle.workspaceMode).toBe('sandboxed');
        expect(shared.port.join).not.toHaveBeenCalled();
        expect(nameOf(guest.created()!)).toMatch(/^sulla-agent-/);
      } finally { await lifecycle.close() }
    });
  });

  // Story: A brand-new task whose shared workspace is unavailable still runs, in its own container
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-c (first launch fallback)
  // Catches: a fresh launch failing instead of falling back
  it('fresh first launch whose join falls back runs sandboxed without throwing', async() => {
    const guest = fakeGuest();
    const shared = fakeSharedPort({ outcome: 'sandboxed' });
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const lifecycle = await createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies);
      try {
        expect(lifecycle.workspaceMode).toBe('sandboxed');
        expect(shared.port.join).toHaveBeenCalledTimes(1);
        expect(nameOf(guest.created()!)).toMatch(/^sulla-agent-/);
      } finally { await lifecycle.close() }
    });
  });
});

describe('resuming a single-agent container created before the session folder fix', () => {
  // Story: an older container's sulla calls work again after an update, without losing its workspace
  // Asked: 2026-12-30 · Source: Jonathon ("add fix for single agent containers")
  // Catches: the saved folder setting reaching the old CLI through a tool command or the provider process; newer containers being changed
  it.each([
    ['with the old saved setting: drops it', ['SULLA_AGENT_SESSION_DIR=/run/secrets/sulla-agent'], ['env', '-u', 'SULLA_AGENT_SESSION_DIR']],
    ['without it: runs exactly as before', [], []],
    ['with another saved value: left alone, so the CLI still refuses it', ['SULLA_AGENT_SESSION_DIR=/run/secrets/other'], []],
  ])('%s', async(_name, env, prefix) => {
    const guest = fakeGuest();
    await withHost(async() => {
      const first = await createAgentContainerLifecycle(run(), deps().dependencies);
      await first.close('delegated-task-parked');
      guest.retain(env);
      const lifecycle = await createAgentContainerLifecycle(run({ recoverExistingWorkspace: true }), deps().dependencies);
      try {
        expect(guest.created()).toBeUndefined();
        expect(lifecycle.containerName).toBe(first.containerName);
        await lifecycle.execute(() => runCommand('echo', ['hi']));
        const tool = guest.guestArgs().find(a => a[1] === 'exec' && a.includes('/bin/bash'))!;
        expect(tool.slice(0, tool.indexOf('/bin/bash'))).toEqual(['docker', 'exec', '-i', lifecycle.containerName, ...prefix]);

        lifecycle.execute(() => {
          const transport = getProviderExecutionTransport() as any;
          transport.options.ownsBridge = () => true;
          transport.spawn({
            providerCommand: { executable: 'codex', args: [] },
            context: { runtime: 'container', provider: 'claude-code', workspaceRoot: transport.options.workspacePath, auth: { kind: 'broker', opaqueConfigRef: 'r' } },
          });
        });
        const provider = guest.guestArgs().find(a => a.includes('sulla-provider'))!;
        expect(provider.slice(provider.indexOf(lifecycle.containerName) + 1, provider.indexOf('/bin/sh'))).toEqual(prefix);
      } finally { await lifecycle.close() }
    });
  });
});

describe('startup orphan secret sweep', () => {
  // Story: Restarting Sulla clears leftover per-agent secrets but never the secret dirs of a running shared workspace
  // Asked: 2026-12-24 · Source: Coding Manager brief, shared-workspaces S2-b/S2-c (sweep excludes ws-* dirs)
  // Catches: the sweep deleting a workspace's session secret files/parent (its running container's bind would point at a dead inode)
  it('deletes per-agent secret files and empty dirs, keeps everything under ws-*', async() => {
    const guest = fakeGuest();
    await reapOrphanAgentContainers();
    const sweep = guest.guestArgs().find(a => a[0] === 'sh' && a[1] === '-c' && a[2].includes('sulla-agent-secrets'));
    expect(sweep).toBeDefined();

    const root = mkdtempSync(path.join(tmpdir(), 'secrets-'));
    try {
      const touch = (rel: string) => { mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); writeFileSync(path.join(root, rel), 'x') };
      touch('ws-acme--widgets/sulla-wss-job1-0.jti1/SULLA_API_TOKEN');
      touch('ws-acme--widgets/leftover');
      mkdirSync(path.join(root, 'ws-empty'));
      touch('sulla-agent-a-0-gen-jti2/SULLA_API_TOKEN');
      mkdirSync(path.join(root, 'empty-agent-dir'));
      // The real sweep command, run against a scratch dir instead of the guest's /dev/shm (no sudo here).
      const script = sweep![2].replaceAll('sudo ', '').replaceAll('/dev/shm/sulla-agent-secrets', root);
      execFileSync('sh', ['-c', script]);
      expect(existsSync(path.join(root, 'ws-acme--widgets/sulla-wss-job1-0.jti1/SULLA_API_TOKEN'))).toBe(true);
      expect(existsSync(path.join(root, 'ws-acme--widgets/leftover'))).toBe(true);
      expect(existsSync(path.join(root, 'ws-empty'))).toBe(true);
      expect(existsSync(path.join(root, 'sulla-agent-a-0-gen-jti2/SULLA_API_TOKEN'))).toBe(false);
      expect(existsSync(path.join(root, 'empty-agent-dir'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }) }
  });
});

/** A launch port that behaves like the real one about claims: one live session per job#task until it leaves. */
function claimingPort() {
  const base = fakeSharedPort();
  const live = new Set<string>();
  const port = {
    join: vi.fn(async(req: { jobId: string; taskIndex: number }) => {
      const key = `${ req.jobId }#${ req.taskIndex }`;
      if (live.has(key)) throw new SharedWorkspaceSessionBusyError(key, 'sulla-ws-acme--widgets');
      live.add(key);
      return { kind: 'joined' as const, join: base.join };
    }),
    leave: vi.fn(async(join: { session: { sessionId: string } }) => { live.clear(); return { action: 'keep', reports: [], summary: 'kept', workspaceGitState: undefined } as any }),
  };
  return { port, live, base };
}

describe('a failed shared launch never strands its claim', () => {
  // Story: A shared-workspace task that fails while starting can be retried straight away (no "already has a live session" until Sulla restarts)
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648 (join is the last step before the lifecycle try)
  // Catches: a throw after the join but outside the lifecycle catch leaving the live claim, so every retry is refused as busy
  it('releases the claim when startup fails after the join, and the same task joins again', async() => {
    fakeGuest();
    const { port, live } = claimingPort();
    const { dependencies } = deps({ sharedWorkspaces: port });
    edges.createProviderFiles.mockRejectedValueOnce(new Error('provider files unavailable'));
    await withHost(async() => {
      await expect(createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies)).rejects.toThrow();
      expect(port.leave).toHaveBeenCalledWith(expect.anything(), 'lifecycle-startup-failed', expect.anything());
      expect(live.size).toBe(0);
      const again = await createAgentContainerLifecycle(run({ workspace: sharedDecision }), dependencies);
      try { expect(again.workspaceMode).toBe('shared') } finally { await again.close('delegated-job-finished') }
    });
  });

  // Story: same as above
  // Catches: setup that runs before the join (CLI snapshot hold) throwing after a claim was already taken
  it('takes no claim when setup before the join throws', async() => {
    fakeGuest();
    const { port, live } = claimingPort();
    const { dependencies } = deps({ sharedWorkspaces: port });
    edges.cliHold.mockImplementationOnce(() => { throw new Error('inventory offline') });
    await withHost(async() => {
      await expect(createAgentContainerLifecycle(run({ workspace: sharedDecision, providerCliSnapshot: providerCliSnapshotForSelection({ codex: '0.163.0' }) }), dependencies)).rejects.toThrow('inventory offline');
      expect(port.join).not.toHaveBeenCalled();
      expect(live.size).toBe(0);
    });
  });

  // Story: Pinned provider CLI versions are released when a launch is refused at the join, so retention can prune them later
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648 (cliSnapshotHold release on join failure)
  // Catches: a refused join (task already live) leaving the CLI snapshot hold in the live inventory forever, and the refusal being turned into a different error or a container cleanup
  it('releases the CLI snapshot hold and rethrows the retryable refusal when the join is busy', async() => {
    const guest = fakeGuest();
    const release = vi.fn();
    edges.cliHold.mockReturnValue({ release });
    const shared = fakeSharedPort({ outcome: 'throw', error: new SharedWorkspaceSessionBusyError('job1#0', 'sulla-ws-acme--widgets') });
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    await withHost(async() => {
      const error = await createAgentContainerLifecycle(run({ workspace: sharedDecision, providerCliSnapshot: providerCliSnapshotForSelection({ codex: '0.163.0' }) }), dependencies).catch(e => e);
      expect(error).toBeInstanceOf(AgentLaunchError);
      expect(error.retryable).toBe(true);
      expect(release).toHaveBeenCalledTimes(1);
      expect(shared.port.leave).not.toHaveBeenCalled();
      expect(guest.created()).toBeUndefined();
      expect(guest.guestArgs().some(a => a[0] === 'docker' && (a[1] === 'stop' || a[1] === 'rm'))).toBe(false);
    });
  });

  // Story: Agents that don't share a repo workspace keep running in their own sulla-agent container exactly as before, including cleanup when startup fails
  // Asked: 2026-12-24 · Source: Coding Manager brief, #4648 (sandboxed paths unchanged)
  // Catches: the reordering sending a sandboxed startup failure through the shared join/leave or touching a shared-workspace container
  it.each([
    ['no workspace decision', {}],
    ['mode none', { workspace: { mode: 'none', rule: 'chat', reason: 'r' } }],
  ])('%s: a startup failure never touches the shared workspace, and never creates or removes a sulla-ws container', async(_name, extra) => {
    const guest = fakeGuest();
    const shared = fakeSharedPort();
    const { dependencies } = deps({ sharedWorkspaces: shared.port });
    edges.createProviderFiles.mockRejectedValueOnce(new Error('provider files unavailable'));
    await withHost(async() => {
      await expect(createAgentContainerLifecycle(run(extra), dependencies)).rejects.toThrow();
      expect(shared.port.join).not.toHaveBeenCalled();
      expect(shared.port.leave).not.toHaveBeenCalled();
      expect(guest.guestArgs().some(a => a[0] === 'docker' && a.some(x => /^sulla-ws-/.test(x)))).toBe(false);
    });
  });
});

describe('startup CLI self-check wiring', () => {
  // Story: An agent starts working immediately; a slow or broken workspace tool check only adds a visible blocker
  // Asked: 2026-12-30 · Source: card 6d505b7b, PR #4910
  // Catches: the launcher awaiting the check, or a failed check aborting or closing the agent
  it('launches and runs commands while the check is still hanging, then only raises a blocker when it fails', async() => {
    const guest = fakeGuest();
    const { dependencies, prep } = deps({ sharedWorkspaces: fakeSharedPort().port });
    let fail!: (error: Error) => void;
    let pending = false;
    const passthrough = prep.guestExec;
    prep.guestExec = (args: string[]) => {
      if (!args.includes('files/collections')) return passthrough(args);
      pending = true;
      return new Promise((_resolve, reject) => { fail = error => { pending = false; reject(error) } });
    };
    const raise = vi.spyOn(StalledWorkBlockerReporter.prototype, 'raise').mockResolvedValue(true);
    await withHost(async() => {
      const lifecycle = await createAgentContainerLifecycle(run(), dependencies);
      try {
        await vi.waitFor(() => expect(pending).toBe(true));
        await lifecycle.execute(() => runCommand('echo', ['first turn']));
        expect(pending).toBe(true);
        expect(raise).not.toHaveBeenCalled();

        fail(Object.assign(new Error('refused'), { exitCode: 77, stderr: 'no lease' }));
        await vi.waitFor(() => expect(raise).toHaveBeenCalled());
        expect(raise).toHaveBeenCalledExactlyOnceWith('thread', 'Workspace tools are broken: container CLI self-check failed', 'no lease');

        await lifecycle.execute(() => runCommand('echo', ['still alive']));
        expect(guest.guestArgs().some(a => a[0] === 'docker' && (a[1] === 'stop' || a[1] === 'rm'))).toBe(false);
      } finally {
        await lifecycle.close('delegated-job-finished');
        raise.mockRestore();
      }
    });
  });
});
