// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RunActivity, type RunActivityChangeSource } from './RunActivity';

/** What the router tells the guard about one finished model turn. */
export interface NoToolTurnObservation {
  /**
   * A tool ran this turn: a Sulla tool batch (ToolExecutor's `metadata.hadToolCalls`,
   * read before the router consumes it) or a provider-managed CLI tool start
   * (`metadata[NoToolTurnGuard.PROVIDER_TOOL_KEY]`, set by BaseNode).
   */
  hadToolCalls: boolean;
  /** The router is about to loop back to the agent node; only then can the turn be a runaway. */
  continuing:   boolean;
}

/** Parks a delegated task and tells its manager why. Both are best-effort. */
export interface NoToolTurnParkingPort {
  /** Mark the task parked with no scheduled wake. True when the task was running and is now parked. */
  park(jobId: string, taskIndex: number, reason: string): Promise<boolean>;
  /** Post one blocker check-in on the worker's thread through the report_progress path. */
  raiseBlocker(threadId: string, summary: string, blocker: string): Promise<boolean>;
}

export interface NoToolTurnGuardOptions {
  /** Tool-less turns in a row, inside the window, that end the run. */
  limit?:    number;
  /** Sliding window the tool-less turns must fall within. */
  windowMs?: number;
  clock?:    () => number;
  /** Provider-managed (Claude Code / Codex CLI) tool calls run inside one model turn; they show up here. */
  activity?: RunActivityChangeSource | null;
  parking?:  NoToolTurnParkingPort;
  warn?:     (message: string) => void;
}

/**
 * Production parking port. Imports lazily so the graph module does not pull
 * the job registry and messaging models into every importer.
 *
 * `parkJobTask` only flips the task row to 'parked'; it schedules no wait.
 * The spawn_agent settlement loop reads that row ("taskStillParked") and
 * settles the turn as a wait park, so the task sleeps until a real message
 * or stop wakes it. Dormant wake turns re-park on their own at turn end.
 */
export class DelegatedNoToolTurnParker implements NoToolTurnParkingPort {
  async park(jobId: string, taskIndex: number, reason: string): Promise<boolean> {
    const { parkJobTask, updateJobTask } = await import('../tools/agents/jobRegistry');
    const parked = await parkJobTask(jobId, taskIndex, 0);
    if (parked) await updateJobTask(jobId, taskIndex, { waitReason: reason });
    return parked;
  }

  async raiseBlocker(threadId: string, summary: string, blocker: string): Promise<boolean> {
    const { StalledWorkBlockerReporter } = await import('./StalledWorkBlockerReporter');
    return new StalledWorkBlockerReporter().raise(threadId, summary, blocker);
  }
}

/**
 * One graph run's sliding window of consecutive tool-less model turns.
 * Watches the run's activity key for provider-managed tool starts, which a
 * CLI model runs inside a single turn without touching `hadToolCalls`.
 */
class NoToolTurnWindow {
  private readonly turns: number[] = [];
  private providerToolSeen = false;
  private lastActionCount: number;
  private readonly unsubscribe: () => void;
  /** Open execute() runs sharing this window; 0 for a router driven outside Graph.execute. */
  depth = 1;
  tripped = false;

  constructor(
    private readonly activity: RunActivityChangeSource | undefined,
    private readonly taskKey: string | undefined,
  ) {
    this.lastActionCount = taskKey && activity ? activity.actionCount(taskKey) : 0;
    this.unsubscribe = taskKey && activity
      ? activity.onChange(keys => this.onActivity(keys))
      : () => undefined;
  }

  /** Records one turn; returns how many tool-less turns are now inside the window. */
  record(now: number, windowMs: number, hadTools: boolean): number {
    const usedTools = hadTools || this.providerToolSeen;
    this.providerToolSeen = false;
    if (usedTools) {
      this.turns.length = 0;
      return 0;
    }
    this.turns.push(now);
    while (this.turns.length && now - this.turns[0] > windowMs) this.turns.shift();
    return this.turns.length;
  }

  /** A provider-managed tool started since the last recorded turn. */
  get providerToolPending(): boolean {
    return this.providerToolSeen;
  }

