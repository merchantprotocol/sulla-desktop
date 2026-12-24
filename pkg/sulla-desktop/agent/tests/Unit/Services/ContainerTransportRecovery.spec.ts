// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentAwarenessPolicy } from '../../../services/AgentAwarenessPolicy';
import { createAgentContainerLifecycle, resetAgentContainerImageResolution, GuestAgentContainerRuntimeSupervisor } from '../../../services/AgentContainerLauncher';
import { agentContainerRuntimeRegistry, AgentContainerRuntimeRegistry, ContainerExecutionContextFactory } from '../../../services/AgentContainerRuntimeRegistry';
import { ContainerSessionLeases } from '../../../services/ContainerSessionLeases';
import { toolSessionOrigin } from '../../../services/ToolSessionOrigin';
import { BaseTool } from '../../../tools/base';
import { ClerkWorker } from '../../../tools/clerk/ClerkWorker';
import { toolRegistry } from '../../../tools/registry';
import { toolDecisionPort } from '../../../tools/toolDecisionPort';
import { GUEST_AGENT_WORKSPACES_ROOT } from '../../../services/GuestRuntimeTransport';
import * as runner from '../../../tools/util/CommandRunner';

import { ClerkToolSessionResolver } from '@pkg/main/ClerkToolSessionResolver';
import { getMCPServerHost } from '@pkg/main/MCPServerHost';
import { deriveCapabilitySigningKey, verifyCapabilityToken, issueCapabilityToken } from '@pkg/runtime/capabilityToken';
import Logging from '@pkg/utils/logging';
import { configuredVaultBrokerProvider } from '@pkg/vault-broker';

import type { BaseThreadState } from '../../../nodes/Graph';

const edges = vi.hoisted(() => ({
  spawn: vi.fn(),
  getApiToken: vi.fn(() => 'fixture-desktop'),
  getGuestRuntimeIdentity: vi.fn(async() => ({ uid: 1000, gid: 1000 })),
  createGuestRuntimeDirectory: vi.fn(async() => '/fixture/work'),
  seedContentAddressedDirectoryIntoGuest: vi.fn(async() => `/mnt/data/sulla/runtime/memory-seed/memory-seed-${ 'a'.repeat(64) }`),
  seedDirectoryIntoGuest: vi.fn(async() => '/fixture/memory'),
  chownGuestPaths: vi.fn(async() => {}),
  createProviderFiles: vi.fn(async() => ({ bindMount: '/mnt/data/sulla/runtime/provider-transport/container-abcdef12:/run/sulla-provider-files:ro', dispose: async() => {} })),
}));
beforeEach(() => {
  edges.createGuestRuntimeDirectory.mockImplementation(async() => fixtureWorkspace());
});
vi.mock('node:child_process', async original => ({ ...await original<typeof import('node:child_process')>(), spawn: edges.spawn }));
vi.mock('electron', () => ({ default: { app: { getVersion: () => 'test', getPath: () => '/tmp' } } }));
vi.mock('@pkg/main/chatCompletionsServer', () => ({ getChatCompletionsServer: () => ({ getApiToken: edges.getApiToken }) }));
// Admission itself is covered by WakeAdmission specs; these launches run on an awake host.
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
  chownGuestPaths: edges.chownGuestPaths, removeGuestPathAtomic: async() => {}, inspectGuestWorkspaceForCleanup: async() => ({ remove: true }),
}));
vi.mock('../../../services/GuestWorkspaceClaim', () => ({ claimGuestWorkspace: async() => ({ release: async() => {} }) }));
vi.mock('../../../services/ContainerProviderFileTransport', async original => ({ ...await original<object>(),
  ContainerProviderFileTransport: { create: edges.createProviderFiles },
}));
vi.mock('@pkg/vault-broker', async original => ({ ...await original<object>(), usesContainerVaultAuthority: () => false }));
vi.mock('../../../database/models/WorkFileClaimModel', () => ({ WorkFileClaimModel: { listActive: async() => [] } }));
vi.mock('../../../database/RedisClient', () => ({ redisClient: { set: async() => {} } }));

