// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The one long interval enabled by the four-hour schedule repair. */
export class FourHourSchedulePolicy {
  private readonly intervalMinutes = 240;
  private readonly cronExpression = '0 */4 * * *';

  cronFor(config: Record<string, unknown>): string | null {
    return this.isFourHourSchedule(config) ? this.cronExpression : null;
  }

  timezoneFor(config: Record<string, unknown>, fallbackTimezone: string): string {
    return this.isFourHourSchedule(config) ? 'UTC' : fallbackTimezone;
  }

  invalidIntervalDiagnostic(config: Record<string, unknown>): string | null {
    if (config.frequency !== 'every-minutes') return null;

    const rawInterval = config.intervalMinutes ?? 15;
    const interval = Number(rawInterval);
    if ((Number.isInteger(interval) && interval >= 1 && interval <= 59) || interval === this.intervalMinutes) return null;

    return `every-minutes intervalMinutes must be a whole number from 1 to 59 or exactly 240; received ${ String(rawInterval) }`;
  }

  private isFourHourSchedule(config: Record<string, unknown>): boolean {
    return config.frequency === 'every-minutes' && Number(config.intervalMinutes ?? 15) === this.intervalMinutes;
  }
}
