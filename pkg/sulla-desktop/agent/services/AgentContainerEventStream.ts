// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';

import paths from '@pkg/utils/paths';

import { AgentRuntimeWorkloads } from './AgentRuntimeWorkloads';

/**
 * Liveness for every running agent container from ONE `docker events` process.
 * "Agent container" means every workload in AgentRuntimeWorkloads: a
 * sandboxed `workload=agent` container and a `workload=shared-workspace`
 * container that several agents share. Both are watched and reconciled the
 * same way, so a shared lifecycle is never reported missing.
 *
 * Replaces the per-lifecycle 15 s `docker inspect` poll. Subscribing is O(1):
 * no process, timer or guest call per agent. Docker events are advisory; the
 * container's real state decides. A death-type event for a subscribed
 * container is confirmed with one inspect (cheap, only on deaths) so a stale
 * replayed event, an `oom` that only killed a child process, or a `kill`
 * signal the worker survives never ends a live agent.
 *
 * Every (re)connect reconciles once against a single container list: a
 * subscribed container that is missing or not running is reported gone. A
 * broken stream (VM restart, daemon restart, network drop to the VM) reports
 * nothing by itself. It reconnects once at once, and that reconcile decides.
 * If that reconnect fails too, the stream does not retry on a timer: it waits
 * for a real event (system resume, screen unlock, VM ready, a new
 * subscription) and `wake()` restarts it. `wake()` also force-restarts a
 * stream that still looks connected (a `docker events` exec hung across sleep
 * or a VM network drop) and drops in-flight confirms (a hung inspect).
 * No timer, poll or backoff anywhere.
 */

/** Why a subscribed container was reported gone; logged by the subscriber. */
export interface AgentContainerGoneDetail {
  /** Docker event action (`die`, `oom`, …) or `reconcile` when the list decided. */
  readonly source:    string;
  readonly status?:   string;
  readonly exitCode?: string | number;
  readonly oomKilled?: boolean;
  /** True when the container no longer exists at all. */
  readonly missing:   boolean;
}

export type AgentContainerGoneListener = (detail: AgentContainerGoneDetail) => void;

/** One line-oriented long-lived process. */
export interface AgentContainerEventProcess {
  stop(): void;
}

/** Starts the single long-lived `docker events` process inside the Sulla VM. */
export interface AgentContainerEventSource {
  open(onLine: (line: string) => void, onEnd: (reason: string) => void): AgentContainerEventProcess;
}

/** Ground truth for reconciling and confirming. */
export interface AgentContainerStateReader {
  /** One listing of the containers carrying one exact label (`docker ps --all` rows). */
  list(label: string): Promise<any[]>;
  inspect(id: string): Promise<any>;
}

export interface AgentContainerEventLogger {
  info(message: string): void;
  warn(message: string): void;
}

/** Wall clock for the bounded recent-death memory. Reads only; schedules nothing. */
export interface AgentContainerEventClock {
  now(): number;
}

const DEATH_ACTIONS: readonly string[] = ['die', 'oom', 'kill', 'stop', 'destroy'];
const WATCHED_ACTIONS = [...DEATH_ACTIONS, 'start'];

/** `sulla-runtime exec -- docker events …` streamed line by line (one host process). */
export class GuestDockerEventSource implements AgentContainerEventSource {
  constructor(
    private readonly runtimeBinary: () => string = () => paths.sullaRuntime,
    private readonly spawn: typeof childProcess.spawn = childProcess.spawn,
    /** Replay window on (re)connect, by the daemon's own clock; closes the connect-vs-reconcile gap. */
    private readonly replaySince = '10s',
    /** Docker ANDs repeated label filters, so the stream filters on the key and keeps these values here. */
    private readonly workloads: AgentRuntimeWorkloads = AgentRuntimeWorkloads.ALL,
  ) {}

