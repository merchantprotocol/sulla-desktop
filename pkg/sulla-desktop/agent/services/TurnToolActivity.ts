// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { RunActivity } from './RunActivity';
import { runTools, type RunToolTracker } from './RunToolTracker';
import { StateToolsInFlight } from './StateToolsInFlight';

type ActivityToucher = Pick<typeof RunActivity, 'touch'>;
type ProviderToolActionSink = Pick<typeof RunActivity, 'recordActionForMetadata'>;

/**
 * Records provider tool starts as discrete actions, once per id within one
 * provider stream. Provider ids are only unique per stream: Codex restarts
 * `item_0, item_1, …` in every exec process. Ids are therefore namespaced
 * `provider:<streamId>:<id>` before reaching RunActivity (which deduplicates
 * across the whole task run), so every turn's tools count, while a repeated id
 * inside one stream (Claude's full-message fallback) still counts once.
 */
export class ProviderToolActionRecorder {
  private readonly recordedIds = new Set<string>();

  constructor(
    private readonly metadata: any,
    private readonly activity: ProviderToolActionSink = RunActivity,
    private readonly streamId: string = crypto.randomUUID(),
  ) {}

  started(providerToolUseId: string | undefined, safeToolName: string | undefined): void {
    if (!providerToolUseId || this.recordedIds.has(providerToolUseId)) return;
    this.recordedIds.add(providerToolUseId);
    this.activity.recordActionForMetadata(this.metadata, 'tool_start', safeToolName, this.actionId(providerToolUseId));
  }

  finished(providerToolUseId: string | undefined): void {
    if (!providerToolUseId || !this.recordedIds.has(providerToolUseId)) return;
    this.activity.recordActionForMetadata(this.metadata, 'tool_end', 'tool', this.actionId(providerToolUseId));
  }

  private actionId(providerToolUseId: string): string {
    return `provider:${ this.streamId }:${ providerToolUseId }`;
  }
}

/**
 * Feeds one turn's tool calls into the job-level liveness clock. A tool call
 * starting, a tool result arriving and a tool still running are all agent
 * activity (Jonathon, 2026-11-24), so the dead-run reaper, the No-progress
 * alerts and the subagent directory see a busy agent as alive even when it
 * sends no chat message. `close()` releases anything the turn left open.
 *
 * Provider call ids are not unique across a job: Codex numbers items per
 * process (item_0, item_1, …), and parallel tasks and child agents share the
 * job's activity keys. Each turn therefore registers its calls under its own
 * scope, so one task finishing item_3 never clears another task's item_3.
 */
export class TurnToolActivity {
  private readonly open = new Set<string>();
  private readonly scope = crypto.randomUUID();

  constructor(
    private readonly metadata: any,
    private readonly tools: Pick<RunToolTracker, 'started' | 'finished'> = runTools,
    private readonly activity: ActivityToucher = RunActivity,
    /** This state's own in-flight calls, which a sub-agent watchdog reads (shared run keys cannot tell states apart). */
    private readonly ledger: StateToolsInFlight | undefined = metadata && typeof metadata === 'object' ? StateToolsInFlight.of(metadata) : undefined,
    private readonly clock: () => number = Date.now,
    /** Counts each provider tool start once on the activity meters; liveness never depends on it. */
    private readonly actionRecorder?: ProviderToolActionRecorder,
  ) {}

  started(callId: string | undefined, name: string | undefined): void {
    this.activity.touch(this.metadata);
    if (!callId || this.open.has(callId)) return;
    this.open.add(callId);
    this.actionRecorder?.started(callId, name);
    this.tools.started(this.metadata, this.scoped(callId), name || 'a tool');
    this.ledger?.started(this.scoped(callId), name || 'a tool', this.clock());
  }

  finished(callId: string | undefined): void {
    this.activity.touch(this.metadata);
    if (!callId || !this.open.delete(callId)) return;
    this.actionRecorder?.finished(callId);
    this.tools.finished(this.metadata, this.scoped(callId));
    this.ledger?.finished(this.scoped(callId));
  }

  /** The turn ended: nothing it started is still running. */
  close(): void {
    for (const callId of this.open) {
      this.actionRecorder?.finished(callId);
      this.tools.finished(this.metadata, this.scoped(callId));
      this.ledger?.finished(this.scoped(callId));
    }
    this.open.clear();
  }

  private scoped(callId: string): string {
    return `${ this.scope }:${ callId }`;
  }
}
