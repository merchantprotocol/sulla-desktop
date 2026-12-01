// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationAgentRegistrar } from './ConversationAgentRegistrar';
import type { A2aWakeTrigger } from './A2aWakeCatchUpService';
export type ConversationServersA2aSyncTrigger = 'servers' | 'connected' | 'wake';
export interface ConversationServersA2aWakeCatchUpResult {
  channelMessagesCaughtUp: number;
  dmMessagesCaughtUp: number;
}

export interface ConversationServersA2aRuntimeListener {
  start(): void;
  stop(): void;
  onConnected(): Promise<void>;
  onServersChanged(): Promise<void>;
  onChannelChanged(channelId: string): Promise<void>;
  onDmChanged?(dmId: string): Promise<void>;
  onWakeCatchUp?(): Promise<ConversationServersA2aWakeCatchUpResult>;
}

export interface ConversationServersA2aRegistrarFactory {
  create(): Promise<ConversationAgentRegistrar>;
}

export interface ConversationServersA2aListenerFactory {
  create(registrar: ConversationAgentRegistrar): Promise<ConversationServersA2aRuntimeListener>;
}

export interface ConversationServersA2aRegistrarProviderPort {
  set(registrar: ConversationAgentRegistrar): void;
}

export interface ConversationServersA2aBridgeSource {
  onChannelChanged(listener: (channelId: string) => void | Promise<void>): () => void;
  onServersChanged(listener: () => void | Promise<void>): () => void;
  notifyServersChanged(): void;
}

export interface ConversationServersA2aDmChangeSource {
  onDmChanged(listener: (dmId: string) => void | Promise<void>): () => void;
}

export interface ConversationServersA2aConnectedSource {
  onConnected(listener: () => void | Promise<void>): () => void;
}

export interface ConversationServersA2aAgentChangeSource {
  onRoutableAgentsChanged(listener: () => void): () => void;
}

export interface ConversationServersA2aRetryTask { cancel(): void }
export interface ConversationServersA2aRetryScheduler {
  schedule(callback: () => void | Promise<void>, delayMs: number): ConversationServersA2aRetryTask;
}

export class TimeoutConversationServersA2aRetryScheduler implements ConversationServersA2aRetryScheduler {
  schedule(callback: () => void | Promise<void>, delayMs: number): ConversationServersA2aRetryTask {
    const timer = setTimeout(() => { void callback() }, delayMs);
    timer.unref?.();
    return { cancel: () => clearTimeout(timer) };
  }
}

export interface ConversationServersA2aRuntimeDependencies {
  registrarFactory: ConversationServersA2aRegistrarFactory;
  listenerFactory: ConversationServersA2aListenerFactory;
  registrarProvider: ConversationServersA2aRegistrarProviderPort;
  bridge: ConversationServersA2aBridgeSource;
  connected: ConversationServersA2aConnectedSource;
  agentChanges: ConversationServersA2aAgentChangeSource;
  dmChanges?: ConversationServersA2aDmChangeSource;
  isSignedIn: () => boolean;
  logger: Pick<Console, 'warn'> & Partial<Pick<Console, 'log'>>;
  beforeQuit?: { onBeforeQuit(listener: () => void): void };
  retryScheduler?: ConversationServersA2aRetryScheduler;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  onRegistrationsChanged?(count: number): void;
}

/** Owns the one signed-in lifecycle for cross-Desktop registrations and inbound delivery. */
export class ConversationServersA2aRuntime {
  private registrar: ConversationAgentRegistrar | null = null;
  private registrarCreation: Promise<ConversationAgentRegistrar> | null = null;
  private listener: ConversationServersA2aRuntimeListener | null = null;
  private listenerCreation: Promise<ConversationServersA2aRuntimeListener> | null = null;
  private listenerStarted = false;
  private listenerStarts = 0;
  private active = false;
  private hooksInstalled = false;
  private syncInFlight: Promise<void> | null = null;
  private pendingTrigger: ConversationServersA2aSyncTrigger | null = null;
  private retryTask: ConversationServersA2aRetryTask | null = null;
  private retryAttempt = 0;
  private generation = 0;
  private pendingWakeTrigger: A2aWakeTrigger | null = null;
  private readonly retryScheduler: ConversationServersA2aRetryScheduler;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;

  constructor(private readonly dependencies: ConversationServersA2aRuntimeDependencies) {
    this.retryScheduler = dependencies.retryScheduler ?? new TimeoutConversationServersA2aRetryScheduler();
    this.retryBaseDelayMs = Math.max(1, dependencies.retryBaseDelayMs ?? 1_000);
    this.retryMaxDelayMs = Math.max(this.retryBaseDelayMs, dependencies.retryMaxDelayMs ?? 60_000);
  }

  async start(): Promise<void> {
    if (!this.dependencies.isSignedIn()) return;
    this.active = true;
    this.generation++;
    this.installHooks();
    await this.sync('servers');
  }