function fixtureWorkspace(): string { return `${ GUEST_AGENT_WORKSPACES_ROOT }/fixture`; }

const binding = { podId: 'sulla-agent-clock-0', subject: 'owner', agentId: 'agent', threadId: 'thread', jobId: 'clock',
  taskIndex: 0, deviceId: 'device', workspacePath: fixtureWorkspace() };
type ContainerTransportThreadState = BaseThreadState & {
  metadata: BaseThreadState['metadata'] & { deviceId: string; userId: string };
};
const state: ContainerTransportThreadState = {
  messages: [],
  metadata: {
    action: 'use_tools', threadId: 'thread', wsChannel: 'sulla-desktop', agentId: 'agent', deviceId: 'device', userId: 'owner',
    llmModel: '', llmLocal: false, cycleComplete: false, waitingForUser: false, isSubAgent: false, subAgentDepth: 0,
    options: {}, currentNodeId: '', consecutiveSameNode: 0, iterations: 0, revisionCount: 0, maxIterationsReached: false,
    memory: { knowledgeBaseContext: '', chatSummariesContext: '' },
    subGraph: { state: 'completed', name: 'hierarchical', prompt: '', response: '' },
    finalSummary: '', finalState: 'running', returnTo: null,
    allowedToolNames: ['meta/ping', 'clerk_get_user'],
  },
};
const key = deriveCapabilitySigningKey('fixture-desktop');
const host = getMCPServerHost();
const worker = () => { const w = new ClerkWorker(); w.name = 'clerk_get_user'; return w; };
const localBrokerContext = vi.fn(async(input: { agentId: string; podId: string; jobId?: string; orgId?: string; threadId: string }) => {
  const iat = Math.floor(Date.now() / 1_000);
  return {
    v: 1 as const, iss: 'sulla-desktop', aud: 'sulla-tools' as const, sub: binding.subject,
    agent_id: input.agentId, pod_id: input.podId, job_id: input.jobId, org_id: input.orgId, thread_id: input.threadId,
    exp: iat + 300, iat, scopes: ['clerk/*'], request_id: 'fixture-request', jti: 'fixture-broker-context',
  };
});
const resolver = new ClerkToolSessionResolver(host, { issueLocalBrokerContext: localBrokerContext },
  () => null, new AgentAwarenessPolicy());

function liveLauncher() {
  const issuer = new ContainerSessionLeases(binding, host, ['clerk_get_user'], 'fixture', key, 60_000,
    { replace: () => Promise.resolve(), remove: () => Promise.resolve() });
  const unregister = agentContainerRuntimeRegistry.register(binding, issuer);
  const launcher = host.registerSession(state, 60_000, binding);
  return { issuer, unregister, launcher };
}

// Check authorization decisions only; these fixtures never dispatch a Clerk request.
const clerkAllowed = (id: string) => resolver.resolveSession(id, 'clerk_get_user', new AbortController().signal, state)
  .then(() => true, error => { if (error.status !== 403) throw error; return false; });

