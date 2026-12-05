// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import schedule from 'node-schedule';
import { describe, expect, it } from 'vitest';
import { WorkflowScheduleArmer, WorkflowSchedulePolicy } from '../../../../../../packages/workflow-engine/src/WorkflowSchedule';
import { WorkflowSchedulerService } from '../../../services/WorkflowSchedulerService';

const schedulerPort = {
  scheduleJob: (spec: { rule: string; tz: string }, callback: (fireDate: Date) => void | Promise<void>) => schedule.scheduleJob(spec, callback),
};

describe('shared workflow schedule arming', () => {
  // risk: manager/fallback cadence drift — the exact shared registration used by both schedulers arms extended intervals in UTC.
  it('arms a real four-hour cron job with a UTC-aligned next invocation', () => {
    const armer = new WorkflowScheduleArmer(schedulerPort, new WorkflowSchedulePolicy());
    const registration = armer.arm({ frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' }, 'America/New_York', () => {});
    const next = registration.job?.nextInvocation();

    try {
      expect(registration).toMatchObject({ cronExpression: '0 */4 * * *', timezone: 'UTC', diagnostic: null });
      expect(next).toBeInstanceOf(Date);
      expect(next!.getUTCMinutes()).toBe(0);
      expect(next!.getUTCSeconds()).toBe(0);
      expect(next!.getUTCHours() % 4).toBe(0);
      expect(next!.getTime()).toBeGreaterThan(Date.now());
    } finally {
      registration.job?.cancel();
    }
  });

  // risk: Desktop regression — the actual fallback scheduler must report the next fire from its armed job.
  it('reports the four-hour UTC next fire from Desktop scheduler registration', () => {
    const service = new WorkflowSchedulerService();
    const register = (service as unknown as { registerScheduleNode(workflowId: string, workflowName: string, node: any): boolean }).registerScheduleNode.bind(service);
    try {
      expect(register('synthetic-manager-test', 'Synthetic schedule', {
        id: 'schedule-240',
        data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'every-minutes', intervalMinutes: 240, timezone: 'America/Los_Angeles' } },
      })).toBe(true);
      const [job] = service.getScheduledJobs();
      expect(job).toMatchObject({ cronExpression: '0 */4 * * *', timezone: 'UTC' });
      expect(job.nextInvocation).not.toBeNull();
      expect(new Date(job.nextInvocation!).getUTCHours() % 4).toBe(0);
    } finally {
      service.shutdown();
    }
  });
});
