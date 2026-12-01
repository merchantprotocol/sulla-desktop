// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { watch, type Ref } from 'vue';

import type { AgentRowState, AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

import type { AgentTaskTabContext } from './AgentTaskTabContext';
import type { AgentTaskStatus, AgentTaskTranscriptTask } from './AgentTaskTranscriptTypes';

/**
 * Follows a sub-agent tab's task in the live agent-state snapshot (`agents:state-changed`,
 * pushed by the main process) and publishes its header to the tab, so the tab turns
 * read-only and says how and when the run ended the moment it ends, with the tab open.
 * Works without the agent-log reader. Read-only: it never changes the job.
 */
export class AgentTaskLiveState {
  /** Row states that end a run, and the task status each one means. */
  static readonly finished: Readonly<Partial<Record<AgentRowState, AgentTaskStatus>>> = { done: 'completed', failed: 'failed', stopped: 'stopped' };
  /** Row states of a run still going. `lost` and `quiet` are guesses from silence, so they never decide anything. */
  static readonly live: Readonly<Partial<Record<AgentRowState, AgentTaskStatus>>> = { queued: 'queued', working: 'running', parked: 'parked', blocked: 'blocked' };

  private stopWatching: (() => void) | null = null;

  constructor(private readonly tab: AgentTaskTabContext) {}

  /** Starts following; calling it again replaces the previous snapshot source. */
  follow(snapshot: Readonly<Ref<AgentStateSnapshot>>): void {
    this.dispose();
    this.stopWatching = watch(
      () => this.header(snapshot.value),
      task => { if (task) this.tab.publish(task) },
      { immediate: true },
    );
  }

  dispose(): void {
    this.stopWatching?.();
    this.stopWatching = null;
  }

  /** This tab's task header from one snapshot, or null when the snapshot does not settle anything. */
  header(snapshot: AgentStateSnapshot | null | undefined): AgentTaskTranscriptTask | null {
    const identity = this.tab.identity.value;
    const rows = snapshot && Array.isArray(snapshot.rows) ? snapshot.rows : [];
    if (!identity || !this.tab.canSteer(identity)) return null;
    const row = rows.find(item => item.jobId === identity.jobId && item.taskIndex === identity.taskIndex);
    if (!row) return null;
    const finished = AgentTaskLiveState.finished[row.state];
    const status = finished ?? AgentTaskLiveState.live[row.state];
    if (!status) return null;
    return this.toHeader(row, status, !finished);
  }

  private toHeader(row: AgentStateRow, status: AgentTaskStatus, live: boolean): AgentTaskTranscriptTask {
    return {
      jobId:           row.jobId,
      taskIndex:       row.taskIndex,
      threadId:        row.threadId,
      agentId:         row.agentId,
      label:           row.label,
      status,
      live,
      finishedAt:      live ? null : row.endedAt,
      parentJobId:     row.parentJobId,
      parentTaskIndex: row.parentTaskIndex,
    };
  }
}
