// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// The agent suite installs Electron without its binary; importing the real package throws.
vi.mock('electron', () => {
  const electron = { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {}, ipcRenderer: { on: vi.fn(), send: vi.fn(), invoke: vi.fn(), removeListener: vi.fn() }, ipcMain: { on: vi.fn(), handle: vi.fn() }, webContents: { getAllWebContents: () => [] }, BrowserWindow: { getAllWindows: () => [] } };
  return { ...electron, default: electron };
});

import { AgentContainerOwnershipError } from '../../../services/AgentContainerOwnership';
import {
  agentContainerRuntimeRegistry,
  type AgentContainerRuntimeBinding,
} from '../../../services/AgentContainerRuntimeRegistry';
import { ContainerSessionLeases } from '../../../services/ContainerSessionLeases';
import { AgentLifecycleLivenessVerifier } from '../../../services/AgentLifecycleLivenessVerifier';
import { LauncherCapabilityLiveSet } from '../../../services/LauncherCapabilityLiveSet';
import { ContainerLifecycleLostError } from '../../../languagemodels/cliFaultRecovery';
import { MCPServerHost } from '@pkg/main/MCPServerHost';
import { deriveCapabilitySigningKey, verifyCapabilityToken } from '@pkg/runtime/capabilityToken';

import type { BaseThreadState } from '../../../nodes/Graph';

const SECRET_ENV_HELPER = fileURLToPath(new URL('../../../../../../services/sulla-agent/secret-env.sh', import.meta.url));

vi.mock('../../../database/RedisClient', () => ({ redisClient: { set: async() => {}, del: async() => {}, onReady: () => () => {} } }));

function makeState(threadId: string, turn: number): BaseThreadState {
  return {
    metadata: {
      threadId,
      conversationId: threadId,
      turnNumber:     turn,
    },
  } as unknown as BaseThreadState;
}