describe('session registration authority', () => {
  it.each(['projected', 'direct', 'nested direct', 'missing lease', 'invalid signature', 'wrong generation', 'signed forwarded'] as const)(
    'checks %s on a registered live v2 session', async route => {
      const port = host['port']; host['port'] = 1;
      const name = 'clerk_get_user';
      const { issuer, unregister, launcher } = liveLauncher();
      const session = host.peekToolSession(launcher.id)!;
      const broker = vi.spyOn(configuredVaultBrokerProvider, 'issueLocalBrokerContext').mockResolvedValue(session.executionContext!);
      const policy = new ClerkToolSessionResolver(host, configuredVaultBrokerProvider, () => null, new AgentAwarenessPolicy());
      const signal = new AbortController().signal;
      try {
        expect(session.transportVersion).toBe('2');
        expect(session.clerk).toBe('ordinary');
        const signed = issuer.issue(launcher.id);
        const verify = (token: string) => verifyCapabilityToken(token, key, { category: 'clerk', tool: name });
        const claims = await verify(signed);
        expect(claims.tool_session_generation).toBe(session.executionContext!.jti);
        const forwarded = async(token: string) => policy.bindForwarded(worker(), name, launcher.id,
          { ...await verify(token), request_id: 'fixture' }, signal);

        if (route === 'projected') {
          const caller = await policy.resolveSession(launcher.id, name, signal, session.state);
          expect(caller.execution).toMatchObject({ agent_id: binding.agentId, pod_id: binding.podId, job_id: binding.jobId });
        } else if (route === 'signed forwarded') {
          await forwarded(signed);
        } else if (route === 'missing lease') {
          await expect(policy.bindForwarded(worker(), name, launcher.id, undefined, signal)).rejects.toMatchObject({ status: 403 });
        } else if (route === 'invalid signature') {
          const otherKey = deriveCapabilitySigningKey('fixture-other-install');
          const token = issueCapabilityToken({ ...claims, expiresInSeconds: 60 }, otherKey);
          await expect(forwarded(token)).rejects.toMatchObject({ code: 'invalid', message: 'Invalid capability signature' });
        } else if (route === 'wrong generation') {
          host.rebindSession(launcher.id, state, 60_000, binding);
          await expect(forwarded(signed)).rejects.toMatchObject({ status: 403 });
        } else {
          const direct = () => policy.resolve({ headers: { authorization: launcher.header } }, name, signal);
          const caller = await (route === 'nested direct' ? toolSessionOrigin.withinTool(direct) : direct());
          expect(caller.execution).toMatchObject({ agent_id: binding.agentId, pod_id: binding.podId, job_id: binding.jobId });
        }
        expect(broker).toHaveBeenCalledTimes(['projected', 'direct', 'nested direct', 'signed forwarded'].includes(route) ? 1 : 0);
      } finally { broker.mockRestore(); launcher.revoke(); unregister(); await issuer.close(); host['port'] = port }
    });

  it('keeps a valid live container lease eligible regardless of retired Clerk markers', async() => {
    const port = host['port']; host['port'] = 1;
    const { issuer, unregister, launcher } = liveLauncher();
    localBrokerContext.mockClear();
    try {
      const record = host.peekToolSession(launcher.id)!;
      expect(record.transportVersion).toBe('2');
      const pair = { generation: record.executionContext!.jti, expiresAt: record.expiresAt };
      for (const marker of [pair, 'local']) {
        Object.assign(record, { clerk: marker }); // The live lease, not this marker, owns Clerk authorization.
        const caller = await resolver.resolveSession(launcher.id, 'clerk_get_user', new AbortController().signal);
        expect(caller.execution).toMatchObject({ agent_id: binding.agentId, pod_id: binding.podId });
      }
      expect(localBrokerContext).toHaveBeenCalledTimes(2);
    } finally { launcher.revoke(); unregister(); await issuer.close(); host['port'] = port }
  });

  it('does not project graph-only restrictions onto an unrestricted container session', async() => {
    // risk: permissions — a graph-authored tool subset must not become the container's CLI capability limit.
    const port = host['port']; host['port'] = 1;
    const registered = host.registerSession(state, 60_000, binding);
    const session = host.peekToolSession(registered.id)!;
    const server = host['buildMcpServer'](session);
    const client = new Client({ name: 'fixture', version: '1' });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(peer);
      await client.connect(local);
      const result = await client.listTools();
      expect(session.executionContext?.scopes).toEqual(['*']);
      expect(result.tools.map(tool => tool.name)).not.toContain('sulla_tool');
    } finally { registered.revoke(); await client.close(); await server.close(); host['port'] = port }
  });

  it('projects only an explicit custom-definition tool limit for a container', async() => {
    // risk: permissions — a definition allowlist must not be widened by graph policy metadata.
    const definitionState = {
      ...state,
      metadata: { ...state.metadata, agent: { tools: ['files/search'] } },
    } as ContainerTransportThreadState;
    const port = host['port']; host['port'] = 1;
    const registered = host.registerSession(definitionState, 60_000, binding);
    const session = host.peekToolSession(registered.id)!;
    const server = host['buildMcpServer'](session);
    const client = new Client({ name: 'fixture', version: '1' });
    const [local, peer] = InMemoryTransport.createLinkedPair();
    const createWorker = vi.spyOn(toolRegistry, 'createTool');
    try {
      await server.connect(peer);
      await client.connect(local);
      expect(session.executionContext?.scopes).toEqual(['files/search']);
      const result = await client.callTool({ name: 'sulla_tool', arguments: { tool: 'meta/ping', args: {} } });
      expect(result.isError).toBe(true);
      expect(result.content).toEqual([{
        type: 'text', text: 'sulla_tool: "meta/ping" is not in this agent\'s configured tool surface. Allowed: files/search',
      }]);
      expect(createWorker).not.toHaveBeenCalled();
    } finally { createWorker.mockRestore(); registered.revoke(); await client.close(); await server.close(); host['port'] = port }
  });

  it('allows a host-local root and a live registered container rebind', async() => {
    const port = host['port']; host['port'] = 1;
    const root = host.registerSession(state, 60_000);
    const proof = new ContainerExecutionContextFactory().create(state, 60_000, { ...binding, podId: 'desktop-main' })!;
    const local = { issueLocalBrokerContext: vi.fn(async(input: { agentId: string; podId: string; jobId?: string; orgId?: string; threadId: string }) => ({
      ...proof, agent_id: input.agentId, pod_id: input.podId, job_id: input.jobId, org_id: input.orgId, thread_id: input.threadId,
      scopes: ['clerk/*'],
    })) };
    const policy = new ClerkToolSessionResolver(host, local, () => null, new AgentAwarenessPolicy());
    const resolve = () => policy.resolveSession(root.id, 'clerk_get_user', new AbortController().signal);
    const issuer = new ContainerSessionLeases(binding, host, ['clerk_get_user'], 'fixture', key, 60_000,
      { replace: () => Promise.resolve(), remove: () => Promise.resolve() });
    const unregister = agentContainerRuntimeRegistry.register(binding, issuer);
    try {
      const caller = await resolve();
      expect(caller.execution?.pod_id).toBe('desktop-main');
      host.rebindSession(root.id, state, 60_000, binding);
      expect(caller.signal?.aborted).toBe(true);
      await expect(caller.revalidate!()).rejects.toMatchObject({ status: 403, message: 'The Clerk session authorization expired.' });
      issuer.issue(root.id);
      const containerCaller = await resolve();
      expect(containerCaller.execution?.pod_id).toBe(binding.podId);
      unregister();
      await expect(resolve()).rejects.toThrow('clerk_container_isolation_unavailable');
      host.rebindSession(root.id, state, 60_000);
      expect((await resolve()).execution?.pod_id).toBe('desktop-main');
      expect(local.issueLocalBrokerContext).toHaveBeenCalledTimes(3);
    } finally { unregister(); root.revoke(); await issuer.close(); host['port'] = port; }
  });

  it('allows tool-created MCP sessions and their descendants while the live issuer owns them', async() => {
    const port = host['port']; host['port'] = 1;
    const { issuer, unregister, launcher } = liveLauncher();
    localBrokerContext.mockClear();
    const created: ReturnType<typeof host.registerSession>[] = [];
    class RegisterChild extends BaseTool {
      name = 'fixture'; description = '';
      protected async _validatedCall() {
        const child = host.registerSession(state, 60_000, binding);
        created.push(child);
        await issuer.prepare(child.id);
        return { successBoolean: true, responseString: 'registered' };
      }
    }
    const decisions = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    try {
      const register = new RegisterChild();
      for (let depth = 0; depth < 2; depth++) {
        if (depth) register.executionContext = host.peekToolSession(created[0].id)!.executionContext;
        expect((await register.invoke({}, state)).success).toBe(true);
      }
      expect(created.map(child => host.peekToolSession(child.id)?.transportVersion)).toEqual(['2', '2']);
      expect(await Promise.all(created.map(child => clerkAllowed(child.id)))).toEqual([true, true]);
      const child = created[0];
      const signal = new AbortController().signal;
      const direct = await resolver.resolve({ headers: { authorization: child.header } }, 'clerk_get_user', signal);
      expect(direct.execution).toMatchObject({ agent_id: binding.agentId, pod_id: binding.podId, job_id: binding.jobId });
      const forwarded = { ...await verifyCapabilityToken(issuer.issue(child.id), key, { category: 'clerk', tool: 'clerk_get_user' }), request_id: 'fixture' };
      await expect(resolver.bindForwarded(worker(), 'clerk_get_user', child.id, forwarded, signal)).resolves.toBe(state);
      // Keep the authority tied to a live Desktop registration, even when graph labels still match.
      unregister();
      expect(await clerkAllowed(child.id)).toBe(false);
      await expect(resolver.bindForwarded(worker(), 'clerk_get_user', child.id, forwarded, signal)).rejects.toMatchObject({ status: 403 });
      // A host-side rebind cannot promote the child after its live container registration is gone.
      host.rebindSession(child.id, state, 60_000);
      expect(await clerkAllowed(child.id)).toBe(false);
      expect(localBrokerContext).toHaveBeenCalledTimes(4);
    } finally {
      unregister(); decisions.mockRestore(); created.forEach(child => child.revoke());
      launcher.revoke(); await issuer.close(); host['port'] = port;
    }
  });
});

