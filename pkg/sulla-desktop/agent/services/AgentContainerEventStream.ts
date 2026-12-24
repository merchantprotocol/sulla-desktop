// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as childProcess from 'node:child_process';

import paths from '@pkg/utils/paths';

/**
 * Liveness for every running agent container from ONE `docker events` process.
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
 * nothing by itself; it reconnects with bounded backoff and that reconcile
 * decides.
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
  /** One listing of all agent containers (`docker ps --all` rows). */
  list(label: string): Promise<any[]>;
  inspect(id: string): Promise<any>;
}

export interface AgentContainerEventLogger {
  info(message: string): void;
  warn(message: string): void;
}

export interface AgentContainerEventClock {
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
  now(): number;
}

const AGENT_LABEL = 'com.sulla.workload=agent';
const DEATH_ACTIONS: readonly string[] = ['die', 'oom', 'kill', 'stop', 'destroy'];
const WATCHED_ACTIONS = [...DEATH_ACTIONS, 'start'];

/** `sulla-runtime exec -- docker events …` streamed line by line (one host process). */
export class GuestDockerEventSource implements AgentContainerEventSource {
  constructor(
    private readonly runtimeBinary: () => string = () => paths.sullaRuntime,
    private readonly spawn: typeof childProcess.spawn = childProcess.spawn,
    /** Replay window on (re)connect, by the daemon's own clock; closes the connect-vs-reconcile gap. */
    private readonly replaySince = '10s',
  ) {}

  open(onLine: (line: string) => void, onEnd: (reason: string) => void): AgentContainerEventProcess {
    const args = ['exec', '--', 'docker', 'events', '--since', this.replaySince,
      '--filter', 'type=container', '--filter', `label=${ AGENT_LABEL }`,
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
        if (line) onLine(line);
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
}

/** The node timer functions; the event stream's only timer is its reconnect backoff. */
export class SystemEventClock implements AgentContainerEventClock {
  setTimeout(callback: () => void, ms: number): unknown {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  }

  clearTimeout(handle: unknown): void { clearTimeout(handle as ReturnType<typeof setTimeout>) }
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
  private readonly confirming = new Set<string>();
  /** A death event that arrived while a confirm for the same name was in flight; re-checked once it settles. */
  private readonly recheck = new Map<string, { source: string; exitCode?: string | number }>();
  private process: AgentContainerEventProcess | undefined;
  private reconnectHandle: unknown;
  private backoffMs: number;
  private connectedAt = 0;
  /** Bumped per connection so a late reconcile or end from an old process is ignored. */
  private generation = 0;

  constructor(
    private readonly source: AgentContainerEventSource,
    private readonly state: AgentContainerStateReader,
    private readonly clock: AgentContainerEventClock = new SystemEventClock(),
    private readonly logger: AgentContainerEventLogger = { info: () => {}, warn: () => {} },
    private readonly minBackoffMs = 1_000,
    private readonly maxBackoffMs = 30_000,
    private readonly recentDeathWindowMs = 60_000,
    private readonly recentDeathLimit = 512,
  ) {
    this.backoffMs = minBackoffMs;
  }

  /** Number of watched container names (diagnostics). */
  get size(): number { return this.subscriptions.size }

  /** True while the single `docker events` process is open. */
  get connected(): boolean { return this.process !== undefined }

  /**
   * Watch one container by name. The listener fires at most once, when the
   * container is confirmed gone. Returns the unsubscribe function.
   */
  subscribe(name: string, listener: AgentContainerGoneListener): () => void {
    const subscription: Subscription = { name, listener };
    let set = this.subscriptions.get(name);
    if (!set) {
      set = new Set();
      this.subscriptions.set(name, set);
    }
    set.add(subscription);
    if (!this.process && this.reconnectHandle === undefined) {
      this.connect();
    } else if (this.recentDeaths.has(name)) {
      // It died (or a previous run of the same name stopped) before this subscription.
      this.recentDeaths.delete(name);
      void this.confirm(name, { source: 'start-race' });
    }
    return () => this.unsubscribe(subscription);
  }

  /** Stop the process and any pending reconnect (app shutdown / tests). */
  stop(): void {
    this.generation++;
    this.process?.stop();
    this.process = undefined;
    if (this.reconnectHandle !== undefined) this.clock.clearTimeout(this.reconnectHandle);
    this.reconnectHandle = undefined;
    this.backoffMs = this.minBackoffMs;
  }

  private unsubscribe(subscription: Subscription): void {
    const set = this.subscriptions.get(subscription.name);
    if (!set?.delete(subscription)) return;
    if (set.size === 0) this.subscriptions.delete(subscription.name);
    if (this.subscriptions.size === 0) this.stop();
  }

  private connect(): void {
    this.reconnectHandle = undefined;
    if (this.subscriptions.size === 0) return;
    const generation = ++this.generation;
    this.connectedAt = this.clock.now();
    this.process = this.source.open(
      line => { if (generation === this.generation) this.handleLine(line) },
      reason => { if (generation === this.generation) this.handleEnd(reason) },
    );
    void this.reconcile(generation);
  }

  private handleEnd(reason: string): void {
    this.process = undefined;
    if (this.subscriptions.size === 0) return;
    // Only a connection that stayed up resets the backoff; one that fails at once keeps doubling.
    if (this.clock.now() - this.connectedAt >= this.maxBackoffMs) this.backoffMs = this.minBackoffMs;
    this.logger.warn(`[AgentContainerEvents] event stream ended (${ reason }); reconnecting in ${ this.backoffMs }ms`);
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.reconnectHandle !== undefined) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.maxBackoffMs, this.backoffMs * 2);
    this.reconnectHandle = this.clock.setTimeout(() => this.connect(), delay);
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
      rows = await this.state.list(AGENT_LABEL);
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
      return;
    }
    if (!DEATH_ACTIONS.includes(action)) return;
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
    this.confirming.add(name);
    const generation = this.generation;
    try {
      let details: any;
      try {
        details = await this.state.inspect(name);
      } catch (error) {
        const message = (error as Error)?.message ?? String(error);
        if (/no such (container|object)/i.test(message)) {
          this.notify(name, { ...event, missing: true });
        } else if (generation === this.generation) {
          // The VM path hiccuped; a fresh connect + reconcile decides instead of a guess.
          this.restart(`confirm inspect failed: ${ message }`);
        }
        return;
      }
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
      this.confirming.delete(name);
      const pending = this.recheck.get(name);
      this.recheck.delete(name);
      if (pending && this.subscriptions.has(name)) void this.confirm(name, pending);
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