function runSecretEnv(secretDir: string, sessionId: string): { ok: boolean; token: string } {
  try {
    const out = execFileSync('/bin/sh', [
      '-c',
      `. "$1" && load_sulla_tool_session "$2" && load_sulla_api_token "$2" && printf '%s' "$SULLA_API_TOKEN"`,
      'sh',
      SECRET_ENV_HELPER,
      secretDir,
    ], {
      env:      { PATH: process.env.PATH ?? '/usr/bin:/bin', SULLA_TOOL_SESSION: sessionId },
      encoding: 'utf8',
      stdio:    ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, token: out };
  } catch {
    return { ok: false, token: '' };
  }
}

describe('Container per-session CLI lease lifecycle', () => {
  let dir: string;
  let host: MCPServerHost;
  let leases: ContainerSessionLeases;
  let unregister: () => void;
  const key = deriveCapabilitySigningKey('container-provider-session-lease-spec');
  const binding: AgentContainerRuntimeBinding = {
    podId:         'pod-antigravity-chat-1',
    subject:       'desktop-user',
    jobId:         'chat-thread-1',
    taskIndex:     0,
    threadId:      'thread-1',
    deviceId:      'device-1',
    workspacePath: '/workspace',
    desktopChat:   true,
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sulla-session-lease-'));
    host = new MCPServerHost();
    (host as any).port = 54321;
    (host as any).httpServer = { close: (cb: () => void) => cb() };
    leases = new ContainerSessionLeases(binding, host, ['meta/*', 'memory/*'], 'lifecycle-1', key, 15 * 60_000, {
      replace: async(name, value) => { writeFileSync(join(dir, name), value, { mode: 0o600 }) },
      remove:  async(name) => { rmSync(join(dir, name), { force: true }) },
    }, '2', Infinity, 'fixture-run');
    unregister = agentContainerRuntimeRegistry.register(binding, leases);
    const launcher = host.registerSession(makeState('thread-1', 0), 30 * 60_000, binding);
    writeFileSync(join(dir, 'SULLA_TOOL_SESSION'), launcher.id, { mode: 0o600 });
    writeFileSync(join(dir, 'SULLA_API_TOKEN'), leases.issue(launcher.id), { mode: 0o600 });
  });

  afterEach(async() => {
    unregister();
    await leases.close();
    await host.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  it('reuses one stable SULLA_TOOL_SESSION and LEASE_<SHA256> across Turn 1, Turn 2, and Turn 3 and keeps secret-env.sh strict', async() => {
    const state1 = makeState('thread-1', 1);
    const state2 = makeState('thread-1', 2);
    const state3 = makeState('thread-1', 3);

    const turn1 = agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(state1, 60_000));
    expect(turn1.persistent).toBe(true);
    expect(turn1.reused).toBe(false);
    await turn1.session.prepareCliLease!();

    const expectedLeaseFile = `LEASE_${ createHash('sha256').update(turn1.session.id).digest('hex').toUpperCase() }`;
    expect(readdirSync(dir).filter(f => f.startsWith('LEASE_'))).toEqual([expectedLeaseFile]);

    const shellTurn1 = runSecretEnv(dir, turn1.session.id);
    expect(shellTurn1.ok).toBe(true);
    const claims1 = await verifyCapabilityToken(shellTurn1.token, key, { category: 'memory', tool: 'recall_conversations', lifecycles: { isLive: async() => true } });
    expect(claims1.tool_session_generation).toBe(host.peekToolSession(turn1.session.id)?.executionContext?.jti);
    expect(host.getToolSessionState(turn1.session.id)).toBe(state1);

    // Turn 2 reuses the exact same session id, rebinds to state2, and updates the single lease file in place.
    const turn2 = agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(state2, 60_000));
    expect(turn2.persistent).toBe(true);
    expect(turn2.reused).toBe(true);
    expect(turn2.session.id).toBe(turn1.session.id);
    await turn2.session.prepareCliLease!();

    expect(readdirSync(dir).filter(f => f.startsWith('LEASE_'))).toEqual([expectedLeaseFile]);
    expect(host.getToolSessionState(turn2.session.id)).toBe(state2);

    const shellTurn2 = runSecretEnv(dir, turn2.session.id);
    expect(shellTurn2.ok).toBe(true);
    const claims2 = await verifyCapabilityToken(shellTurn2.token, key, { category: 'memory', tool: 'recall_conversations', lifecycles: { isLive: async() => true } });
    expect(claims2.tool_session_generation).toBe(host.peekToolSession(turn2.session.id)?.executionContext?.jti);
    expect(claims2.tool_session_generation).not.toBe(claims1.tool_session_generation);

    // Turn 3 continues reusing the exact same session id and lease file.
    const turn3 = agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(state3, 60_000));
    expect(turn3.reused).toBe(true);
    expect(turn3.session.id).toBe(turn1.session.id);
    await turn3.session.prepareCliLease!();
    expect(readdirSync(dir).filter(f => f.startsWith('LEASE_'))).toEqual([expectedLeaseFile]);
    expect(runSecretEnv(dir, turn3.session.id).ok).toBe(true);

    // Unknown or fabricated sessions are still rejected by secret-env.sh (no fallback to SULLA_API_TOKEN).
    expect(runSecretEnv(dir, 'fabricated-session-id').ok).toBe(false);

    // Foreign conversation state is still refused on rebind.
    expect(() => agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(makeState('foreign-thread', 1), 60_000)))
      .toThrow(AgentContainerOwnershipError);
  });

  it('renews the persistent lease file in place and revokes cleanly on explicit abort or container close', async() => {
    const state1 = makeState('thread-1', 1);
    const launcherId = execFileSync('/bin/cat', [join(dir, 'SULLA_TOOL_SESSION')], { encoding: 'utf8' });

    const turn1 = agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(state1, 60_000));
    await turn1.session.prepareCliLease!();

    // Rebinding keeps the existing lease file.
    host.rebindSession(launcherId, state1, 60_000, binding);
    expect(readdirSync(dir).filter(f => f.startsWith('LEASE_'))).toHaveLength(1);
    expect(runSecretEnv(dir, turn1.session.id).ok).toBe(true);

    // Explicit revoke (abort/stall) removes the lease and forces the next turn to mint a fresh session.
    turn1.session.revoke();
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(runSecretEnv(dir, turn1.session.id).ok).toBe(false);

    const turn2 = agentContainerRuntimeRegistry.withRuntime(binding, () => host.acquireContainerSession(makeState('thread-1', 2), 60_000));
    expect(turn2.reused).toBe(false);
    expect(turn2.session.id).not.toBe(turn1.session.id);
    await turn2.session.prepareCliLease!();
    expect(runSecretEnv(dir, turn2.session.id).ok).toBe(true);

    // Closing the container lifecycle revokes the active persistent session.
    await leases.close();
    expect(host.peekToolSession(turn2.session.id)).toBeNull();
  });
});