// Only the guest subprocess/clock are simulated; the launcher, registry and lease issuer are real.
function guestLauncher(version: '1' | '2') {
  const files = new Map<string, string>();
  let created = false;
  let detach: (() => void) | undefined;
  let notifyAttached!: () => void;
  const attached = new Promise<void>(resolve => { notifyAttached = resolve });
  resetAgentContainerImageResolution();
  vi.stubEnv('SULLA_AGENT_IMAGE', 'fixture:v1');
  vi.stubGlobal('fetch', () => Promise.resolve(Response.json({})));
  edges.spawn.mockImplementation((_cmd, argv: string[]) => {
    const p = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    const args = argv.slice(2);
    if (args.includes('sulla-container-secrets')) {
      p.stdin.on('data', chunk => {
        for (const line of String(chunk).trimEnd().split('\n')) {
          const [name, value] = line.split('\t'); files.set(name, Buffer.from(value, 'base64').toString());
        }
      });
    }
    if (args[0] === 'python3' && args[3]?.endsWith('/SULLA_API_TOKEN')) {
      p.stdin.on('data', chunk => files.set('SULLA_API_TOKEN', String(chunk)));
    }
    if (args.includes('--attach')) {
      p.stdin.once('data', notifyAttached);
      detach = () => p.emit('close', 0);
      return p;
    }
    queueMicrotask(() => {
      if (args.slice(0, 3).join(' ') === 'docker image inspect' && args[3] === 'fixture:v1') {
        p.stdout.write(JSON.stringify([{ Id: 'sha256:' + '1'.repeat(64), Config: { Labels: { 'com.sulla.agent.transport-version': version } } }]));
      } else if (args[0] === 'docker' && args[1] === 'create') {
        created = args.includes('sha256:' + '1'.repeat(64)) || args.includes('fixture:v1');
        p.stdout.write('a'.repeat(64));
      } else if (version === '1' && args[2]?.includes('files-fuse/actors;')) {
        p.emit('close', 1); return;
      } else if (args[0] === 'docker' && args[1] === 'inspect') {
        p.stdout.write(JSON.stringify([{ State: { Running: true } }]));
      }
      p.emit('close', 0);
    });
    return p;
  });
  return { files, attached, detach: () => detach?.(), created: () => created };
}

