// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Logging from '@pkg/utils/logging';

export type ActivityDiagnosticCategory = 'request_start' | 'tool_start' | 'tool_end';
export type ActivityDiagnosticStage = 'spawn' | 'run' | 'publisher';

export interface ActivityDiagnosticSink { debug(message: string): void }

export interface ActivityDiagnosticPort {
  spawnTaskKey(taskKey: string): void;
  runAction(taskKey: string, category: ActivityDiagnosticCategory, cumulativeCount: number): void;
  publishRow(taskKey: string, actionCount: number, snapshotVersion: number): void;
  clearTaskKey(taskKey: string): void;
}

interface PendingDiagnosticTask {
  readonly lines: Map<ActivityDiagnosticStage, string>;
  lastLoggedAt?: number;
  nextStage: ActivityDiagnosticStage;
  timer?: ReturnType<typeof setTimeout>;
}

/** Whitelisted, production-enabled activity trace, coalesced to one line/key/second. */
export class ActivityDiagnosticLogger implements ActivityDiagnosticPort {
  private static readonly rateLimitMs = 1_000;
  private static readonly stages: readonly ActivityDiagnosticStage[] = ['spawn', 'run', 'publisher'];
  private static readonly maxTrackedTasks = 2_000;
  private readonly tasks = new Map<string, PendingDiagnosticTask>();

  constructor(
    private readonly sink: ActivityDiagnosticSink = Logging.background,
    private readonly clock: () => number = Date.now,
  ) {}

  spawnTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key) return;
    this.enqueue(key, 'spawn', `[activity-diag] spawn key=${ key }`);
  }

  runAction(taskKey: string, category: ActivityDiagnosticCategory, cumulativeCount: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !['request_start', 'tool_start', 'tool_end'].includes(category)) return;
    if (!Number.isSafeInteger(cumulativeCount) || cumulativeCount < 0) return;
    this.enqueue(key, 'run', `[activity-diag] run key=${ key } event=${ category } count=${ cumulativeCount }`);
  }

  publishRow(taskKey: string, actionCount: number, snapshotVersion: number): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key || !Number.isSafeInteger(actionCount) || actionCount < 0 || !Number.isSafeInteger(snapshotVersion) || snapshotVersion < 0) return;
    this.enqueue(key, 'publisher', `[activity-diag] publisher row=${ key } actionCount=${ actionCount } version=${ snapshotVersion }`);
  }

  clearTaskKey(taskKey: string): void {
    const key = ActivityDiagnosticLogger.safeTaskKey(taskKey);
    if (!key) return;
    const task = this.tasks.get(key);
    if (task?.timer !== undefined) clearTimeout(task.timer);
    this.tasks.delete(key);
  }

  private enqueue(key: string, stage: ActivityDiagnosticStage, line: string): void {
    const task = this.taskFor(key);
    if (!task) return;
    task.lines.set(stage, line);

    const now = this.clock();
    if (task.lastLoggedAt === undefined || now - task.lastLoggedAt >= ActivityDiagnosticLogger.rateLimitMs) {
      this.flush(key, task, now);
      return;
    }
    this.schedule(key, task, task.lastLoggedAt + ActivityDiagnosticLogger.rateLimitMs - now);
  }

  private flush(key: string, task: PendingDiagnosticTask, now: number): void {
    if (!task.lines.size) return;
    if (task.lastLoggedAt !== undefined && now - task.lastLoggedAt < ActivityDiagnosticLogger.rateLimitMs) {
      this.schedule(key, task, task.lastLoggedAt + ActivityDiagnosticLogger.rateLimitMs - now);
      return;
    }

    const start = ActivityDiagnosticLogger.stages.indexOf(task.nextStage);
    let selected: ActivityDiagnosticStage | undefined;
    for (let offset = 0; offset < ActivityDiagnosticLogger.stages.length; offset++) {
      const candidate = ActivityDiagnosticLogger.stages[(start + offset) % ActivityDiagnosticLogger.stages.length];
      if (task.lines.has(candidate)) { selected = candidate; break }
    }
    if (!selected) return;

    const line = task.lines.get(selected)!;
    task.lines.delete(selected);
    task.lastLoggedAt = now;
    const selectedIndex = ActivityDiagnosticLogger.stages.indexOf(selected);
    task.nextStage = ActivityDiagnosticLogger.stages[(selectedIndex + 1) % ActivityDiagnosticLogger.stages.length];
    try { this.sink.debug(line) } catch { /* Diagnostics must never interrupt activity tracking. */ }

    if (task.lines.size) this.schedule(key, task, ActivityDiagnosticLogger.rateLimitMs);
  }

  private schedule(key: string, task: PendingDiagnosticTask, delayMs: number): void {
    if (task.timer !== undefined) return;
    task.timer = setTimeout(() => {
      task.timer = undefined;
      if (this.tasks.get(key) === task) this.flush(key, task, this.clock());
    }, Math.max(1, delayMs));
  }

  private taskFor(key: string): PendingDiagnosticTask | undefined {
    const existing = this.tasks.get(key);
    if (existing) {
      this.tasks.delete(key);
      this.tasks.set(key, existing);
      return existing;
    }
    // Keep rate-limit state for every active key. If the bound is reached,
    // suppress new diagnostics rather than evicting an active key and allowing
    // it to exceed the per-key limit after being observed again.
    if (this.tasks.size >= ActivityDiagnosticLogger.maxTrackedTasks) return undefined;
    const task: PendingDiagnosticTask = { lines: new Map(), nextStage: ActivityDiagnosticLogger.stages[0] };
    this.tasks.set(key, task);
    return task;
  }

  private static safeTaskKey(value: string): string | undefined {
    return typeof value === 'string' && value.length <= 192 && /^[A-Za-z0-9_.:-]+#\d+$/.test(value) ? value : undefined;
  }
}