  close(): void {
    this.unsubscribe();
  }

  /** A tool start is the only action that is both counted and labelled 'tool'. */
  private onActivity(keys: readonly string[]): void {
    if (!this.taskKey || !this.activity || !keys.includes(this.taskKey)) return;
    const count = this.activity.actionCount(this.taskKey);
    if (count > this.lastActionCount && this.activity.lastAction(this.taskKey)?.kind === 'tool') this.providerToolSeen = true;
    this.lastActionCount = count;
  }
}

/**
 * Safety net for a graph run that loops on the agent without ever calling a
 * tool (the silent wake loop: a re-offered steer forced CONTINUE and the
 * model answered "[SILENT]" ~1,000 times an hour inside one graph.execute).
 *
 * The router reports every finished model turn. When `limit` tool-less
 * turns land within `windowMs` and the router is about to loop again, the
 * guard trips: the router ends the graph, and when the run finishes a
 * delegated task is parked (no timer) and its manager gets ONE blocker.
 * Another blocker is only posted after the task has used a tool again.
 *
 * Only delegated runs (`metadata.delegatedJobId`) are guarded. An
 * interactive chat is never ended by this guard: its loops are bounded by
 * the human, and a Claude Code / Codex CLI chat's tool calls are not always
 * visible through RunActivity (no activity keys on an interactive thread).
 */
export class NoToolTurnGuard {
  static readonly BLOCKER_POSTED_KEY = 'noToolTurnBlockerPostedAt';
  static readonly TRIP_KEY = 'noToolTurnGuard';
  /** Per-turn flag BaseNode sets when a provider-managed (CLI) tool starts; reset with hadToolCalls. */
  static readonly PROVIDER_TOOL_KEY = 'providerToolCallsThisTurn';

  private readonly limit: number;
  private readonly windowMs: number;
  private readonly clock: () => number;
  private readonly activity: RunActivityChangeSource | undefined;
  private readonly parking: NoToolTurnParkingPort;
  private readonly warn: (message: string) => void;
  /** Live windows by the run's metadata object; a graph instance may serve more than one state. */
  private readonly windows = new WeakMap<object, NoToolTurnWindow>();

  constructor(options: NoToolTurnGuardOptions = {}) {
    this.limit = options.limit ?? 20;
    this.windowMs = options.windowMs ?? 10 * 60_000;
    this.clock = options.clock ?? Date.now;
    this.activity = options.activity === undefined ? RunActivity : options.activity ?? undefined;
    this.parking = options.parking ?? new DelegatedNoToolTurnParker();
    this.warn = options.warn ?? (message => console.warn(message));
  }

  /** Opens the run's window. A nested (playbook re-entry) run shares the outer window. */
  beginRun(metadata: any): void {
    if (!this.guards(metadata)) return;
    const existing = this.windows.get(metadata);
    if (existing && existing.depth > 0) {
      existing.depth += 1;
      return;
    }
    existing?.close();
    delete metadata[NoToolTurnGuard.TRIP_KEY];
    this.windows.set(metadata, new NoToolTurnWindow(this.activity, this.taskKey(metadata)));
  }

  /**
   * Records one finished model turn. Returns true when the run must end now
   * instead of looping back to the agent.
   */
  recordTurn(metadata: any, turn: NoToolTurnObservation): boolean {
    if (!this.guards(metadata)) return false;
    let window = this.windows.get(metadata);
    if (!window) {
      // Router driven outside Graph.execute: count, but nothing to settle.
      window = new NoToolTurnWindow(undefined, undefined);
      window.depth = 0;
      this.windows.set(metadata, window);
    }
    const usedTools = turn.hadToolCalls || window.providerToolPending;
    const toolLess = window.record(this.clock(), this.windowMs, turn.hadToolCalls);
    // Progress: the task may raise a fresh blocker if it loops again later.
    if (usedTools) delete metadata[NoToolTurnGuard.BLOCKER_POSTED_KEY];
    if (!turn.continuing || toolLess < this.limit) return false;
    window.tripped = true;
    metadata[NoToolTurnGuard.TRIP_KEY] = { trippedAt: this.clock(), turns: toolLess, windowMs: this.windowMs };
    this.warn(`[NoToolTurnGuard] ${ toolLess } model turns without a tool call in ${ Math.round(this.windowMs / 60_000) } min — ending graph (thread ${ String(metadata.threadId || 'unknown') })`);
    return true;
  }