  open(onLine: (line: string) => void, onEnd: (reason: string) => void): AgentContainerEventProcess {
    const args = ['exec', '--', 'docker', 'events', '--since', this.replaySince,
      '--filter', 'type=container', '--filter', this.workloads.keyFilter,
      ...WATCHED_ACTIONS.flatMap(action => ['--filter', `event=${ action }`]),
      '--format', '{{json .}}'];
    const proc = this.spawn(this.runtimeBinary(), args, {
      env:   { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let buffered = '';
    let stderr = '';
    let ended = false;
    const end = (reason: string) => {
      if (ended) return;
      ended = true;
      onEnd(reason);
    };
    proc.stdout?.on('data', (chunk: Buffer | string) => {
      buffered += String(chunk);
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        if (line && this.watches(line)) onLine(line);
        newline = buffered.indexOf('\n');
      }
    });
    proc.stderr?.on('data', (chunk: Buffer | string) => { stderr = (stderr + String(chunk)).slice(-500) });
    proc.once('error', error => end(`failed to start: ${ error.message }`));
    proc.once('close', (code, signal) => end(`exited ${ code ?? signal }${ stderr.trim() ? `: ${ stderr.trim() }` : '' }`));
    return {
      stop: () => {
        ended = true;
        if (proc.exitCode === null && !proc.killed) proc.kill('SIGTERM');
      },
    };
  }

  /**
   * Drops events from other workloads (CLI version checks, …) the key-only
   * filter lets through, so the stream sees exactly the watched workloads'
   * events. A line that is not JSON passes through unchanged, as before.
   */
  private watches(line: string): boolean {
    let event: any;
    try { event = JSON.parse(line) } catch { return true }
    return this.workloads.matchesLabels(event?.Actor?.Attributes);
  }
}

export class SystemEventClock implements AgentContainerEventClock {
  now(): number { return Date.now() }
}

interface Subscription {
  readonly name:     string;
  readonly listener: AgentContainerGoneListener;
}

export class AgentContainerEventStream {
  private readonly subscriptions = new Map<string, Set<Subscription>>();
  /** Deaths seen for containers not yet subscribed (start/subscribe race); bounded and short-lived. */
  private readonly recentDeaths = new Map<string, number>();
  /** In-flight confirms by name; the token lets wake() drop a hung one without a late finally clobbering its successor. */
  private readonly confirming = new Map<string, symbol>();
  /** A death event that arrived while a confirm for the same name was in flight; re-checked once it settles. */
  private readonly recheck = new Map<string, { source: string; exitCode?: string | number }>();
  private process: AgentContainerEventProcess | undefined;
  /**
   * One immediate reconnect is allowed per failure episode. It is spent when a
   * stream ends and given back only by evidence the path works again: a line
   * from the stream, or an external wake event.
   */
  private immediateReconnectAvailable = true;
  /** Set by shutdown(): app quit; nothing may reopen the child afterwards. */
  private shutDown = false;
  /** Bumped per connection so a late reconcile or end from an old process is ignored. */
  private generation = 0;
  /**
   * Evidence the open stream is alive since the previous subscribe: a fresh
   * connection or a delivered line. A subscribe that finds no evidence at all
   * treats the silent stream as possibly hung and restarts it (no timer: the
   * subscription is the event). See subscribe() for the full rule.
   */
  private aliveSinceSubscribe = false;
  /** True once the current connection has delivered any line. */
  private deliveredSinceConnect = false;
  /**
   * Names whose `start` arrived on the current connection and that no
   * lifecycle has subscribed to yet. Consumed by subscribe, dropped on a death
   * event and cleared on every connect, so it only holds containers starting now.
   */
  private readonly startedUnsubscribed = new Set<string>();

  constructor(
    private readonly source: AgentContainerEventSource,
    private readonly state: AgentContainerStateReader,
    private readonly clock: AgentContainerEventClock = new SystemEventClock(),
    private readonly logger: AgentContainerEventLogger = { info: () => {}, warn: () => {} },
    private readonly recentDeathWindowMs = 60_000,
    private readonly recentDeathLimit = 512,
    /** Each workload is listed by its exact label on every reconcile; the rows are merged by name. */
    private readonly workloads: AgentRuntimeWorkloads = AgentRuntimeWorkloads.ALL,
  ) {}

  /** Number of watched container names (diagnostics). */
  get size(): number { return this.subscriptions.size }

  /** True while the single `docker events` process is open. */
  get connected(): boolean { return this.process !== undefined }

  /** True when the stream gave up its immediate reconnect and waits for a wake event. */
  get waitingForWake(): boolean { return !this.process && this.subscriptions.size > 0 && !this.shutDown }

  /**
   * Watch one container by name. The listener fires at most once, when the
   * container is confirmed gone. Returns the unsubscribe function.
   *
   * A connected stream counts as alive for this subscribe when any of these hold:
   * - this name's own `start` arrived on this connection (a fresh container;
   *   parallel launches each carry their own start, so one consuming the
   *   shared flag never makes the next look silent);
   * - any line arrived since the previous subscribe;
   * - `reused` (a retained container already running, so Docker sends no
   *   start) and the connection has delivered any line since it opened.
   * Only a stream with none of that evidence is restarted.
   */
  subscribe(name: string, listener: AgentContainerGoneListener, options: { reused?: boolean } = {}): () => void {
    const subscription: Subscription = { name, listener };
    let set = this.subscriptions.get(name);
    if (!set) {
      set = new Set();
      this.subscriptions.set(name, set);
    }
    set.add(subscription);
    const startSeen = this.startedUnsubscribed.delete(name);
    const alive = startSeen || this.aliveSinceSubscribe || (!!options.reused && this.deliveredSinceConnect);
    if (!this.process) {
      // A new lifecycle is itself an event: connect (or reconnect after a failed episode) now.
      this.connect();
    } else if (!alive) {
      // Connected but silent since the last subscribe: it may be hung. Restart; the reconcile decides this name too.
      this.recentDeaths.delete(name);
      this.wake('new subscription on a stream silent since the previous one');
    } else if (this.recentDeaths.has(name)) {
      // It died (or a previous run of the same name stopped) before this subscription.
      this.recentDeaths.delete(name);
      void this.confirm(name, { source: 'start-race' });
    }
    this.aliveSinceSubscribe = false;
    return () => this.unsubscribe(subscription);
  }

  /** Stop the process (last unsubscribe / tests). A later subscribe or wake reconnects. */
  stop(): void {
    this.generation++;
    this.process?.stop();
    this.process = undefined;
    this.immediateReconnectAvailable = true;
  }

  /** App quit: stop the child for good so it never outlives Electron. */
  shutdown(): void {
    this.shutDown = true;
    this.stop();
  }

  /**
   * An external event says the VM path may be healthy again (system resume,
   * screen unlock, VM ready). Force-restart the stream even if it looks
   * connected, drop in-flight confirms, and reconcile on the fresh connection.
   */
  wake(reason: string): void {
    if (this.shutDown || this.subscriptions.size === 0) return;
    this.logger.info(`[AgentContainerEvents] ${ reason }: restarting event stream and reconciling`);
    this.generation++;
    this.process?.stop();
    this.process = undefined;
    this.confirming.clear();
    this.recheck.clear();
    this.immediateReconnectAvailable = true;
    this.connect();
  }

  private unsubscribe(subscription: Subscription): void {
    const set = this.subscriptions.get(subscription.name);
    if (!set?.delete(subscription)) return;
    if (set.size === 0) this.subscriptions.delete(subscription.name);
    if (this.subscriptions.size === 0) this.stop();
  }

  private connect(): void {
    if (this.shutDown || this.subscriptions.size === 0) return;
    const generation = ++this.generation;
    this.aliveSinceSubscribe = true;
    this.deliveredSinceConnect = false;
    this.startedUnsubscribed.clear();
    this.process = this.source.open(
      line => {
        if (generation !== this.generation) return;
        this.immediateReconnectAvailable = true;
        this.aliveSinceSubscribe = true;
        this.deliveredSinceConnect = true;
        this.handleLine(line);
      },
      reason => { if (generation === this.generation) this.handleEnd(reason) },
    );
    void this.reconcile(generation);
  }

  private handleEnd(reason: string): void {
    this.process = undefined;
    if (this.shutDown || this.subscriptions.size === 0) return;
    if (this.immediateReconnectAvailable) {
      this.immediateReconnectAvailable = false;
      this.logger.warn(`[AgentContainerEvents] event stream ended (${ reason }); reconnecting once now`);
      this.connect();
      return;
    }
    this.logger.warn(`[AgentContainerEvents] event stream ended again (${ reason }); waiting for resume, unlock, VM ready or a new agent`);
  }

  /** Drop the current connection and reconnect; the reconnect's reconcile decides. */
  private restart(reason: string): void {
    this.generation++;
    this.process?.stop();
    this.process = undefined;
    this.handleEnd(reason);
  }

  private async reconcile(generation: number): Promise<void> {
    let rows: any[];
    try {
      rows = (await Promise.all(this.workloads.labelSelectors.map(label => this.state.list(label)))).flat();
    } catch (error) {
      if (generation !== this.generation) return;
      // Without ground truth nothing is aborted; retry the whole connect.
      this.restart(`reconcile list failed: ${ (error as Error)?.message ?? String(error) }`);
      return;
    }
    if (generation !== this.generation) return;
    const byName = new Map<string, any>();
    for (const row of rows) {
      for (const name of String(row?.Names ?? '').split(',')) {
        if (name.trim()) byName.set(name.trim().replace(/^\//, ''), row);
      }
    }
    for (const name of [...this.subscriptions.keys()]) {
      const row = byName.get(name);
      const state = String(row?.State ?? '').toLowerCase();
      // Older engines omit State; fall back to Status ("Up 3 minutes") so a format gap never reads as a death.
      const running = state ? state === 'running' : /^up\b/i.test(String(row?.Status ?? ''));
      if (row && running) continue;
      this.notify(name, { source: 'reconcile', status: row ? state || String(row?.Status ?? '') : undefined, missing: !row });
    }
  }

  private handleLine(line: string): void {
    let event: any;
    try { event = JSON.parse(line) } catch { return }
    const action = String(event?.Action ?? event?.status ?? '');
    const name = String(event?.Actor?.Attributes?.name ?? '').replace(/^\//, '');
    if (!name) return;
    if (action === 'start') {
      this.recentDeaths.delete(name);
      if (!this.subscriptions.has(name)) this.startedUnsubscribed.add(name);
      return;
    }
    if (!DEATH_ACTIONS.includes(action)) return;
    this.startedUnsubscribed.delete(name);
    const attributes = event?.Actor?.Attributes ?? {};
    if (!this.subscriptions.has(name)) {
      this.rememberDeath(name);
      return;
    }
    void this.confirm(name, { source: action, exitCode: attributes.exitCode });
  }

  private rememberDeath(name: string): void {
    const now = this.clock.now();
    this.recentDeaths.delete(name);
    this.recentDeaths.set(name, now);
    for (const [key, at] of this.recentDeaths) {
      if (this.recentDeaths.size <= this.recentDeathLimit && now - at <= this.recentDeathWindowMs) break;
      this.recentDeaths.delete(key);
    }
  }

  /** One inspect decides whether a death event is real for the container as it is now. */
  private async confirm(name: string, event: { source: string; exitCode?: string | number }): Promise<void> {
    if (this.confirming.has(name)) {
      // e.g. `kill` then `die` milliseconds apart: the first inspect can still see Running.
      this.recheck.set(name, event);
      return;
    }
    const token = Symbol(name);
    this.confirming.set(name, token);
    const generation = this.generation;
    try {
      let details: any;
      try {
        details = await this.state.inspect(name);
      } catch (error) {
        // wake() dropped this confirm while it was in flight; it must not notify a later subscription of the same name.
        if (this.confirming.get(name) !== token) return;
        const message = (error as Error)?.message ?? String(error);
        if (/no such (container|object)/i.test(message)) {
          this.notify(name, { ...event, missing: true });
        } else if (generation === this.generation) {
          // The VM path hiccuped; a fresh connect + reconcile decides instead of a guess.
          this.restart(`confirm inspect failed: ${ message }`);
        }
        return;
      }
      // Dropped by wake() while inspecting: its answer may describe an earlier container of this name.
      if (this.confirming.get(name) !== token) return;
      const status = details?.State;
      if (status?.Running === true) return;
      this.notify(name, {
        ...event,
        status:    status?.Status,
        exitCode:  status?.ExitCode ?? event.exitCode,
        oomKilled: status?.OOMKilled === true,
        missing:   !details,
      });
    } finally {
      // A wake() dropped this confirm as hung; its successor owns the name now.
      if (this.confirming.get(name) === token) {
        this.confirming.delete(name);
        const pending = this.recheck.get(name);
        this.recheck.delete(name);
        if (pending && this.subscriptions.has(name)) void this.confirm(name, pending);
      }
    }
  }

  private notify(name: string, detail: AgentContainerGoneDetail): void {
    const set = this.subscriptions.get(name);
    if (!set) return;
    this.subscriptions.delete(name);
    for (const subscription of set) {
      try { subscription.listener(detail) } catch (error) {
        this.logger.warn(`[AgentContainerEvents] ${ name } gone listener failed: ${ (error as Error)?.message ?? String(error) }`);
      }
    }
    if (this.subscriptions.size === 0) this.stop();
  }
}

/** The existing app events the stream recovers on; each port is a plain `on` emitter. */
export interface AgentContainerEventWakePorts {
  /** Electron `powerMonitor`. */
  readonly power:   { on(event: 'resume' | 'unlock-screen', listener: () => void): unknown };
  /** `mainEvents`: `k8s-check-state` fires on every VM backend state change. */
  readonly runtime: { on(event: 'k8s-check-state', listener: (backend: { state?: unknown }) => void): unknown };
  /** Electron `app`. */
  readonly app:     { once(event: 'will-quit', listener: () => void): unknown };
}

/**
 * Connects the event stream to real app events instead of a reconnect timer:
 * system resume, screen unlock and the VM becoming ready restart and reconcile
 * it; app quit stops the long-lived `docker events` child for good.
 */
export class AgentContainerEventStreamWakeBinding {
  private runtimeReady = false;

  constructor(
    private readonly stream: Pick<AgentContainerEventStream, 'wake' | 'shutdown'>,
    /** Backend `State` values that mean the VM runtime is usable (see backend.ts State). */
    private readonly readyStates: readonly string[] = ['STARTED', 'DISABLED'],
  ) {}

  attach(ports: AgentContainerEventWakePorts): void {
    ports.power.on('resume', () => this.stream.wake('system resume'));
    ports.power.on('unlock-screen', () => this.stream.wake('screen unlock'));
    ports.runtime.on('k8s-check-state', backend => this.runtimeStateChanged(backend?.state));
    ports.app.once('will-quit', () => this.stream.shutdown());
  }

  /** Only a transition into a ready state wakes; repeated ready emissions (e.g. settings changes) do not. */
  runtimeStateChanged(state: unknown): void {
    const ready = this.readyStates.includes(String(state));
    const becameReady = ready && !this.runtimeReady;
    this.runtimeReady = ready;
    if (becameReady) this.stream.wake('VM runtime ready');
  }
}
