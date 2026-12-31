// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { AgentJobRemoteLinkReader, type AgentRemotePeerReader } from '../../../app/Repositories/AgentJobRemoteLinkReader';
import type { AgentStateService } from '../../../app/Services/AgentStateService';
import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const job = (jobId: string): AgentJob => ({
  jobId, status: 'running', createdAt: Date.now(), finishedAt: null, taskCount: 1, results: [],
  tasks: [{ agentId: 'worker', label: jobId, prompt: 'work', status: 'running' }],
});

const link = (extra: Record<string, unknown> = {}) => ({
  local_job_id: 'mirror', local_task_index: 0, peer_device_id: 'dev-imac', peer_device_name: 'iMac',
  link_state: 'direct', stop_sent_at: null, stop_receipt: null, ...extra,
});

/** Same contract as PostgresClient.query: resolves to the rows array. */
function project(rows: unknown[], peers?: AgentRemotePeerReader, query?: () => Promise<any[]>) {
  const states = { jobsForProjection: async() => [job('mirror'), job('local')], version: 1, isLive: () => true } as unknown as AgentStateService;
  const reader = new AgentJobRemoteLinkReader({ query: query ?? (async() => rows as any[]) } as any, peers);
  return new AgentStateProjector(
    states, { latest: async() => null }, Date.now, {}, undefined, undefined, 0, undefined, undefined, reader,
  ).snapshot();
}

// Story: the rail shows which jobs run on the iMac, whether the link is down, and the stop receipt
// Asked: 2026-12-30 · Source: Feature Brief mac-to-mac, mockup frame 5
// Catches: a mirrored job shown as local, a dead link shown as connected, or a lost stop receipt
describe('rail state for jobs running on a paired Mac', () => {
  it('labels only the mirrored job with its device', async() => {
    const { rows } = await project([link()]);
    expect(rows.find(row => row.jobId === 'mirror')).toMatchObject({ device: { name: 'iMac' }, linkState: 'direct' });
    expect(rows.find(row => row.jobId === 'local')!.device).toBeUndefined();
  });

  it('reports the link as down when the peer is offline, and keeps the job running', async() => {
    const { rows } = await project([link()], { peer: () => ({ route: 'offline' }) });
    expect(rows.find(row => row.jobId === 'mirror')).toMatchObject({ linkState: 'down', state: expect.not.stringMatching(/lost|failed|stopped|done/) });
  });

  it('shows a sent stop as pending until the iMac answers, then carries its receipt', async() => {
    const sent = await project([link({ stop_sent_at: new Date() })]);
    expect(sent.rows.find(row => row.jobId === 'mirror')).toMatchObject({ stopPending: true });

    const answered = await project([link({ stop_sent_at: new Date(), stop_receipt: { durationMs: 1400, partial: true } })]);
    const row = answered.rows.find(item => item.jobId === 'mirror')!;
    expect(row.stopReceipt).toEqual({ durationMs: 1400, partial: true });
    expect(row.stopPending).toBeFalsy();
  });

  it('still shows the local agents if the remote link lookup fails', async() => {
    const { rows } = await project([], undefined, async() => { throw new Error('relation does not exist') });
    expect(rows.map(row => row.jobId).sort()).toEqual(['local', 'mirror']);
  });
});