// Liveness is one app-wide Docker events stream now; these specs are about transport and renewal, so it stays idle.
const idleContainerEvents = { subscribe: () => () => {} };

describe('launcher compatibility', () => {
  it('creates a persistent container on a v1-only image that can call Clerk', async() => {
    const { files, detach, created } = guestLauncher('1');
    const port = host['port']; host['port'] = 1;
    let lifecycle: Awaited<ReturnType<typeof createAgentContainerLifecycle>> | undefined;
    try {
      const run = { kind: 'chat' as const, jobId: 'clock', taskIndex: 0, state, provider: 'codex', instructions: 'fixture', prompt: 'fixture' };
      lifecycle = await createAgentContainerLifecycle(run, { containerEvents: idleContainerEvents });
      expect(created()).toBe(true);
      const proof = await verifyCapabilityToken(files.get('SULLA_API_TOKEN'), key, { category: 'meta', tool: 'ping' });
      expect(proof.tool_session_generation).toBeUndefined();
      const caller = worker();
      const bind = vi.spyOn(caller, 'bindClerkCaller');
      await expect(resolver.bindForwarded(caller, 'clerk_get_user', files.get('SULLA_TOOL_SESSION'),
        { ...proof, request_id: 'fixture' }, new AbortController().signal)).resolves.toBe(state);
      expect(bind).toHaveBeenCalledOnce();
    } finally {
      detach();
      try { await lifecycle?.close() } finally {
        host['port'] = port; vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetAgentContainerImageResolution();
      }
    }
  });
});