  async stop(): Promise<void> {
    this.active = false;
    this.generation++;
    this.pendingTrigger = null;
    this.pendingWakeTrigger = null;
    this.retryTask?.cancel();
    this.retryTask = null;
    this.retryAttempt = 0;
    this.dependencies.onRegistrationsChanged?.(0);

    if (this.listener) {
      this.listener.stop();
      this.listenerStarted = false;
    }

    if (this.registrar) void this.clearRegistrar(this.registrar);
    else if (this.registrarCreation) {
      // Do not make sign-out wait for a slow Postgres/Cloud build. If it completes later, clear it.
      void this.registrarCreation.then(registrar => this.clearRegistrar(registrar)).catch(() => undefined);
    }
  }

  /** Serialized and coalesced resync: at most one active pass and one latest pending trigger. */
  sync(trigger: ConversationServersA2aSyncTrigger): Promise<void> {
    if (!this.canRun()) return Promise.resolve();
    if (this.syncInFlight) {
      this.pendingTrigger = this.mergeTriggers(this.pendingTrigger, trigger);
      return this.syncInFlight;
    }

    let current!: Promise<void>;
    current = this.performSync(trigger).catch(error => {
      this.dependencies.logger.warn('[CloudLifecycle] Cross-Desktop A2A sync failed:', this.errorMessage(error));
      this.scheduleRetry(trigger);
    }).finally(() => {
      if (this.syncInFlight !== current) return;
      this.syncInFlight = null;
      const pending = this.pendingTrigger;
      this.pendingTrigger = null;
      if (pending && this.canRun()) void this.sync(pending);
    });
    this.syncInFlight = current;
    return current;
  }

  wakeCatchUp(trigger: A2aWakeTrigger): Promise<void> {
    if (!this.canRun()) return Promise.resolve();
    const listener = this.listener;
    if (this.listenerStarted && listener) {
      // Start the catch-up before waiting for any current registration sync. The listener
      // serializes each channel/DM itself, so concurrent wake/reconnect requests are safe.
      const catchUp = this.performWakeCatchUp(listener, trigger).catch(() => undefined);
      // Always request a wake resync as well. sync() coalesces it behind an existing pass,
      // while the catch-up above proceeds immediately.
      const registrationSync = this.sync('wake');
      return Promise.all([catchUp, registrationSync]).then(() => undefined);
    }

    this.pendingWakeTrigger = trigger;
    return this.sync('wake');
  }

  private async performSync(trigger: ConversationServersA2aSyncTrigger): Promise<void> {
    const generation = this.generation;
    try {
      const registrar = await this.getRegistrar();
      if (!this.isCurrent(generation)) return;
      const listener = await this.getListener(registrar);
      if (!listener || !this.isCurrent(generation)) return;

      const results = await registrar.syncAll();
      if (!this.isCurrent(generation)) return;
      if (!registrar.isReady()) {
        this.scheduleRetry(trigger);
        return;
      }

      const active = results.filter(result => result.status === 'registered' || result.status === 'cached').length;
      this.dependencies.onRegistrationsChanged?.(active);
      if (!this.listenerStarted) {
        listener.start();
        this.listenerStarted = true;
        this.listenerStarts++;
        this.dependencies.logger.log?.(`[CloudLifecycle] A2A inbound listener ${ this.listenerStarts === 1 ? 'started' : 'restarted' } `
          + `(${ trigger }): ${ active } registration(s); catching up channels and agent DMs now, DM catch-up poll running`);
      }
      this.dependencies.logger.log?.(`[CloudLifecycle] A2A registrar ready: ${ active } active org/agent registration(s)`);
      if (trigger === 'wake') {
        const pendingWake = this.pendingWakeTrigger;
        this.pendingWakeTrigger = null;
        if (pendingWake) {
          try {
            await this.performWakeCatchUp(listener, pendingWake);
          } catch (error) {
            if (!this.pendingWakeTrigger) this.pendingWakeTrigger = pendingWake;
            throw error;
          }
        }
      } else if (trigger === 'connected') await listener.onConnected();
      else await listener.onServersChanged();
      if (!this.isCurrent(generation)) return;
      if (trigger === 'connected') this.dependencies.logger.log?.('[CloudLifecycle] A2A listener connected; Cloud catch-up completed');
      this.clearRetry();
    } catch (error) {
      this.dependencies.logger.warn('[CloudLifecycle] Cross-Desktop A2A registration/listener sync failed:', this.errorMessage(error));
      this.scheduleRetry(trigger);
    }
  }

