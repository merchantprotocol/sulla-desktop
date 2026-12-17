// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentJobCheckinReceipt } from '../database/models/AgentJobMessagingModel';
import { AgentJobMessagingModel } from '../database/models/AgentJobMessagingModel';
import { ReportProgressParentNotifier } from './ReportProgressParentNotifier';

/** Where a runtime-raised blocker is recorded (the same check-in store agents/report_progress writes). */
export interface StalledWorkCheckinStore {
  appendCheckin(threadId: string, checkin: { step: string; summary: string; filesTouched: string[]; blockers: string[]; percent?: number }): Promise<AgentJobCheckinReceipt | null>;
}

/**
 * Raises a blocker on a delegated task's behalf when the runtime gives up
 * retrying it on its own (a resume that keeps being refused, a manager whose
 * empty wakes hit their ceiling). Uses the existing report_progress path: a
 * durable check-in with blockers, and the parent alert when they changed.
 */
export class StalledWorkBlockerReporter {
  constructor(
    private readonly checkins: StalledWorkCheckinStore = AgentJobMessagingModel,
    private readonly parentNotifier = new ReportProgressParentNotifier(),
  ) {}

  async raise(threadId: string, summary: string, blocker: string): Promise<boolean> {
    const receipt = await this.checkins.appendCheckin(threadId, { step: 'runtime_blocker', summary, filesTouched: [], blockers: [blocker] });
    if (!receipt) return false;
    await this.parentNotifier.notify(receipt);
    return true;
  }
}