describe('launcher default transport ownership', () => {
  it('keeps the persistent verified v2 default at launch and on real timer renewal', async() => {
    const guest = guestLauncher('2');
    const port = host['port']; host['port'] = 1;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const run = { kind: 'chat' as const, jobId: 'clock', taskIndex: 0, state, provider: 'codex', instructions: 'fixture', prompt: 'fixture' };
    let lifecycle: Awaited<ReturnType<typeof createAgentContainerLifecycle>> | undefined;
    try {
      lifecycle = await createAgentContainerLifecycle(run, { containerEvents: idleContainerEvents });
      const id = guest.files.get('SULLA_TOOL_SESSION')!;
      const verified = () => verifyCapabilityToken(guest.files.get('SULLA_API_TOKEN'), key, { category: 'clerk', tool: 'clerk_get_user' });
      const first = await verified();
      expect(host.peekToolSession(id)?.transportVersion).toBe('2');
      expect(host.peekToolSession(id)?.executionContext?.jti).toBe(first.tool_session_generation);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      const fresh = await verified();
      expect(fresh.tool_session_generation).not.toBe(first.tool_session_generation);
      expect(host.peekToolSession(id)?.executionContext?.jti).toBe(fresh.tool_session_generation);
      expect(host.peekToolSession(id)?.transportVersion).toBe('2');

      // A different verified v2 issuer owns its own default, not this one.
      const original = agentContainerRuntimeRegistry.require({ ...fresh, request_id: 'fixture' });
      const other = { ...binding }; // Replacement at the same pod, including identical identity labels.
      const issuer = new ContainerSessionLeases(other, host, ['meta/ping'], 'other', key, 60_000,
        { replace: () => Promise.resolve(), remove: () => Promise.resolve() });
      const unregister = agentContainerRuntimeRegistry.register(other, issuer);
      const otherDefault = host.registerSession(state, 60_000, other);
      try {
        issuer.issue(otherDefault.id);
        host.rebindSession(id, state, 60_000, other);
        expect(host.peekToolSession(id)?.transportVersion).toBeUndefined();
        host.rebindSession(id, state, 60_000, original);
        expect(host.peekToolSession(id)?.transportVersion).toBeUndefined();
      } finally { otherDefault.revoke(); unregister(); await issuer.close() }
      // A copy of the labels does not own this session.
      host.rebindSession(id, state, 60_000, { ...binding });
      expect(host.peekToolSession(id)?.transportVersion).toBeUndefined();
    } finally {
      guest.detach();
      try { await lifecycle?.close() } finally {
        host['port'] = port; vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetAgentContainerImageResolution();
      }
    }
  });
});

