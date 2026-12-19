// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { WorkflowScheduleCronBuilder } from '../../../../../../packages/workflow-engine/src/WorkflowScheduleCronBuilder.js';

describe('WorkflowScheduleCronBuilder', () => {
  const builder = new WorkflowScheduleCronBuilder();

  // Story: Jonathon can schedule an approval workflow at an hour-aligned interval so it runs at the intended cadence
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3815
  // Catches: intervals of one hour or longer being rejected or emitted as invalid minute-step cron
  it.each([
    [60, 17, '17 */1 * * *'],
    [120, 17, '17 */2 * * *'],
    [720, 17, '17 */12 * * *'],
    [1440, 17, '17 0 * * *'],
  ])('arms every %i minutes at minute %i as %s', (intervalMinutes, minute, cronExpression) => {
    expect(builder.build({ frequency: 'every-minutes', intervalMinutes, minute })).toEqual({ ok: true, cronExpression });
  });

  // Story: Jonathon gets an explicit failure when a non-hour-aligned interval over 59 minutes cannot be represented in cron
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3815
  // Catches: unsupported intervals silently arming a wrong cron cadence
  it('refuses unsupported minute intervals over 59 minutes with an actionable reason', () => {
    expect(builder.build({ frequency: 'every-minutes', intervalMinutes: 90, minute: 0 })).toEqual({
      ok: false,
      reason: expect.stringContaining('90'),
    });
  });

  // Story: Jonathon can leave schedule frequency blank and still get one daily run rather than an unarmed workflow
  // Asked: 2026-12-14 · Source: scheduled approvals resume brief / PR #3829
  // Catches: an empty persisted frequency being treated as unsupported instead of using the daily default
  it.each([undefined, null, ''])('defaults a %s frequency to daily', (frequency) => {
    expect(builder.build({ frequency, hour: 9, minute: 30 })).toEqual({ ok: true, cronExpression: '30 9 * * *' });
  });
});
