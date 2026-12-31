// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Drives the real spawn_agent and list_paired_macs tools, device directory, dispatcher
// and abort scope over loopback Mac links. Only the durable stores are fakes.

import '../../Support/TestHomeEnv';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import type { LinkEnvelope } from '../../../../main/macLink/MacLinkContract';
import { MacLinkRegistry } from '../../../../main/macLink/MacLinkRegistry';
import { MacLinkPort } from '../../../app/Services/remoteJobs/MacLinkPort';

import { agentToolManifests } from '@pkg/agent/tools/agents/manifests';
import { ListPairedMacsWorker } from '@pkg/agent/tools/agents/list_paired_macs';
import { SpawnAgentWorker } from '@pkg/agent/tools/agents/spawn_agent';
import { ToolRegistry } from '@pkg/agent/tools/registry';
import { RemoteDeviceDirectory } from '@pkg/agent/app/Services/remoteJobs/RemoteDeviceDirectory';
import { RemoteSpawnDispatcher } from '@pkg/agent/app/Services/remoteJobs/RemoteSpawnDispatcher';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';

const abortScopes = vi.hoisted(() => new Map<string, any>());

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: async() => null } }));
vi.mock('@pkg/agent/services/AgentLaunchPauseService', () => ({ agentLaunchPauseService: { isPaused: () => Promise.resolve(false) } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({ agentJobProvider: {
  service:             new Proxy({}, { get: () => async() => 0 }),
  states:              { onJobChange: () => () => undefined },
  workSleepPrevention: { taskRunnerStarted: vi.fn(), taskRunnerEnded: vi.fn() },
  startRemoteJobs:     async() => {},
  runtime:             { abortScopes },
} }));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: {} }));

/** This Mac ("MacBook") paired with an iMac; spawn envelopes are recorded where they land. */
function world() {
  const local = new LoopbackMacLink('mac-local', 'MacBook');
  const imac = new LoopbackMacLink('mac-imac', 'iMac');
  LoopbackMacLink.connect(local, imac);
  MacLinkRegistry.install(local);
  MacLinkPort.register(() => MacLinkRegistry.instance());
  const atImac: LinkEnvelope<any>[] = [];
  imac.handle('jobs', envelope => { atImac.push(envelope) });

  const jobs: any[] = [];
  const rows: any[] = [];
  const links = {
    create:          async(row: any) => { rows.push({ ...row, remoteJobId: null, remoteTaskIndex: null, stopId: null }) },
    findByLocalTask: async(jobId: string, index: number) => rows.find(row => row.localJobId === jobId && row.localTaskIndex === index),
    recordStopSent:  async(jobId: string, _i: number, stopId: string, stopSentAt: string) => {
      Object.assign(rows.find(row => row.localJobId === jobId), { stopId, stopSentAt });
    },
  };
  const createJob = async(tasks: any[], parentChannel: string, parentThreadId?: string) => {
    const job = { jobId: `mirror-${ jobs.length + 1 }`, status: 'running', tasks, parentChannel, parentThreadId, results: [] };
    jobs.push(job);
    return job as any;
  };

  vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
  const worker = new SpawnAgentWorker(); worker.name = 'spawn_agent';
  worker.setState({ metadata: { subAgentDepth: 0, wsChannel: 'coding-manager', threadId: 'thread-p' } } as any);
  worker.schemaDef = agentToolManifests.find(m => m.name === 'spawn_agent')!.schemaDef!;
  (worker as any).remoteSpawns = new RemoteSpawnDispatcher({
    devices: new RemoteDeviceDirectory(local),
    links:   links as any,
    jobs:    {
      createJob,
      getJob:        async(jobId: string) => jobs.find(job => job.jobId === jobId),
      updateJobTask: async(jobId: string, index: number, patch: object) => {
        Object.assign(jobs.find(job => job.jobId === jobId).tasks[index], patch);
      },
    } as any,
    runtime:         { abortScopes },
    delivery:        { deliver: async() => {} } as any,
    startRemoteJobs: async() => {},
    link:            local,
  });
  const launchedHere = vi.spyOn(worker as any, 'launchHidden').mockResolvedValue({ successBoolean: true, responseString: 'local', result: {} });
  const sent = (type: string) => atImac.filter(envelope => envelope.type === type);

  return { local, imac, worker, jobs, rows, sent, launchedHere };
}

beforeEach(() => abortScopes.clear());
afterEach(() => vi.restoreAllMocks());

