// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { ipcMain } from 'electron';

import { InternalRendererBroadcaster } from './InternalRendererBroadcaster';

import type { AgentStateProjector } from '@pkg/agent/app/Services/AgentStateProjector';
import type { AgentStateService } from '@pkg/agent/app/Services/AgentStateService';
import type { ActivityDiagnosticPort } from '@pkg/agent/services/ActivityDiagnosticLogger';
import { NativeSubagentActivity } from '@pkg/agent/app/Services/NativeSubagentActivityRegistry';
import { AgentModelStatusRegistry } from '@pkg/agent/services/AgentModelStatusRegistry';
import { RunActivity } from '@pkg/agent/services/RunActivity';
import { AGENT_STATE_CHANGED_EVENT, AGENT_STATE_SNAPSHOT_CHANNEL, type AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentStateSnapshotRevisionOrder } from '@pkg/services/agentState/AgentStateSnapshotRevisionOrder';

export interface AgentStateActivitySource {
  onChange(listener: (keys: readonly string[]) => void): () => void;
}

/** Coalesces authoritative snapshots and publishes them to every Sulla renderer, including isolated chat tab hosts. */
export class AgentStatePublisher {
  private static readonly liveStates: ReadonlySet<string> = new Set(['queued', 'working', 'parked', 'quiet', 'blocked']);
  private timer?: ReturnType<typeof setTimeout>;
  private activityTimer?: ReturnType<typeof setTimeout>;
  private activityDirty = false;
  private lastActivityTouchAt = 0;
  private snapshotInFlight?:  Promise<AgentStateSnapshot>;
  private publishing = false;
  private dirty = false;
  private lastPushedSnapshot?: AgentStateSnapshot;
  private disposed = false;
  private unsubscribe?: () => void;
  private unsubscribeModels?: () => void;
  private unsubscribeNativeSubagents?: () => void;
  private unsubscribeActivity?: () => void;
  constructor(private readonly states: AgentStateService, private readonly projector: AgentStateProjector, private readonly delayMs = 250,
    private readonly activity: AgentStateActivitySource = RunActivity, private readonly activityIntervalMs = 1_000,
    private readonly diagnostics: ActivityDiagnosticPort = RunActivity.diagnostics,
    private readonly renderers: InternalRendererBroadcaster = new InternalRendererBroadcaster()) {}
  register(): void {
    this.disposed = false;
    ipcMain.handle('agents:result-tracking', async(_event, ownerThread: string) => {
      if (typeof ownerThread !== 'string' || !ownerThread.trim() || ownerThread.length > 512) throw new Error('A manager conversation is required.');
      return await this.states.resultTrackingForParentThread(ownerThread);
    });
    ipcMain.handle(AGENT_STATE_SNAPSHOT_CHANNEL, () => this.snapshot());
    this.unsubscribe = this.states.onChange(() => this.schedule());
    this.unsubscribeModels = AgentModelStatusRegistry.onChange(() => this.states.notifyPresentationChange());
    this.unsubscribeNativeSubagents = NativeSubagentActivity.shared.onChange(() => this.states.notifyPresentationChange());
    this.unsubscribeActivity = this.activity.onChange(() => this.scheduleActivityTouch());
  }

  /** Advance snapshot versions at most once a second while activity streams, without losing cumulative counts. */
  private scheduleActivityTouch(): void {
    this.activityDirty = true;
    if (this.disposed || this.activityTimer) return;
    const delay = Math.max(0, this.lastActivityTouchAt + this.activityIntervalMs - Date.now());
    this.activityTimer = setTimeout(() => {
      this.activityTimer = undefined;
      if (this.disposed || !this.activityDirty) return;
      this.activityDirty = false;
      this.lastActivityTouchAt = Date.now();
      this.states.notifyPresentationChange();
    }, delay);
  }

  private schedule(): void {
    this.dirty = true;
    if (this.disposed || this.timer || this.publishing) return;
    this.timer = setTimeout(() => void this.publish().catch(error => console.error('[AgentStatePublisher] snapshot publish failed:', error)), this.delayMs);
  }

  private snapshot(): Promise<AgentStateSnapshot> {
    if (this.snapshotInFlight) return this.snapshotInFlight;
    const read = this.projector.snapshot().finally(() => {
      if (this.snapshotInFlight === read) this.snapshotInFlight = undefined;
    });
    this.snapshotInFlight = read;
    return read;
  }

  private async publish(): Promise<void> {
    this.timer = undefined;
    if (this.disposed) return;
    this.publishing = true;
    this.dirty = false;
    try {
      const snapshot = await this.snapshot();
      if (this.disposed) return;
      // Keep the build-start token honest. If the source advanced while this build
      // was in flight, retain one trailing build rather than dropping every push
      // during sustained activity.
      if (AgentStateSnapshotRevisionOrder.sourceGeneration(snapshot) < this.states.version) this.dirty = true;
      // An earlier IPC read can resolve after a newer push. Never move renderers
      // backwards, using the same lexicographic order as their IPC/action paths.
      if (this.lastPushedSnapshot && AgentStateSnapshotRevisionOrder.compare(snapshot, this.lastPushedSnapshot) <= 0) return;
      // Finished rows stay in snapshots; only live ones are traced so cleared keys are not re-added.
      for (const row of snapshot.rows) if (AgentStatePublisher.liveStates.has(row.state)) this.diagnostics.publishRow(`${ row.jobId }#${ row.taskIndex }`, row.actionCount ?? 0, snapshot.version);
      // Shell windows and process-per-tab chat hosts both run an AgentStateClient.
      this.renderers.send(AGENT_STATE_CHANGED_EVENT, snapshot);
      this.lastPushedSnapshot = snapshot;
    } finally {
      this.publishing = false;
      if (this.dirty && !this.disposed) this.schedule();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe?.();
    this.unsubscribeModels?.();
    this.unsubscribeNativeSubagents?.();
    this.unsubscribeActivity?.();
    if (this.timer) clearTimeout(this.timer);
    if (this.activityTimer) clearTimeout(this.activityTimer);
    this.timer = undefined;
    this.activityTimer = undefined;
    this.activityDirty = false;
    ipcMain.removeHandler(AGENT_STATE_SNAPSHOT_CHANNEL);
    ipcMain.removeHandler('agents:result-tracking');
  }
}
