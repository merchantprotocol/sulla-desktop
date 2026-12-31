// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';
import { MacLinkPort } from '../../../app/Services/remoteJobs/MacLinkPort';
import { stopAgentJob } from '../../../tools/agents/stop_agent_job';

const fakes = vi.hoisted(() => ({
  jobs:        new Map<string, any>(),
  links:       [] as any[],
  abortScopes: new Map<string, any>(),
  cascade:     vi.fn(async() => 'stopped'),
}));

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../tools/agents/jobRegistry', () => ({
  authorizeJobStop: async() => 'allowed',
  getJob:           async(jobId: string) => fakes.jobs.get(jobId),
  stopJobCascade:   fakes.cascade,
  stopJobTask:      async() => 'stopped',
}));
vi.mock('../../../tools/agents/jobExchange', () => ({ emitSubAgentExchange: async() => {} }));
vi.mock('../../../services/AgentChatTabCloser', () => ({ AgentChatTabCloser: class { closeJob() {} closeTask() {} } }));
vi.mock('../../../database/models/AgentDelegationModel', () => ({ safeFinishDelegationByRef: async() => {} }));
vi.mock('../../../app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  service:        { getJob: async(jobId: string) => fakes.jobs.get(jobId) },
  jobs:           { cascadeJobs: async() => [...fakes.jobs.values()] },
  runtime:        { abortScopes: fakes.abortScopes },
  remoteJobLinks: {
    listForJobs:     async(ids: string[]) => fakes.links.filter(link => ids.includes(link.localJobId)),
    findByLocalTask: async(jobId: string) => fakes.links.find(link => link.localJobId === jobId),
    recordStopSent:  async(jobId: string, _index: number, stopId: string, stopSentAt: string) => {
      Object.assign(fakes.links.find(link => link.localJobId === jobId), { stopId, stopSentAt });
    },
  },
  startRemoteJobs: async() => { throw new Error('synthetic remote-jobs startup failure') },
} }));

const job = (jobId: string, task: object = {}) => fakes.jobs.set(jobId, {
  jobId, status: 'running', parentChannel: 'coding-manager', parentThreadId: 'thread-p',
  tasks: [{ status: 'running', label: jobId, agentId: 'worker', ...task }],
});

beforeEach(() => {
  fakes.jobs.clear();
  fakes.links.length = 0;
  fakes.abortScopes.clear();
  fakes.cascade.mockClear();
});

describe('stopAgentJob caller verification', () => {
  it('fails closed before job lookup when caller context is unavailable', async() => {
    // risk: authorization — missing tool-session metadata must never impersonate the human UI.
    const result = await stopAgentJob('any-job', undefined, 'attempt');
    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('cannot verify caller');
  });
});

describe('stopAgentJob when paired-Mac jobs cannot start', () => {
  // Story: Stop always stops a job on this Mac, whatever state the paired-Mac feature is in
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, stop behaviour
  // Catches: a local agent that cannot be stopped because remote-jobs startup failed
  it('stops a purely local job', async() => {
    job('local-job');

    const result = await stopAgentJob('local-job', { kind: 'human' } as any, 'test');

    expect(result.successBoolean, result.responseString).toBe(true);
    expect(fakes.cascade).toHaveBeenCalledTimes(1);
    expect(result.responseString).not.toContain('Warning');
  });

  // Story: Stopping a parent here also stops the iMac sub-agent nested under it
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, parent-stop cascade
  // Catches: a nested remote child left running on the iMac
  it('still sends the stop for a nested iMac sub-agent', async() => {
    const local = new LoopbackMacLink('mac-local', 'MacBook');
    const imac = new LoopbackMacLink('mac-imac', 'iMac');
    LoopbackMacLink.connect(local, imac);
    MacLinkRegistry.install(local);
    MacLinkPort.register(() => MacLinkRegistry.instance());
    const atImac: any[] = [];
    imac.handle('jobs', async envelope => { atImac.push(envelope) });
    job('local-job');
    job('mirror-job', { remote: { deviceId: 'mac-imac', requestId: 'req-nested' } });
    fakes.links.push({
      localJobId: 'mirror-job', localTaskIndex: 0, role: 'mirror', peerDeviceId: 'mac-imac',
      requestId: 'req-nested', remoteJobId: null, remoteTaskIndex: null, stopId: null,
    });

    const result = await stopAgentJob('local-job', { kind: 'human' } as any, 'test');

    expect(result.successBoolean, result.responseString).toBe(true);
    await vi.waitFor(() => expect(atImac).toHaveLength(1));
    expect(atImac[0]).toMatchObject({ type: 'job.stop', urgent: true, body: { requestId: 'req-nested', mode: 'now' } });
  });
});