describe('spawn_agent on a paired Mac', () => {
  // Story: Jonathon's agent launches a sub-agent on the iMac, naming it "iMac" or by device id
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8
  // Catches: the job running on this Mac instead, the brief not arriving, or the mirror not saying which Mac runs it
  it.each(['imac', 'mac-imac'])('sends the job to the iMac and mirrors it here when the target is %s', async(targetDevice) => {
    const w = world();

    const response: any = await w.worker.call({ tasks: [{ prompt: 'synthetic brief', label: 'Remote worker', targetDevice }] });

    expect(response.success, JSON.stringify(response)).toBe(true);
    expect(w.launchedHere).not.toHaveBeenCalled();
    expect(w.sent('job.spawn').map(e => e.body.task)).toEqual([expect.objectContaining({ prompt: 'synthetic brief', label: 'Remote worker' })]);
    expect(w.jobs).toHaveLength(1);
    expect(w.jobs[0].parentThreadId).toBe('thread-p');
    expect(w.rows).toEqual([expect.objectContaining({ role: 'mirror', peerDeviceId: 'mac-imac', peerDeviceName: 'iMac' })]);
    expect(JSON.stringify(response)).toContain(w.jobs[0].jobId);
  });

  // Story: Only paired, non-revoked Macs can be given work
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: a job sent to a revoked or unknown Mac, or quietly run on this Mac instead
  it.each(['mac-imac', 'iMac', 'somebody-else'])('refuses the unpaired target %s and launches nothing anywhere', async(targetDevice) => {
    const w = world();
    w.local.revoke('mac-imac');

    const response: any = await w.worker.call({ tasks: [{ prompt: 'synthetic brief', targetDevice }] });

    expect(response.success).toBe(false);
    expect(w.sent('job.spawn')).toHaveLength(0);
    expect(w.jobs).toHaveLength(0);
    expect(w.launchedHere).not.toHaveBeenCalled();
  });

  // Story: Ten agents run on the iMac at once, and stopping the parent stops every one of them
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, parent-stop and parallel children
  // Catches: remote children sharing an id, or one left running on the iMac after the parent is stopped
  it('launches ten parallel remote children and stops all ten when the parent is stopped', async() => {
    const w = world();
    const tasks = Array.from({ length: 10 }, (_, i) => ({ prompt: `synthetic brief ${ i }`, targetDevice: 'iMac' }));

    const response: any = await w.worker.call({ tasks });

    expect(response.success, JSON.stringify(response)).toBe(true);
    const spawns = w.sent('job.spawn');
    expect(new Set(spawns.map(e => e.body.requestId)).size).toBe(10);
    expect(new Set(w.jobs.map(job => job.jobId)).size).toBe(10);

    // Count at the sender: the stand-in link can strand envelopes that are sent at the same moment.
    const sends = vi.spyOn(w.local, 'send');
    const stops = () => sends.mock.calls.filter(call => call[2] === 'job.stop');

    // What the parent's stop cascade calls on each child job.
    for (const job of w.jobs) abortScopes.get(job.jobId).abortJob();

    await vi.waitFor(() => expect(stops()).toHaveLength(10));
    expect(stops().every(call => call[0] === 'mac-imac' && call[4]?.urgent)).toBe(true);
    expect(stops().map(call => (call[3] as any).requestId).sort()).toEqual(spawns.map(e => e.body.requestId).sort());
  });
});

describe('spawn_agent refusals for a paired Mac', () => {
  // Story: A sub-agent on the iMac always has a parent thread to report back to
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC10
  // Catches: a job started on the iMac whose state and result have nowhere to go
  it('refuses a remote target when there is no parent thread, and says why', async() => {
    const w = world();
    w.worker.setState({ metadata: { subAgentDepth: 0, wsChannel: 'coding-manager' } } as any);

    const response: any = await w.worker.call({ tasks: [{ prompt: 'synthetic brief', targetDevice: 'iMac' }] });

    expect(response.success).toBe(false);
    expect(JSON.stringify(response)).toContain('parent threadId');
    expect(w.sent('job.spawn')).toHaveLength(0);
    expect(w.jobs).toHaveLength(0);
    expect(w.launchedHere).not.toHaveBeenCalled();
  });

  // Story: Waiting for a result (async:false) is never silently turned into fire-and-forget
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9
  // Catches: a caller that expects the answer inline getting an early success with no result
  it('refuses async:false with a remote target and launches nothing', async() => {
    const w = world();

    const response: any = await w.worker.call({ async: false, tasks: [{ prompt: 'synthetic brief', targetDevice: 'iMac' }] });

    expect(response.success).toBe(false);
    expect(JSON.stringify(response)).toContain('async:false');
    expect(w.sent('job.spawn')).toHaveLength(0);
    expect(w.jobs).toHaveLength(0);
    expect(w.launchedHere).not.toHaveBeenCalled();
  });
});

describe('agents/list_paired_macs', () => {
  // Story: An agent can see which Macs it may target, without seeing pairing keys or tailnet identity
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, device targeting; acceptance AC13
  // Catches: the iMac missing, a revoked Mac still offered, or key and login details reaching a transcript
  it('lists this Mac and paired Macs only, with no key or login details', async() => {
    const w = world();
    const old = new LoopbackMacLink('mac-old', 'Old Mac');
    LoopbackMacLink.connect(w.local, old);
    w.local.revoke('mac-old');

    const response: any = await (new ListPairedMacsWorker(new RemoteDeviceDirectory(w.local, () => 'MacBook')) as any)._validatedCall({});

    expect(response.result.devices.map((d: any) => [d.deviceId, d.name, d.self])).toEqual([
      ['mac-local', 'MacBook', true], ['mac-imac', 'iMac', false],
    ]);
    expect(response.responseString).not.toMatch(/fp-mac|owner@example\.com|fingerprint|tailnet/i);
  });

  // Story: Existing agents that call agents/list_paired_macs keep working after the rename to list_paired_devices
  // Asked: 2026-12-31 · Source: ACCEPTANCE-mac-to-mac.md, G1 (device-neutral wording)
  // Catches: the old tool name returning a different (or empty) device list than the new one
  it('returns the same devices from agents/list_paired_devices and the older agents/list_paired_macs', async() => {
    // risk: data accuracy — an alias drifting or unregistered would send remote work to the wrong device or fail.
    vi.spyOn(Date, 'now').mockReturnValue(1_798_750_000_000);
    world();
    const registry = new ToolRegistry();
    registry.registerManifests(agentToolManifests.filter(m => m.name === 'list_paired_devices' || m.name === 'list_paired_macs'));

    const viaDevices: any = await (await registry.getTool('list_paired_devices'))._validatedCall({});
    const viaMacs: any = await (await registry.getTool('list_paired_macs'))._validatedCall({});

    expect(viaDevices.successBoolean).toBe(true);
    expect(viaDevices.result.devices.map((d: any) => d.deviceId)).toEqual(['mac-local', 'mac-imac']);
    expect(viaMacs).toEqual(viaDevices);
  });
});
