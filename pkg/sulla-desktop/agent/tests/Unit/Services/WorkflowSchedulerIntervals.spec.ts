// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import parser from 'cron-parser';
import { afterEach, describe, expect, it } from 'vitest';
import { buildCronExpression, WorkflowSchedulerService } from '../../../services/WorkflowSchedulerService';

const scheduler = new WorkflowSchedulerService();

// risk: missed or duplicate workflow dispatch when the manager and Desktop fallback disagree on cadence.
describe('four-hour workflow schedules', () => {
  afterEach(() => scheduler.shutdown());

  it('arms a synthetic Desktop schedule with its existing timezone', () => {
    const register = (scheduler as unknown as {
      registerScheduleNode: (
        workflowId: string,
        workflowName: string,
        node: {
          id: string;
          data: { category: string; subtype: string; label: string; config: Record<string, unknown> };
        },
      ) => boolean;
    }).registerScheduleNode.bind(scheduler);

    expect(register('synthetic-four-hour', 'Synthetic four-hour schedule', {
      id: 'schedule-240',
      data: {
        category: 'trigger',
        subtype: 'schedule',
        label: 'Every four hours',
        config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' },
      },
    })).toBe(true);

    const [armed] = scheduler.getScheduledJobs();
    expect(armed.cronExpression).toBe('0 */4 * * *');
    expect(armed.timezone).toBe('America/Los_Angeles');
    expect(armed.nextInvocation).not.toBeNull();
    const nextFire = new Date(armed.nextInvocation!);
    expect(nextFire.getUTCMinutes()).toBe(0);
    const localHour = Number(new Intl.DateTimeFormat('en-US', { hour: '2-digit', hourCycle: 'h23', timeZone: armed.timezone }).format(nextFire));
    expect(localHour % 4).toBe(0);
  });

  it('does not arm an unsupported synthetic interval', () => {
    const register = (scheduler as unknown as {
      registerScheduleNode: (
        workflowId: string,
        workflowName: string,
        node: {
          id: string;
          data: { category: string; subtype: string; label: string; config: Record<string, unknown> };
        },
      ) => boolean;
    }).registerScheduleNode.bind(scheduler);

    expect(register('synthetic-invalid', 'Synthetic invalid schedule', {
      id: 'schedule-90',
      data: {
        category: 'trigger',
        subtype: 'schedule',
        label: 'Every ninety minutes',
        config: { frequency: 'every-minutes', intervalMinutes: 90 },
      },
    })).toBe(false);
    expect(scheduler.getScheduledJobs()).toEqual([]);
  });

  it('preserves per-path timezone behavior across the spring DST transition', () => {
    const cron = buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 240 })!;
    const timezone = 'America/Los_Angeles';
    const previous = parser.parseExpression(cron, { tz: timezone, currentDate: new Date('2026-03-08T09:00:00.000Z') }).prev().toDate();
    const next = parser.parseExpression(cron, { tz: timezone, currentDate: previous }).next().toDate();

    // Local 00:00 PST to 04:00 PDT is three elapsed hours; the existing timezone rule stays in force.
    expect(next.getTime() - previous.getTime()).toBe(3 * 60 * 60 * 1000);
  });

  it('preserves existing short/calendar cron and timezone behavior and rejects unsupported intervals', () => {
    expect(buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 15 })).toBe('*/15 * * * *');
    expect(buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 59 })).toBe('*/59 * * * *');
    expect(buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 90 })).toBeNull();
    expect(buildCronExpression({ frequency: 'hourly', minute: 7 })).toBe('7 * * * *');
    expect(buildCronExpression({ frequency: 'daily', minute: 7, hour: 9 })).toBe('7 9 * * *');
    expect(buildCronExpression({ frequency: 'weekly', minute: 7, hour: 9, dayOfWeek: 2 })).toBe('7 9 * * 2');
    expect(buildCronExpression({ frequency: 'monthly', minute: 7, hour: 9, dayOfMonth: 3 })).toBe('7 9 3 * *');
    expect(buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 240 })).toBe('0 */4 * * *');
  });
});