describe('owned lease renewal', () => {
  it('recovers a swept lease after 16 minutes and authorizes only live renewed sessions', async() => {
    const clock = vi.spyOn(Date, 'now'); const start = Date.now();
    const port = host['port']; host['port'] = 1;
    const files = new Map<string, string>();
    const leases = new ContainerSessionLeases(binding, host, ['meta/ping', 'clerk_get_user'], 'fixture', key, 900_000,
      { replace: async(n, v) => { files.set(n, v); }, remove: async n => { files.delete(n); } });
    const unregister = agentContainerRuntimeRegistry.register(binding, leases);
    const a = host.registerSession(state, 900_000, binding);
    const b = host.registerSession(state, 900_000, binding);
    const renew = () => leases.renew(a.id, () => host.rebindSession(a.id, state, 900_000, binding));
    try {
      const proof = { ...await verifyCapabilityToken(leases.issue(a.id), key), request_id: 'held' };
      const heldWorker = worker();
      const bind = vi.spyOn(heldWorker, 'bindClerkCaller');
      await expect(resolver.bindForwarded(heldWorker, heldWorker.name, a.id, proof, new AbortController().signal)).resolves.toBe(state);
      const held = bind.mock.calls[0]?.[0];
      if (!held) throw new Error('The live lease did not bind its Clerk caller.');
      expect(await clerkAllowed(a.id)).toBe(true);
      await leases.prepare(b.id);
      expect(host.peekToolSession(b.id)?.clerk).toBe('ordinary');
      expect(await clerkAllowed(b.id)).toBe(true);
      b.revoke();
      clock.mockReturnValue(start + 960_000);
      expect(host.peekToolSession(a.id)).toBeNull(); // Sweep before timer callback.
      await renew();
      const fresh = await verifyCapabilityToken(files.get('SULLA_API_TOKEN'), key, { category: 'meta', tool: 'ping' });
      expect(fresh.tool_session_generation).toBe(host.peekToolSession(a.id)?.executionContext?.jti);
      expect(fresh.tool_session_generation).not.toBe(proof.tool_session_generation);
      expect(host.peekToolSession(b.id)).toBeNull();
      if (!held.revalidate) throw new Error('The Clerk caller did not retain lease revalidation.');
      await expect(held.revalidate()).rejects.toMatchObject({ status: 403 });
      expect(await clerkAllowed(a.id)).toBe(true);
      expect(await clerkAllowed(b.id)).toBe(false);
      a.revoke(); await expect(renew()).rejects.toThrow();
      expect(host.peekToolSession(a.id)).toBeNull();
      expect(await clerkAllowed(a.id)).toBe(false);
    } finally { a.revoke(); b.revoke(); unregister(); await leases.close(); clock.mockRestore(); host['port'] = port; }
  });
});

async function inventory(scoped: boolean) {
  const lifecycle = 'a6d55df4-acbf-412d-baea-b91ee1f24a2a';
  const directory = '/dev/shm/sulla-agent-secrets/' + binding.podId + '-' + lifecycle;
  const runtime = { list: async() => [{ ID: 'a'.repeat(64) }], inspect: async() => ({ Name: '/' + binding.podId,
    State: { Running: true }, Mounts: [
      { Type: 'bind', Destination: '/run/secrets/sulla-agent', Source: directory },
      { Type: 'bind', Destination: binding.workspacePath, Source: binding.workspacePath, RW: true },
    ],
    Config: { WorkingDir: binding.workspacePath, User: '1000:1000', Labels: {
      ...(scoped ? { 'com.sulla.capability-scopes': JSON.stringify(['meta/ping', 'clerk_get_user']) } : {}),
      'com.sulla.agent.transport-version': '2', 'com.sulla.workload': 'agent', 'com.sulla.capability-jti': lifecycle,
      'com.sulla.job-id': binding.jobId, 'com.sulla.task-index': '0', 'com.sulla.subject': binding.subject,
      'com.sulla.agent-id': binding.agentId, 'com.sulla.thread-id': binding.threadId, 'com.sulla.device-id': binding.deviceId,
    } } }) };
  const registry = new AgentContainerRuntimeRegistry(new GuestAgentContainerRuntimeSupervisor(runtime as never));
  const parent = { ...await verifyCapabilityToken(issueCapabilityToken({ sub: binding.subject, pod_id: binding.podId,
    agent_id: binding.agentId, job_id: binding.jobId, task_index: 0, thread_id: binding.threadId, device_id: binding.deviceId,
    jti: lifecycle, tool_session_generation: 'old', scopes: ['meta/ping', 'clerk_get_user'], expiresInSeconds: 120 }, key), key), request_id: 'fixture' };
  return { lifecycle, directory, registry, parent };
}

