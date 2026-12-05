// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import parser from 'cron-parser';
import { describe, expect, it } from 'vitest';
import { WorkflowSchedulePolicy, WorkflowScheduleSlotKey } from '../../../../../../packages/workflow-engine/src/WorkflowSchedule';
import { buildCronExpression } from '../../../services/WorkflowSchedulerService';
import { nextScheduledFire } from '@pkg/main/workflowRunSummaries';

const policy = new WorkflowSchedulePolicy();

function next(cron: string, timezone: string, from: string): Date {
  return parser.parseExpression(cron, { tz: timezone, currentDate: new Date(from) }).next().toDate();
}

describe('WorkflowSchedulePolicy', () => {
  // risk: schedule cadence — the old minute-field limit silently rejected this production interval.
  it('arms a four-hour slot on the next UTC hour boundary and preserves four-hour cadence', () => {
    const built = policy.build({ frequency: 'every-minutes', intervalMinutes: 240 });
    expect(built).toEqual({ cronExpression: '0 */4 * * *', diagnostic: null });
    expect(buildCronExpression({ frequency: 'every-minutes', intervalMinutes: 240 })).toBe(built.cronExpression);

    const first = next(built.cronExpression!, 'UTC', '2026-01-01T00:01:00.000Z');
    const second = next(built.cronExpression!, 'UTC', first.toISOString());
    const third = next(built.cronExpression!, 'UTC', second.toISOString());
    expect([first.toISOString(), second.toISOString(), third.toISOString()]).toEqual([
      '2026-01-01T04:00:00.000Z',
      '2026-01-01T08:00:00.000Z',
      '2026-01-01T12:00:00.000Z',
    ]);
  });

  // risk: schedule cadence — extended intervals must keep elapsed UTC cadence across DST.
  it('keeps extended intervals on UTC boundaries across spring-forward and fall-back', () => {
    const cron = policy.build({ frequency: 'every-minutes', intervalMinutes: 240 }).cronExpression!;
    const timezone = policy.resolveTimezone({ frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' }, 'America/New_York').timezone;
    expect(timezone).toBe('UTC');

    const springForward = next(cron, timezone!, '2026-03-08T07:30:00.000Z');
    const springAfter = next(cron, timezone!, springForward.toISOString());
    const fallBack = next(cron, timezone!, '2026-11-01T07:30:00.000Z');
    const fallAfter = next(cron, timezone!, fallBack.toISOString());
    expect([springForward.toISOString(), springAfter.toISOString()]).toEqual([
      '2026-03-08T08:00:00.000Z',
      '2026-03-08T12:00:00.000Z',
    ]);
    expect([fallBack.toISOString(), fallAfter.toISOString()]).toEqual([
      '2026-11-01T08:00:00.000Z',
      '2026-11-01T12:00:00.000Z',
    ]);
    expect(springAfter.getTime() - springForward.getTime()).toBe(4 * 60 * 60 * 1000);
    expect(fallAfter.getTime() - fallBack.getTime()).toBe(4 * 60 * 60 * 1000);
  });

  // risk: schedule cadence — every supported long interval maps to an exact UTC hour cadence.
  it.each([
    [60, '0 */1 * * *'],
    [120, '0 */2 * * *'],
    [180, '0 */3 * * *'],
    [240, '0 */4 * * *'],
    [360, '0 */6 * * *'],
    [480, '0 */8 * * *'],
    [720, '0 */12 * * *'],
    [1440, '0 0 * * *'],
  ] as const)('uses the supported UTC cron for %i minutes', (intervalMinutes, cronExpression) => {
    const built = policy.build({ frequency: 'every-minutes', intervalMinutes });
    expect(built.cronExpression).toBe(cronExpression);
    expect(policy.resolveTimezone({ frequency: 'every-minutes', intervalMinutes, timezone: 'America/Los_Angeles' }, 'America/New_York').timezone).toBe('UTC');
  });

  // risk: backward compatibility — pre-existing interval and calendar schedules keep their cron semantics.
  it('preserves short intervals and hourly, daily, weekly, and monthly schedules', () => {
    expect(policy.build({ frequency: 'every-minutes', intervalMinutes: 15 }).cronExpression).toBe('*/15 * * * *');
    expect(policy.build({ frequency: 'every-minutes', intervalMinutes: 59 }).cronExpression).toBe('*/59 * * * *');
    expect(policy.build({ frequency: 'hourly', minute: 5 }).cronExpression).toBe('5 * * * *');
    expect(policy.build({ frequency: 'daily', minute: 5, hour: 14 }).cronExpression).toBe('5 14 * * *');
    expect(policy.build({ frequency: 'weekly', minute: 5, hour: 14, dayOfWeek: 2 }).cronExpression).toBe('5 14 * * 2');
    expect(policy.build({ frequency: 'monthly', minute: 5, hour: 14, dayOfMonth: 31 }).cronExpression).toBe('5 14 31 * *');
  });

  // risk: invalid schedule must be visible and fail closed rather than arm or dispatch.
  it.each([0, -1, 59.5, 61, 90, 300, 420, 1441, Number.NaN])('rejects invalid intervalMinutes %s with an actionable diagnostic', intervalMinutes => {
    const result = policy.build({ frequency: 'every-minutes', intervalMinutes });
    expect(result.cronExpression).toBeNull();
    expect(result.diagnostic).toContain('intervalMinutes');
    expect(result.diagnostic).toContain('240');
  });

  // risk: invalid schedule — malformed calendar fields must fail closed with the field named.
  it.each([
    ['minute', { frequency: 'hourly', minute: 60 }],
    ['hour', { frequency: 'daily', hour: 24 }],
    ['dayOfWeek', { frequency: 'weekly', dayOfWeek: 8 }],
    ['dayOfMonth', { frequency: 'monthly', dayOfMonth: 32 }],
  ] as const)('rejects an invalid %s with a field-specific diagnostic', (field, config) => {
    const result = policy.build(config);
    expect(result.cronExpression).toBeNull();
    expect(result.diagnostic).toContain(`Invalid schedule ${ field }`);
  });

  // risk: duplicate dispatch — manager, local refresh, catch-up retry, and ownership transfer use the exact slot key.
  it('generates the same durable trigger key for the same missed slot', () => {
    const scheduledAt = new Date('2026-01-01T04:00:00.000Z');
    const config = { frequency: 'every-minutes', intervalMinutes: 240 };
    const fromManager = new WorkflowScheduleSlotKey('synthetic-240', 'schedule-1', scheduledAt, config).value();
    const fromCatchUpRetry = new WorkflowScheduleSlotKey('synthetic-240', 'schedule-1', new Date(scheduledAt), config).value();
    expect(fromManager).toBe('schedule:v2:synthetic-240:schedule-1:2026-01-01T04:00:00.000Z');
    expect(fromCatchUpRetry).toBe(fromManager);
  });

  // risk: delimiter collision — raw workflow and node IDs cannot alias another slot.
  it('versions delimiter-bearing IDs while preserving legacy keys for pre-existing schedules', () => {
    const scheduledAt = new Date('2026-01-01T04:00:00.000Z');
    const legacy = new WorkflowScheduleSlotKey('workflow-a', 'schedule-1', scheduledAt, { frequency: 'daily' }).value();
    const legacyShort = new WorkflowScheduleSlotKey('workflow-a', 'schedule-15', scheduledAt, { frequency: 'every-minutes', intervalMinutes: 15 }).value();
    const first = new WorkflowScheduleSlotKey('workflow:a', 'node', scheduledAt, { frequency: 'daily' }).value();
    const second = new WorkflowScheduleSlotKey('workflow', 'a:node', scheduledAt, { frequency: 'daily' }).value();

    expect(legacy).toBe('schedule:workflow-a:schedule-1:2026-01-01T04:00:00.000Z');
    expect(legacyShort).toBe('schedule:workflow-a:schedule-15:2026-01-01T04:00:00.000Z');
    expect(first).not.toBe(second);
    expect(first).toContain('schedule:v2:');
    expect(WorkflowScheduleSlotKey.registryKey('workflow:a', 'node')).not.toBe(WorkflowScheduleSlotKey.registryKey('workflow', 'a:node'));
  });

  // risk: backward compatibility — short/calendar schedules keep each scheduler's old default timezone.
  it('keeps explicit and caller-default timezones for short and calendar schedules', () => {
    expect(policy.resolveTimezone({ frequency: 'every-minutes', intervalMinutes: 15 }, 'America/Los_Angeles').timezone).toBe('America/Los_Angeles');
    expect(policy.resolveTimezone({ frequency: 'daily' }, 'UTC').timezone).toBe('UTC');
    expect(policy.resolveTimezone({ frequency: 'daily' }, 'America/Los_Angeles').timezone).toBe('America/Los_Angeles');
    expect(policy.resolveTimezone({ frequency: 'weekly', timezone: 'Asia/Tokyo' }, 'UTC').timezone).toBe('Asia/Tokyo');
    expect(policy.resolveTimezone({ timezone: 'not/a-zone' }, 'UTC')).toMatchObject({ timezone: null });
  });

  // risk: schedule observability — the displayed next run must match the timezone actually armed.
  it('shows long intervals on UTC and preserves the legacy default for a calendar schedule', () => {
    const nodes = [
      { id: 'long', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' } } },
    ];
    expect(nextScheduledFire(nodes, 'America/New_York', new Date('2026-03-08T07:30:00.000Z'))).toBe('2026-03-08T08:00:00.000Z');

    const legacyNodes = [
      { id: 'daily', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'daily', minute: 0, hour: 9 } } },
    ];
    expect(nextScheduledFire(legacyNodes, 'America/Los_Angeles', new Date('2026-03-08T08:30:00.000Z'))).toBe('2026-03-08T16:00:00.000Z');
  });
});
