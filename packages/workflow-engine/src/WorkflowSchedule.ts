// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface WorkflowScheduleBuildResult {
  cronExpression: string | null;
  diagnostic: string | null;
}

export interface WorkflowScheduleTimezoneResult {
  timezone: string | null;
  diagnostic: string | null;
}

/**
 * The single cron policy used by the manager and Desktop's recovery scheduler.
 *
 * For every-minutes schedules, intervals up to 59 use cron minute fields as
 * before. Supported whole-hour intervals that evenly divide a day use UTC
 * boundaries (240 minutes => UTC midnight, then every four hours), even
 * when a workflow specifies another timezone. This keeps their elapsed cadence
 * stable across DST. Existing short and hourly/daily/weekly/monthly schedules
 * keep their configured timezone or the caller's historical default.
 */
export class WorkflowSchedulePolicy {
  private readonly supportedHourlyIntervals = [60, 120, 180, 240, 360, 480, 720, 1440];
  private readonly supportedFrequencies = ['every-minutes', 'hourly', 'daily', 'weekly', 'monthly'];

  build(config: Record<string, unknown>): WorkflowScheduleBuildResult {
    const frequency = String(config.frequency || 'daily');
    const minute = Number(config.minute ?? 0);
    const hour = Number(config.hour ?? 9);

    switch (frequency) {
    case 'every-minutes': {
      const raw = config.intervalMinutes ?? 15;
      const interval = Number(raw);
      if (!Number.isSafeInteger(interval) || interval <= 0
        || (interval > 59 && !this.supportedHourlyIntervals.includes(interval))) {
        return {
          cronExpression: null,
          diagnostic: `Invalid schedule intervalMinutes (${ String(raw) }): use a whole number from 1–59, or one of ${ this.supportedHourlyIntervals.join(', ') } (whole-hour intervals that evenly divide a day).`,
        };
      }

      if (interval <= 59) return { cronExpression: `*/${ interval } * * * *`, diagnostic: null };
      if (interval === 1440) return { cronExpression: '0 0 * * *', diagnostic: null };

      return { cronExpression: `0 */${ interval / 60 } * * *`, diagnostic: null };
    }
    case 'hourly': {
      const diagnostic = this.rangeDiagnostic('minute', config.minute ?? 0, 0, 59);
      if (diagnostic) return { cronExpression: null, diagnostic };

      return { cronExpression: `${ minute } * * * *`, diagnostic: null };
    }
    case 'daily': {
      const diagnostic = this.rangeDiagnostic('minute', config.minute ?? 0, 0, 59)
        ?? this.rangeDiagnostic('hour', config.hour ?? 9, 0, 23);
      if (diagnostic) return { cronExpression: null, diagnostic };

      return { cronExpression: `${ minute } ${ hour } * * *`, diagnostic: null };
    }
    case 'weekly': {
      const dayOfWeek = Number(config.dayOfWeek ?? 1);
      const diagnostic = this.rangeDiagnostic('minute', config.minute ?? 0, 0, 59)
        ?? this.rangeDiagnostic('hour', config.hour ?? 9, 0, 23)
        ?? this.rangeDiagnostic('dayOfWeek', config.dayOfWeek ?? 1, 0, 7);
      if (diagnostic) return { cronExpression: null, diagnostic };

      return { cronExpression: `${ minute } ${ hour } * * ${ dayOfWeek }`, diagnostic: null };
    }
    case 'monthly': {
      const dayOfMonth = Number(config.dayOfMonth ?? 1);
      const diagnostic = this.rangeDiagnostic('minute', config.minute ?? 0, 0, 59)
        ?? this.rangeDiagnostic('hour', config.hour ?? 9, 0, 23)
        ?? this.rangeDiagnostic('dayOfMonth', config.dayOfMonth ?? 1, 1, 31);
      if (diagnostic) return { cronExpression: null, diagnostic };

      return { cronExpression: `${ minute } ${ hour } ${ dayOfMonth } * *`, diagnostic: null };
    }
    default:
      return {
        cronExpression: null,
        diagnostic: `Unsupported schedule frequency "${ frequency }"; use ${ this.supportedFrequencies.join(', ') }.`,
      };
    }
  }