  private async performWakeCatchUp(listener: ConversationServersA2aRuntimeListener, trigger: A2aWakeTrigger): Promise<void> {
    let counts: ConversationServersA2aWakeCatchUpResult = { channelMessagesCaughtUp: 0, dmMessagesCaughtUp: 0 };
    this.dependencies.logger.log?.(`[A2A] Wake catch-up (${ trigger })`);
    try {
      if (listener.onWakeCatchUp) counts = await listener.onWakeCatchUp();
      else await listener.onConnected();
      this.dependencies.logger.log?.(`[A2A] Wake catch-up result: ${ counts.dmMessagesCaughtUp } DM messages, `
        + `${ counts.channelMessagesCaughtUp } channel messages caught up`);
    } catch (error) {
      this.dependencies.logger.warn(`[A2A] Wake catch-up failed (${ trigger }): ${ this.errorMessage(error) }`);
      throw error;
    }
  }

  private installHooks(): void {
    if (this.hooksInstalled) return;
    this.hooksInstalled = true;
    this.dependencies.bridge.onChannelChanged(channelId => this.onChannelChanged(channelId));
    this.dependencies.dmChanges?.onDmChanged(dmId => this.onDmChanged(dmId));
    this.dependencies.bridge.onServersChanged(() => this.sync('servers'));
    this.dependencies.connected.onConnected(() => this.sync('connected'));
    this.dependencies.agentChanges.onRoutableAgentsChanged(() => this.dependencies.bridge.notifyServersChanged());
    this.dependencies.beforeQuit?.onBeforeQuit(() => { void this.stop() });
  }

  private async onChannelChanged(channelId: string): Promise<void> {
    if (!this.canRun() || !this.listener || !this.listenerStarted) return;
    const generation = this.generation;
    try {
      await this.listener.onChannelChanged(channelId);
    } catch (error) {
      this.dependencies.logger.warn('[CloudLifecycle] Cross-Desktop A2A channel catch-up failed:', this.errorMessage(error));
      if (this.isCurrent(generation)) this.scheduleRetry('connected');
    }
  }

  private async onDmChanged(dmId: string): Promise<void> {
    if (!this.canRun() || !this.listener?.onDmChanged || !this.listenerStarted) return;
    const generation = this.generation;
    try {
      await this.listener.onDmChanged(dmId);
    } catch (error) {
      this.dependencies.logger.warn('[CloudLifecycle] Agent DM catch-up failed:', this.errorMessage(error));
      if (this.isCurrent(generation)) this.scheduleRetry('connected');
    }
  }

  private getRegistrar(): Promise<ConversationAgentRegistrar> {
    if (this.registrar) return Promise.resolve(this.registrar);
    if (this.registrarCreation) return this.registrarCreation;
    let creation!: Promise<ConversationAgentRegistrar>;
    creation = Promise.resolve().then(() => this.dependencies.registrarFactory.create()).then(registrar => {
      this.dependencies.registrarProvider.set(registrar);
      this.registrar = registrar;
      return registrar;
    }).finally(() => {
      if (this.registrarCreation === creation) this.registrarCreation = null;
    });
    this.registrarCreation = creation;
    return creation;
  }

  private getListener(registrar: ConversationAgentRegistrar): Promise<ConversationServersA2aRuntimeListener> {
    if (this.listener) return Promise.resolve(this.listener);
    if (this.listenerCreation) return this.listenerCreation;
    let creation!: Promise<ConversationServersA2aRuntimeListener>;
    creation = Promise.resolve().then(() => this.dependencies.listenerFactory.create(registrar)).then(listener => {
      this.listener = listener;
      if (!this.canRun()) listener.stop();
      return listener;
    }).finally(() => {
      if (this.listenerCreation === creation) this.listenerCreation = null;
    });
    this.listenerCreation = creation;
    return creation;
  }

  private scheduleRetry(trigger: ConversationServersA2aSyncTrigger): void {
    if (!this.canRun() || this.retryTask) return;
    const delayMs = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** Math.min(this.retryAttempt, 16));
    this.retryAttempt++;
    this.retryTask = this.retryScheduler.schedule(async() => {
      this.retryTask = null;
      await this.sync(trigger);
    }, delayMs);
  }

  private clearRetry(): void {
    this.retryTask?.cancel();
    this.retryTask = null;
    this.retryAttempt = 0;
  }

  private async clearRegistrar(registrar: ConversationAgentRegistrar): Promise<void> {
    try { await registrar.clear() } catch (error) {
      this.dependencies.logger.warn('[CloudLifecycle] Failed to clear A2A registration state:', this.errorMessage(error));
    }
  }

  private canRun(): boolean {
    return this.active && this.dependencies.isSignedIn();
  }

  private isCurrent(generation: number): boolean {
    return generation === this.generation && this.canRun();
  }

  private mergeTriggers(current: ConversationServersA2aSyncTrigger | null, next: ConversationServersA2aSyncTrigger): ConversationServersA2aSyncTrigger {
    if (current === 'wake' || next === 'wake') return 'wake';
    return current === 'connected' || next === 'connected' ? 'connected' : 'servers';
  }

  private errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }
}
