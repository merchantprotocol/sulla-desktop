// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { A2aCloudError } from '../../ConversationServersCloudClient';
import type { ConversationServersCloudClient } from '../../ConversationServersCloudClient';
import { CloudOrgMembershipSource } from '../../../agent/services/OrgMembershipDirectory';
import type { AgentRegistration } from '../../../shared/conversationServerA2a';
import { ConversationAgentRegistrar } from '../ConversationAgentRegistrar';
import { ConversationAgentRegistrarProvider } from '../ConversationAgentRegistrarProvider';
import { CloudOrgMembershipOrgIdSource } from '../ConversationAgentRegistrarSources';
import { A2aWakeCatchUpService } from '../A2aWakeCatchUpService';
import { NETWORK_RESUME_DEBOUNCE_MS, NetworkResumeMonitor } from '../networkResumeMonitor';
import { ConversationServersA2aRegistrarFactory } from '../ConversationServersA2aRuntimeFactories';
import {
  ConversationServersA2aRuntime,
  type ConversationServersA2aAgentChangeSource,
  type ConversationServersA2aBridgeSource,
  type ConversationServersA2aConnectedSource,
  type ConversationServersA2aRetryScheduler,
  type ConversationServersA2aRuntimeListener,
} from '../ConversationServersA2aRuntime';

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

class RuntimeEventSources implements ConversationServersA2aBridgeSource, ConversationServersA2aConnectedSource, ConversationServersA2aAgentChangeSource {
  private readonly channelListeners = new Set<(channelId: string) => void | Promise<void>>();
  private readonly serversListeners = new Set<() => void | Promise<void>>();
  private readonly connectedListeners = new Set<() => void | Promise<void>>();
  private readonly agentListeners = new Set<() => void>();

  constructor(private readonly connectedBeforeSubscription = false) {}

  onChannelChanged(listener: (channelId: string) => void | Promise<void>): () => void {
    this.channelListeners.add(listener);
    return () => this.channelListeners.delete(listener);
  }
  onServersChanged(listener: () => void | Promise<void>): () => void {
    this.serversListeners.add(listener);
    return () => this.serversListeners.delete(listener);
  }
  onConnected(listener: () => void | Promise<void>): () => void {
    this.connectedListeners.add(listener);
    if (this.connectedBeforeSubscription) void listener();
    return () => this.connectedListeners.delete(listener);
  }
  onRoutableAgentsChanged(listener: () => void): () => void {
    this.agentListeners.add(listener);
    return () => this.agentListeners.delete(listener);
  }
  async notifyServersChanged(): Promise<void> { await Promise.all([...this.serversListeners].map(listener => listener())) }
  async reconnect(): Promise<void> { for (const listener of this.connectedListeners) await listener() }
}

class FakeWakePower extends EventEmitter {
  on(event: 'resume' | 'unlock-screen', listener: () => void): this { return super.on(event, listener) }
  removeListener(event: 'resume' | 'unlock-screen', listener: () => void): this { return super.removeListener(event, listener) }
}

class ManualRetryScheduler implements ConversationServersA2aRetryScheduler {
  readonly delays: number[] = [];
  private readonly callbacks: Array<{ callback: () => void | Promise<void>; cancelled: boolean }> = [];

  schedule(callback: () => void | Promise<void>, delayMs: number): { cancel(): void } {
    this.delays.push(delayMs);
    const entry = { callback, cancelled: false };
    this.callbacks.push(entry);
    return { cancel: () => { entry.cancelled = true } };
  }

  async runNext(): Promise<void> {
    const entry = this.callbacks.find(candidate => !candidate.cancelled);
    if (!entry) throw new Error('No active retry is scheduled');
    entry.cancelled = true;
    await entry.callback();
  }
}

function createRegistrar(registerAgent: (orgId: string, localAgentId: string, displayName: string) => Promise<AgentRegistration>) {
  return new ConversationAgentRegistrar({
    registerAgent,
    archiveAgent: async() => undefined,
  }, {
    listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }],
  }, { listOrgIds: async() => ['org-disabled', 'org-enabled'] });
}

function createRuntime(input: {
  registrarFactory: { create(): Promise<ConversationAgentRegistrar> };
  listener: ConversationServersA2aRuntimeListener;
  events: RuntimeEventSources;
  signedIn: () => boolean;
  providerSet?: (registrar: ConversationAgentRegistrar) => void;
  listenerBuild?: () => void;
  retryScheduler?: ConversationServersA2aRetryScheduler;
  onRegistrationsChanged?: (count: number) => void;
  logger?: Pick<Console, 'warn'> & Partial<Pick<Console, 'log'>>;
}) {
  const provider = new ConversationAgentRegistrarProvider();
  return new ConversationServersA2aRuntime({
    registrarFactory: input.registrarFactory,
    listenerFactory: {
      create: async registrar => {
        input.listenerBuild?.();
        expect(registrar).toBeInstanceOf(ConversationAgentRegistrar);
        return input.listener;
      },
    },
    registrarProvider: { set: registrar => { input.providerSet?.(registrar); provider.set(registrar) } },
    bridge: input.events,
    connected: input.events,
    agentChanges: input.events,
    isSignedIn: input.signedIn,
    logger: input.logger ?? { warn: vi.fn(), log: vi.fn() },
    retryScheduler: input.retryScheduler,
    onRegistrationsChanged: input.onRegistrationsChanged,
  });
}