  private rangeDiagnostic(field: string, value: unknown, min: number, max: number): string | null {
    const number = Number(value);
    if (Number.isSafeInteger(number) && number >= min && number <= max) return null;

    return `Invalid schedule ${ field } (${ String(value) }): use an integer from ${ min } through ${ max }.`;
  }

  resolveTimezone(config: Record<string, unknown>, defaultTimezone: string): WorkflowScheduleTimezoneResult {
    const frequency = String(config.frequency || 'daily');
    const interval = Number(config.intervalMinutes ?? 15);
    if (frequency === 'every-minutes' && this.supportedHourlyIntervals.includes(interval)) {
      return { timezone: 'UTC', diagnostic: null };
    }

    const configured = String(config.timezone ?? '').trim();
    const timezone = configured || defaultTimezone.trim();
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: timezone });
      return { timezone, diagnostic: null };
    } catch {
      return {
        timezone: null,
        diagnostic: `Invalid schedule timezone "${ timezone }"; set a valid IANA timezone (for example America/Los_Angeles) or leave it empty to use ${ defaultTimezone }.`,
      };
    }
  }
}

export interface WorkflowScheduleJob {
  nextInvocation(): Date | null;
  cancel(): boolean;
}

export interface WorkflowScheduleScheduler {
  scheduleJob(
    spec: { rule: string; tz: string },
    callback: (fireDate: Date) => void | Promise<void>,
  ): WorkflowScheduleJob | null;
}

export interface WorkflowScheduleRegistration {
  cronExpression: string | null;
  timezone: string | null;
  diagnostic: string | null;
  job: WorkflowScheduleJob | null;
}

/** Shared registration path used by the workflow manager and Desktop fallback scheduler. */
export class WorkflowScheduleArmer {
  constructor(
    private readonly scheduler: WorkflowScheduleScheduler,
    private readonly policy: WorkflowSchedulePolicy = new WorkflowSchedulePolicy(),
  ) {}

  arm(
    config: Record<string, unknown>,
    defaultTimezone: string,
    callback: (fireDate: Date) => void | Promise<void>,
  ): WorkflowScheduleRegistration {
    const built = this.policy.build(config);
    if (!built.cronExpression) return { cronExpression: null, timezone: null, diagnostic: built.diagnostic, job: null };

    const resolved = this.policy.resolveTimezone(config, defaultTimezone);
    if (!resolved.timezone) return { cronExpression: null, timezone: null, diagnostic: resolved.diagnostic, job: null };

    const job = this.scheduler.scheduleJob({ rule: built.cronExpression, tz: resolved.timezone }, callback);
    return {
      cronExpression: built.cronExpression,
      timezone: resolved.timezone,
      diagnostic: job ? null : `Could not arm cron "${ built.cronExpression }" in timezone "${ resolved.timezone }".`,
      job,
    };
  }
}

/** Stable persisted key shared by the manager scheduler, local fallback, and catch-up. */
export class WorkflowScheduleSlotKey {
  static registryKey(workflowId: string, nodeId: string): string {
    return JSON.stringify([workflowId, nodeId]);
  }

  constructor(
    private readonly workflowId: string,
    private readonly nodeId: string,
    private readonly scheduledAt: Date,
    private readonly config?: Readonly<Record<string, unknown>>,
  ) {}

  value(): string {
    const interval = Number(this.config?.intervalMinutes ?? 15);
    const isNewExtendedInterval = this.config?.frequency === 'every-minutes'
      && Number.isSafeInteger(interval) && interval > 59;
    const legacyIdsAreUnambiguous = !this.workflowId.includes(':') && !this.nodeId.includes(':');
    if (!isNewExtendedInterval && legacyIdsAreUnambiguous) {
      return `schedule:${ this.workflowId }:${ this.nodeId }:${ this.scheduledAt.toISOString() }`;
    }

    return `schedule:v2:${ encodeURIComponent(this.workflowId) }:${ encodeURIComponent(this.nodeId) }:${ this.scheduledAt.toISOString() }`;
  }
}