describe('cold container inventory', () => {
  // Restart ownership (#2944): a container that outlived its Desktop has no live MCP session,
  // provider bridge or renewal owner, so it must not run agent-local work anywhere, including the VM.
  it.each([false, true])('refuses agent-local dispatch for a recovered container (persisted scopes: %s)', async scoped => {
    const { registry, parent } = await inventory(scoped);
    await registry.rehydrate();
    const guest = vi.spyOn(runner, 'runCommand');
    try {
      const git = { ...parent, scopes: ['github/git_status'], credential_scope: { integration_id: 'github', account_id: 'fixture' } };
      for (const ctx of [parent, git]) {
        expect(() => registry.require(ctx)).toThrow(expect.objectContaining({ reason: 'container_owner_not_rehydrated' }));
        expect(() => registry.forExecution(ctx, 'agent-local')).toThrow(expect.objectContaining({ reason: 'container_owner_not_rehydrated' }));
        expect(() => registry.forForwardedExecution(ctx, 'agent-local')).toThrow(expect.objectContaining({ reason: 'container_owner_not_rehydrated' }));
      }
      expect(registry.probe(binding.jobId, binding.threadId, 'desktop')).toBe(false);
      expect(guest).not.toHaveBeenCalled();
    } finally { guest.mockRestore(); }
  });
});

// Story: The human sees no new error text when an agent's container dies or its capability can no longer be renewed.
// Asked: 2026-12-23 · Source: Remove-the-band-aids brief, B4 (Memory/sulla/remove-bandaids/BRIEF.md)
// Catches: the abort reasons changing, or a dead container / failed renewal no longer ending the agent's run
describe('launcher abort reasons', () => {
  async function launch() {
    const guest = guestLauncher('2');
    const port = host['port']; host['port'] = 1;
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const warn = vi.spyOn(Logging.background, 'warn').mockImplementation(() => {});
    const graphAbort = vi.fn();
    let onGone: ((detail: { source: string; missing: boolean }) => void) | undefined;
    const containerEvents = { subscribe: (_name: string, listener: typeof onGone) => { onGone = listener; return () => {} } };
    const run = { kind: 'chat' as const, jobId: 'clock', taskIndex: 0, state: { ...state, metadata: { ...state.metadata, options: { abort: { abort: graphAbort } } } },
      provider: 'codex', instructions: 'fixture', prompt: 'fixture' };
    const lifecycle = await createAgentContainerLifecycle(run, { containerEvents });
    const logged = () => warn.mock.calls.map(call => String(call[0])).join('\n');
    const cleanup = async() => {
      guest.detach();
      try { await lifecycle.close() } finally {
        warn.mockRestore(); host['port'] = port; vi.useRealTimers(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); resetAgentContainerImageResolution();
      }
    };
    return { guest, lifecycle, graphAbort, gone: (detail: { source: string; missing: boolean }) => onGone!(detail), logged, cleanup };
  }

  it('ends the run with "persistent runtime exited" when the container stops', async() => {
    const t = await launch();
    try {
      t.gone({ source: 'die', missing: false });
      expect(t.graphAbort).toHaveBeenCalledOnce();
      expect(t.logged()).toContain('failed: persistent runtime exited');
    } finally { await t.cleanup() }
  });

  it('ends the run with "persistent runtime disappeared" when the container is gone', async() => {
    const t = await launch();
    try {
      t.gone({ source: 'reconcile', missing: true });
      expect(t.graphAbort).toHaveBeenCalledOnce();
      expect(t.logged()).toContain('failed: persistent runtime disappeared');
    } finally { await t.cleanup() }
  });

  it('ends the run with "capability renewal failed" when the tool session is no longer live', async() => {
    const t = await launch();
    try {
      host.revokeSession(t.guest.files.get('SULLA_TOOL_SESSION')!);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(t.graphAbort).toHaveBeenCalledOnce();
      expect(t.logged()).toContain('failed: capability renewal failed');
    } finally { await t.cleanup() }
  });
});