function fakeListener() {
  return {
    start: vi.fn(), stop: vi.fn(), onConnected: vi.fn(async() => undefined),
    onServersChanged: vi.fn(async() => undefined), onChannelChanged: vi.fn(async() => undefined),
    onWakeCatchUp: vi.fn(async() => ({ channelMessagesCaughtUp: 4, dmMessagesCaughtUp: 2 })),
  };
}

describe('ConversationServersA2aRuntime', () => {
  it('refreshes registrations when an org membership invalidation arrives', async() => { // risk: tenant coverage; joining an org during a signed-in session must register its local agents
    let orgIds = ['org-one'];
    const registrations: string[] = [];
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, displayName) => {
        registrations.push(orgId);
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
      },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }],
    }, { listOrgIds: async() => orgIds });
    const events = new RuntimeEventSources();
    const runtime = createRuntime({ registrarFactory: { create: async() => registrar }, listener: fakeListener(), events, signedIn: () => true });

    await runtime.start();
    orgIds = ['org-one', 'org-two'];
    await events.notifyServersChanged();

    expect(registrations).toEqual(['org-one', 'org-two']);
    expect(registrar.registrationFor('org-two', 'agent')).toMatchObject({ orgId: 'org-two', localAgentId: 'agent' });
    await runtime.stop();
  });

  it('logs membership lookup failures and retries instead of treating them as an empty list', async() => { // risk: availability and stale ownership; a 503 must not archive registrations or report a healthy zero-org pass
    const logger = { warn: vi.fn(), log: vi.fn() };
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async() => { throw new Error('Registration should not be attempted after lookup failure') },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName: 'Agent' }],
    }, new CloudOrgMembershipOrgIdSource(new CloudOrgMembershipSource(async() => new Response('{}', { status: 503 }), { sleep: async() => undefined })), logger);
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const retryScheduler = new ManualRetryScheduler();
    const runtime = createRuntime({
      registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => true, logger, retryScheduler,
    });

    await runtime.start();

    expect(logger.warn).toHaveBeenCalledWith(
      '[CloudLifecycle] Cross-Desktop A2A registration/listener sync failed:',
      'Could not list Sulla Cloud organizations (503)',
    );
    expect(registrar.isReady()).toBe(false);
    expect(listener.start).not.toHaveBeenCalled();
    expect(retryScheduler.delays).toEqual([1_000]);
    await runtime.stop();
  });

  it('starts receiving when a disabled org returns 404, and reuses one provider/listener across sign-ins and reconnects', async() => { // risk: org isolation and delivery; one disabled org must not disable catch-up for a registered org
    let signedIn = true;
    const registrar = createRegistrar(async(orgId, localAgentId, displayName) => {
      if (orgId === 'org-disabled') throw new A2aCloudError('not_found', 404);
      return { registrationId: 'enabled-registration', orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
    });
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const providerSet = vi.fn();
    const listenerBuild = vi.fn();
    const registrarBuild = vi.fn(async() => registrar);
    const runtime = createRuntime({ registrarFactory: { create: registrarBuild }, listener, events, signedIn: () => signedIn, providerSet, listenerBuild });

    await runtime.start();
    expect(registrar.isReady()).toBe(true);
    expect(await registrar.lookup('enabled-registration')).toEqual({ status: 'mine', localAgentId: 'agent' });
    expect(listener.start).toHaveBeenCalledTimes(1);

    await events.reconnect();
    expect(listener.start).toHaveBeenCalledTimes(1);
    expect(listener.onConnected).toHaveBeenCalledTimes(1);

    signedIn = false;
    await runtime.stop();
    expect(listener.stop).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(registrar.isReady()).toBe(false));
    expect(await registrar.lookup('enabled-registration')).toEqual({ status: 'not_ready' });

    signedIn = true;
    await runtime.start();
    expect(registrarBuild).toHaveBeenCalledTimes(1);
    expect(listenerBuild).toHaveBeenCalledTimes(1);
    expect(providerSet).toHaveBeenCalledTimes(1);
    expect(listener.start).toHaveBeenCalledTimes(2);
    signedIn = false;
    await runtime.stop();
  });

  it('does not build while signed out and retries Postgres then Cloud failures without rejecting sign-in', async() => { // risk: sign-in availability and delivery; offline dependencies must not block sign-in or strand the listener
    let signedIn = false;
    let postgresReady = false;
    let cloudReachable = false;
    const registrar = createRegistrar(async(orgId, localAgentId, displayName) => {
      if (!cloudReachable) throw new Error('Cloud unavailable');
      return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active' };
    });
    const registrarBuild = vi.fn(async() => {
      if (!postgresReady) throw new Error('Postgres unavailable');
      return registrar;
    });
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const retries = new ManualRetryScheduler();
    const runtime = createRuntime({ registrarFactory: { create: registrarBuild }, listener, events, signedIn: () => signedIn, retryScheduler: retries });

    await runtime.start();
    expect(registrarBuild).not.toHaveBeenCalled();
    expect(listener.start).not.toHaveBeenCalled();

    signedIn = true;
    await expect(runtime.start()).resolves.toBeUndefined();
    expect(retries.delays).toEqual([1_000]);
    postgresReady = true;
    await retries.runNext();
    expect(registrar.isReady()).toBe(false);
    expect(listener.start).not.toHaveBeenCalled();
    expect(retries.delays).toEqual([1_000, 2_000]);

    cloudReachable = true;
    await retries.runNext();
    expect(listener.start).toHaveBeenCalledTimes(1);
    expect(registrar.isReady()).toBe(true);
  });

  it('catches up when the websocket connected before lifecycle hooks were installed', async() => { // risk: delivery; an already-open Cloud socket must not strand A2A until another reconnect
    let signedIn = true;
    const registrar = createRegistrar(async(orgId, localAgentId, displayName) => ({
      registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active',
    }));
    const events = new RuntimeEventSources(true);
    const listener = fakeListener();
    const runtime = createRuntime({ registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => signedIn });

    await runtime.start();

    expect(listener.start).toHaveBeenCalledTimes(1);
    expect(listener.onConnected).toHaveBeenCalledTimes(1);
    signedIn = false;
    await runtime.stop();
  });

  it('resyncs registrations and catches up DMs and channels on a device wake', async() => { // risk: delivery; messages sent while the Mac slept must be caught up immediately after wake
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const logger = { warn: vi.fn(), log: vi.fn() };
    const registrationCounts: number[] = [];
    const registrar = createRegistrar(async(orgId, localAgentId, displayName) => ({
      registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active',
    }));
    const runtime = createRuntime({
      registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => true,
      onRegistrationsChanged: count => registrationCounts.push(count), logger,
    });

    await runtime.start();
    await runtime.wakeCatchUp('resume');

    expect(registrationCounts).toEqual([2, 2]);
    expect(listener.onWakeCatchUp).toHaveBeenCalledTimes(1);
    expect(logger.log).toHaveBeenCalledWith('[A2A] Wake catch-up (resume)');
    expect(logger.log).toHaveBeenCalledWith('[A2A] Wake catch-up result: 2 DM messages, 4 channel messages caught up');
    await runtime.stop();
    expect(registrationCounts.at(-1)).toBe(0);
  });

  it('starts wake catch-up within the debounce window while registration sync is still pending', async() => { // risk: delivery availability; a slow registrar must not consume the 10-second wake catch-up window
    vi.useFakeTimers();
    let displayName = 'Agent';
    let refreshStarted!: () => void;
    let releaseRefresh!: () => void;
    const started = new Promise<void>(resolve => { refreshStarted = resolve });
    const gate = new Promise<void>(resolve => { releaseRefresh = resolve });
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, name) => {
        if (name === 'Renamed Agent') { refreshStarted(); await gate }
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName: name, status: 'active' };
      },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName }],
    }, { listOrgIds: async() => ['org'] });
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const registrationChanges: number[] = [];
    const runtime = createRuntime({
      registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => true,
      onRegistrationsChanged: count => registrationChanges.push(count),
    });
    await runtime.start();

    displayName = 'Renamed Agent';
    let refreshFinished = false;
    const refreshing = runtime.sync('servers').finally(() => { refreshFinished = true });
    const power = new FakeWakePower();
    const monitor = new NetworkResumeMonitor({ power, net: { isOnline: () => true } });
    const catchUp = new A2aWakeCatchUpService(monitor, runtime);
    try {
      await started;
      monitor.start();
      catchUp.start();
      power.emit('resume');
      await vi.advanceTimersByTimeAsync(NETWORK_RESUME_DEBOUNCE_MS);

      expect(listener.onWakeCatchUp).toHaveBeenCalledTimes(1);
      expect(refreshFinished).toBe(false);
      expect(NETWORK_RESUME_DEBOUNCE_MS).toBeLessThan(10_000);
    } finally {
      releaseRefresh();
      catchUp.stop();
      monitor.stop();
      await refreshing;
      for (let attempt = 0; attempt < 20 && registrationChanges.length < 3; attempt++) await Promise.resolve();
      await runtime.stop();
    }
    expect(registrationChanges).toEqual([1, 1, 1, 0]);
  });

  it('logs a wake catch-up failure without logging a success result', async() => { // risk: observability; failed delivery must not be reported as a successful wake drain
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    listener.onWakeCatchUp.mockRejectedValueOnce(new Error('Cloud catch-up unavailable'));
    const logger = { warn: vi.fn(), log: vi.fn() };
    const registrar = createRegistrar(async(orgId, localAgentId, displayName) => ({
      registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName, status: 'active',
    }));
    const runtime = createRuntime({ registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => true, logger });
    await runtime.start();

    await runtime.wakeCatchUp('resume');

    expect(logger.warn).toHaveBeenCalledWith('[A2A] Wake catch-up failed (resume): Cloud catch-up unavailable');
    expect(logger.log.mock.calls.some(([line]) => String(line).startsWith('[A2A] Wake catch-up result:'))).toBe(false);
    await runtime.stop();
  });

  it('caps repeated build retries while signed in', async() => { // risk: reliability; a long outage must not create unbounded retry delay or reject lifecycle callers
    let signedIn = true;
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const retries = new ManualRetryScheduler();
    const runtime = createRuntime({
      registrarFactory: { create: async() => { throw new Error('Postgres unavailable') } },
      listener, events, signedIn: () => signedIn, retryScheduler: retries,
    });

    await expect(runtime.start()).resolves.toBeUndefined();
    for (let index = 0; index < 8; index++) await retries.runNext();
    expect(retries.delays).toEqual([1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);

    signedIn = false;
    await runtime.stop();
    expect(listener.start).not.toHaveBeenCalled();
  });

  it('returns from sign-out while registration refresh is in flight, then clears the registrar', async() => { // risk: sign-out availability and identity; a slow sync must not hold sign-out open or retain registrations afterward
    let signedIn = true;
    let failRefresh = false;
    let displayName = 'Agent';
    let refreshStarted!: () => void;
    let releaseRefresh!: () => void;
    const started = new Promise<void>(resolve => { refreshStarted = resolve });
    const gate = new Promise<void>(resolve => { releaseRefresh = resolve });
    const registrar = new ConversationAgentRegistrar({
      registerAgent: async(orgId, localAgentId, name) => {
        if (failRefresh) { refreshStarted(); await gate; throw new Error('temporary Cloud failure') }
        return { registrationId: `${ orgId }::${ localAgentId }`, orgId, ownerUserId: 'user', deviceId: 'device', localAgentId, displayName: name, status: 'active' };
      },
      archiveAgent: async() => undefined,
    }, {
      listEnabledRoutableAgents: async() => [{ localAgentId: 'agent', displayName }],
    }, { listOrgIds: async() => ['org'] });
    const events = new RuntimeEventSources();
    const listener = fakeListener();
    const runtime = createRuntime({ registrarFactory: { create: async() => registrar }, listener, events, signedIn: () => signedIn });

    await runtime.start();
    failRefresh = true;
    displayName = 'Renamed Agent';
    const refreshing = runtime.sync('servers');
    await started;

    signedIn = false;
    await expect(runtime.stop()).resolves.toBeUndefined();
    expect(listener.stop).toHaveBeenCalledTimes(1);
    expect(registrar.isReady()).toBe(true);

    releaseRefresh();
    await refreshing;
    await vi.waitFor(() => expect(registrar.isReady()).toBe(false));
    expect(await registrar.lookup('org::agent')).toEqual({ status: 'not_ready' });
  });
});

describe('ConversationServersA2aRegistrarFactory', () => {
  it('waits for database initialization and bundled agent seeding before loading definitions', async() => { // risk: availability; the packaged registrar must not snapshot an empty list while first-run seeding is still in flight
    const steps: string[] = [];
    const factory = new ConversationServersA2aRegistrarFactory({
      cloud: {
        registerAgent: async() => { throw new Error('unused') },
        archiveAgent: async() => undefined,
      } as unknown as ConversationServersCloudClient,
      ensureDatabaseReady: async() => { steps.push('database-ready') },
      loadAgentDefinitions: async() => {
        steps.push('definitions-loaded');
        return { list: async() => [] };
      },
      logger: { warn: vi.fn() },
    });

    await expect(factory.create()).resolves.toBeInstanceOf(ConversationAgentRegistrar);
    expect(steps).toEqual(['database-ready', 'definitions-loaded']);
  });
});