// Story: A chat's turn checks its pass is still live before writing the CLI lease, so a wiped Redis or a replaced container is caught and rebuilt silently
// Asked: 2026-12-26 · Source: Feature Brief "Chats keep their Sulla tools after a reset", Fix plan A; manager review ask (d)
// Catches: a lease written for a dead pass (CLI says "revoked"), or a Redis blip tearing down a healthy chat container
describe('CLI lease liveness check before a turn', () => {
  const key = deriveCapabilitySigningKey('container-provider-session-lease-liveness');
  const leaseBinding: AgentContainerRuntimeBinding = {
    podId: 'pod-liveness-1', subject: 'desktop-user', jobId: 'chat-thread-1', taskIndex: 0, threadId: 'thread-1',
    deviceId: 'device-1', workspacePath: '/workspace', desktopChat: true,
  };
  const runtimeFor = (details: () => any) => ({ inspect: async() => details() });
  const running = { Id: 'c'.repeat(64), State: { Running: true, StartedAt: '2026-12-26T22:19:55Z' }, Config: { Labels: { 'com.sulla.capability-jti': 'lifecycle-1' } } };

  function rig(options: { redis?: () => Promise<string | null>; container?: () => any; containerAlive?: () => Promise<boolean | 'unknown'> }) {
    const written: string[] = [];
    const store = {
      set:  async() => {}, del: async() => {}, scan: async() => ['0', []] as [string, string[]],
      get:  options.redis ?? (async() => 'run-1'),
    };
    const liveSet = new LauncherCapabilityLiveSet(store, { onReady: () => () => {} }, { warn: vi.fn() });
    liveSet.open('lifecycle-1', 'run-1', options.containerAlive ? { isContainerAlive: options.containerAlive } : undefined);
    const verifier = new AgentLifecycleLivenessVerifier(liveSet, runtimeFor(options.container ?? (() => running)), { warn: vi.fn() });
    const lost = vi.fn(async() => undefined);
    const sessions = {
      peekToolSession: () => ({ executionContext: { jti: 'gen-1', pod_id: leaseBinding.podId, sub: leaseBinding.subject, org_id: undefined,
        agent_id: undefined, job_id: leaseBinding.jobId, task_index: leaseBinding.taskIndex, thread_id: leaseBinding.threadId, device_id: leaseBinding.deviceId } }) as any,
      revokeSession: vi.fn(),
      ownLauncherSession: () => () => true,
    };
    const leases = new ContainerSessionLeases(leaseBinding, sessions, ['meta/*'], 'lifecycle-1', key, 15 * 60_000,
      { replace: async(name) => { written.push(name) }, remove: async() => {} }, '2', Infinity, 'run-1',
      () => verifier.verifyReusable({ containerName: leaseBinding.podId, containerId: running.Id, startedAt: running.State.StartedAt,
        capabilityJti: 'lifecycle-1', capabilityRun: 'run-1' }, false),
      lost);
    return { leases, written, lost };
  }

  it('writes the lease when the pass is live', async() => {
    const { leases, written, lost } = rig({});
    await leases.prepare('session-1');
    expect(written).toHaveLength(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('(d) proceeds without teardown when Redis cannot be read', async() => {
    const { leases, written, lost } = rig({ redis: async() => { throw new Error('LOADING Redis is loading the dataset in memory') } });
    await leases.prepare('session-1');
    expect(written).toHaveLength(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it('(d) heals a wiped Redis key for a live run and proceeds without teardown', async() => {
    const { leases, written, lost } = rig({ redis: async(): Promise<string | null> => null, containerAlive: async() => true });
    await leases.prepare('session-1');
    expect(written).toHaveLength(1);
    expect(lost).not.toHaveBeenCalled();
  });

  it.each([
    ['Redis lost the key and the container is confirmed gone', { redis: async(): Promise<string | null> => null, containerAlive: async() => false as const }, 'capability-liveness-lost'],
    ['Redis holds another run', { redis: async(): Promise<string | null> => 'run-0' }, 'capability-liveness-lost'],
    ['the container is gone (VM reboot)', { container: () => { throw new Error('Error: No such container: pod-liveness-1') } }, 'container-gone'],
    ['the container was replaced', { container: () => ({ ...running, Id: 'd'.repeat(64) }) }, 'container-replaced'],
  ] as const)('(d) closes the lifecycle and signals lifecycle-lost when %s', async(_case, options, reason) => {
    const { leases, written, lost } = rig(options as any);
    await expect(leases.prepare('session-1')).rejects.toBeInstanceOf(ContainerLifecycleLostError);
    expect(lost).toHaveBeenCalledWith(reason);
    expect(written).toHaveLength(0);
  });

  it('(d) proceeds when Docker itself cannot be reached', async() => {
    const { leases, written, lost } = rig({ container: () => { throw new Error('Cannot connect to the Docker daemon') } });
    await leases.prepare('session-1');
    expect(written).toHaveLength(1);
    expect(lost).not.toHaveBeenCalled();
  });
});
