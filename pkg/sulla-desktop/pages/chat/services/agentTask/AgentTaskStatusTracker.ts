// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentTaskTranscriptSource } from './AgentTaskTranscriptSource';
import type { AgentTaskIdentity, AgentTaskTranscriptTask } from './AgentTaskTranscriptTypes';

/** Runs `tick` every `ms` until the returned function is called. */
export type AgentTaskRepeat = (tick: () => void, ms: number) => () => void;

/**
 * Keeps a sub-agent tab's task header current while the run is live, so the tab turns
 * read-only (and says how and when it finished) the moment the agent stops, even with the
 * tab open. There is no job-status push to the renderer, so it re-reads the newest log
 * entry's header every `intervalMs` while live and stops as soon as the run has finished.
 * Read-only: it never changes the job.
 */
export class AgentTaskStatusTracker {
  static readonly intervalMs = 10_000;

  private cancel: (() => void) | null = null;
  private identity: AgentTaskIdentity | null = null;
  private reading = false;
  private disposed = false;

  constructor(
    private readonly source: AgentTaskTranscriptSource,
    private readonly publish: (task: AgentTaskTranscriptTask) => void,
    private readonly repeat: AgentTaskRepeat = (tick, ms) => {
      const handle = setInterval(tick, ms);
      return () => clearInterval(handle);
    },
    private readonly intervalMs = AgentTaskStatusTracker.intervalMs,
  ) {}

  /** Publishes the header a page just returned and follows the run while it is live. */
  follow(identity: AgentTaskIdentity, task: AgentTaskTranscriptTask | null | undefined): void {
    if (this.disposed || !task) return;
    this.identity = identity;
    this.publish(task);
    if (!task.live) { this.stop(); return }
    if (!this.cancel) this.cancel = this.repeat(() => { void this.refresh() }, this.intervalMs);
  }

  /** Re-reads the header once; a failed read keeps the last known state. */
  async refresh(): Promise<void> {
    if (this.disposed || this.reading || !this.identity) return;
    this.reading = true;
    try {
      const page = await this.source.page({ ...this.identity, limit: 1 });
      if (!this.disposed && page.task) this.follow(this.identity, page.task);
    } catch {
      // Keep the last known state; the next tick tries again.
    } finally {
      this.reading = false;
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stop();
  }

  private stop(): void {
    this.cancel?.();
    this.cancel = null;
  }
}
