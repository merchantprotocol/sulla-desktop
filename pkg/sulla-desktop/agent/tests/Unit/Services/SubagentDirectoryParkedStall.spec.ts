// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';
import { describe, expect, it } from 'vitest';
import { AgentTeamRollupProjector } from '../../../app/Services/AgentTeamRollupProjector';
import type { FleetJobView, FleetTaskView } from '../../../app/Services/AgentFleetTypes';
import { SubagentDirectoryBuilder } from '../../../services/SubagentDirectory';

const now = Date.parse('2026-12-28T12:00:00.000Z');
const quietFor = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

function parkedTask(extra: Partial<FleetTaskView>): FleetTaskView {
  return {
    taskIndex: 0, agentId: 'manager', label: 'manager', status: 'parked', state: 'parked', returned: false,
    startedAt: quietFor(120), finishedAt: null, returnedAt: null, completionDeliveredAt: null,
    lastActivityAt: quietFor(20), threadId: 'manager-thread', parentJobId: null, parentTaskIndex: null,
    rootThreadId: 'root', latestCheckin: null, ...extra,
  } as FleetTaskView;
}

async function directoryFor(task: FleetTaskView): Promise<string> {
  const job: FleetJobView = {
    jobId: 'job-1', status: 'parked', createdAt: quietFor(120), finishedAt: null, parentThreadId: 'root',
    parentJobId: null, parentTaskIndex: null, rootThreadId: 'root', waitingOnChildren: 3, tasks: [task],
  } as FleetJobView;
  const fleet = { list: async() => [job] };
  return new SubagentDirectoryBuilder(fleet as any, new AgentTeamRollupProjector(() => now), () => now).build('root');
}

describe('a parked manager that is legitimately waiting is not reported as stalled', () => {
  // Story: Jonathon is not shown a false "stalled" warning for a manager that is parked waiting on live children or its own wake timer
  // Asked: 2026-12-28 · Source: PO chat "platform bugs I hit repeatedly" (bug 1, PR #4707)
  // Catches: the 15-minute quiet rule flagging a parked task that still has running descendants
  it('is not stalled after 20 quiet minutes while descendants are still running', async() => {
    const output = await directoryFor(parkedTask({ descendantsRunning: 2 }));
    expect(output).not.toContain('stalled');
  });

  // Catches: a parked task with a future agents/wait timer being flagged
  it('is not stalled after 20 quiet minutes while its own wake timer is in the future', async() => {
    const output = await directoryFor(parkedTask({ wakeAt: new Date(now + 10 * 60_000).toISOString() } as Partial<FleetTaskView>));
    expect(output).not.toContain('stalled');
  });

  // Catches: the fix over-reaching so a parked task with nothing to wake it is never flagged (a real hang goes unnoticed)
  it('is still stalled when parked with no running descendants and no future timer', async() => {
    const noWake = await directoryFor(parkedTask({ descendantsRunning: 0 }));
    expect(noWake).toContain('stalled');
    const expiredTimer = await directoryFor(parkedTask({ wakeAt: new Date(now - 60_000).toISOString() } as Partial<FleetTaskView>));
    expect(expiredTimer).toContain('stalled');
  });
});