  /** Closes the run's window and, when it tripped, parks the delegated task and posts the blocker. */
  async endRun(state: { metadata: any; messages?: any[] }): Promise<void> {
    const metadata = state?.metadata;
    const window = this.release(metadata);
    if (!window?.tripped) return;
    const jobId = typeof metadata.delegatedJobId === 'string' ? metadata.delegatedJobId : '';
    const taskIndex = Number(metadata.delegatedTaskIndex);
    if (!jobId || !Number.isInteger(taskIndex) || taskIndex < 0) return;
    const minutes = Math.round(this.windowMs / 60_000);
    const reason = `parked after ${ this.limit } model turns with no tool calls in ${ minutes } min`;
    let parked = false;
    try {
      parked = await this.parking.park(jobId, taskIndex, reason);
    } catch (error) {
      this.warn(`[NoToolTurnGuard] Failed to park ${ jobId }#${ taskIndex }: ${ (error as Error)?.message || String(error) }`);
    }
    if (metadata[NoToolTurnGuard.BLOCKER_POSTED_KEY]) return;
    const threadId = typeof metadata.threadId === 'string' ? metadata.threadId : '';
    if (!threadId) return;
    const blocker = `Task ${ parked ? 'parked' : 'stopped looping' } after ${ this.limit } model turns with no tool calls within ${ minutes } minutes (job ${ jobId } task ${ taskIndex }). `
      + `Last prompt: "${ this.lastPromptSummary(state.messages) }". `
      + 'It will not retry on a timer; send it a message with new direction, or stop it.';
    try {
      if (await this.parking.raiseBlocker(threadId, 'Task parked: model looping without tool calls', blocker)) {
        metadata[NoToolTurnGuard.BLOCKER_POSTED_KEY] = this.clock();
      }
    } catch (error) {
      this.warn(`[NoToolTurnGuard] Failed to post blocker for ${ jobId }#${ taskIndex }: ${ (error as Error)?.message || String(error) }`);
    }
  }

  /** The run failed or aborted: close the window, settle nothing. */
  abandonRun(metadata: any): void {
    this.release(metadata);
  }

  /** Only delegated runs are guarded; interactive chats are never ended here. */
  private guards(metadata: any): boolean {
    return Boolean(metadata) && typeof metadata === 'object'
      && typeof metadata.delegatedJobId === 'string' && metadata.delegatedJobId.length > 0;
  }

  private release(metadata: any): NoToolTurnWindow | undefined {
    if (!metadata || typeof metadata !== 'object') return undefined;
    const window = this.windows.get(metadata);
    if (!window) return undefined;
    window.depth -= 1;
    if (window.depth > 0) return undefined;
    window.close();
    this.windows.delete(metadata);
    return window;
  }

  /** Same leaf-task selection RunActivity uses: the last `<jobId>#<index>` key. */
  private taskKey(metadata: any): string | undefined {
    const keys = Array.isArray(metadata?.activityKeys)
      ? metadata.activityKeys.filter((key: unknown): key is string => typeof key === 'string' && key.length > 0)
      : [];
    return [...keys].reverse().find(key => /#\d+$/.test(key)) ?? keys[keys.length - 1];
  }

  private lastPromptSummary(messages: any[] | undefined): string {
    const list = Array.isArray(messages) ? messages : [];
    const last = [...list].reverse().find(message => message?.role === 'user');
    const content = last?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((block: any) => typeof block === 'string' ? block : typeof block?.text === 'string' ? block.text : '').join(' ')
        : '';
    const flat = text.replace(/\s+/g, ' ').trim().replace(/"/g, '\'');
    if (!flat) return '(no prompt recorded)';
    return flat.length > 240 ? `${ flat.slice(0, 237) }...` : flat;
  }
}
