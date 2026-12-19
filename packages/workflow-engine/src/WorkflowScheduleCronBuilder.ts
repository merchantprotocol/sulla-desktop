// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type ScheduleCronBuildResult =
  | { ok: true; cronExpression: string }
  | { ok: false; reason: string };

/** A production schedule trigger that could not be armed, with the reason it was skipped. */
export interface UnarmedSchedule {
  workflowId:   string;
  workflowName: string;
  nodeId:       string;
  reason:       string;
}

/** Builds the cron expressions shared by the Desktop and workflow manager schedulers. */
export class WorkflowScheduleCronBuilder {
  private readonly supportedLongIntervals = [60, 120, 180, 240, 360, 480, 720, 1440];

  build(config: Record<string, unknown>): ScheduleCronBuildResult {
    const frequency = String(config.frequency || 'daily');
    const minute = Number(config.minute ?? 0);
    const hour = Number(config.hour ?? 9);

    if (frequency === 'every-minutes') {
      const intervalValue = config.intervalMinutes ?? 15;
      const interval = Number(intervalValue);
      if (!Number.isSafeInteger(interval) || interval <= 0) {
        return this.unarmable(this.intervalReason(String(intervalValue)));
      }
      if (interval <= 59) return this.armed(`*/${ interval } * * * *`);

      if (!this.supportedLongIntervals.includes(interval)) {
        return this.unarmable(this.intervalReason(String(interval)));
      }

      const configuredMinute = Number(config.minute ?? 0);
      if (!Number.isInteger(configuredMinute) || configuredMinute < 0 || configuredMinute > 59) {
        return this.unarmable(`every ${ interval } minutes needs a minute value from 0 to 59`);
      }

      const hourStep = interval / 60;
      if (hourStep === 24) return this.armed(`${ configuredMinute } 0 * * *`);
      if (hourStep === 1) return this.armed(`${ configuredMinute } * * * *`);
      return this.armed(`${ configuredMinute } */${ hourStep } * * *`);
    }

    switch (frequency) {
    case 'hourly':
      return this.armed(`${ minute } * * * *`);
    case 'daily':
      return this.armed(`${ minute } ${ hour } * * *`);
    case 'weekly':
      return this.armed(`${ minute } ${ hour } * * ${ Number(config.dayOfWeek ?? 1) }`);
    case 'monthly':
      return this.armed(`${ minute } ${ hour } ${ Number(config.dayOfMonth ?? 1) } * *`);
    default:
      return this.unarmable(`schedule frequency "${ frequency }" can't be expressed as a cron; use every-minutes, hourly, daily, weekly, or monthly`);
    }
  }

  private armed(cronExpression: string): ScheduleCronBuildResult {
    return { ok: true, cronExpression };
  }

  private unarmable(reason: string): ScheduleCronBuildResult {
    return { ok: false, reason };
  }

  private intervalReason(interval: string): string {
    return `every ${ interval } minutes can't be expressed as a cron; use 60/120/180/240/360/480/720/1440 or hourly/daily`;
  }
}
