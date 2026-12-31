// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

// Drives the real parent-side mirror, inbox, processor and abort scope between
// loopback Mac links. Only the durable stores and parent delivery are fakes.

import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';

import { JobWrapUpService } from '../../../app/Services/JobWrapUpService';
import { RemoteJobInbox } from '../../../app/Services/remoteJobs/RemoteJobInbox';
import { RemoteJobInboxProcessor } from '../../../app/Services/remoteJobs/RemoteJobInboxProcessor';
import type { RemoteJobInboxRecord } from '../../../app/Repositories/RemoteJobInboxRepository';
import { RemoteJobMirror } from '../../../app/Services/remoteJobs/RemoteJobMirror';
import { RemoteJobPayloadCodec } from '../../../app/Services/remoteJobs/RemoteJobPayloadCodec';
import { RemoteMirrorAbortScope } from '../../../app/Services/remoteJobs/RemoteMirrorAbortScope';
import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import type { LinkEnvelope } from '../../../../main/macLink/MacLinkContract';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

const settle = async() => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)) };
const AT = '2026-12-30T00:00:00.000Z';

/** The durable inbox rows; they outlive a mirror instance, like the table does. */
class MemoryInbox {
  rows: (RemoteJobInboxRecord & { done?: boolean })[] = [];
  async insert(row: any) {
    if (this.rows.some(r => r.peerDeviceId === row.peerDeviceId && r.envelopeId === row.envelopeId)) return false;
    this.rows.push({ ...row, attempts: 0 });
    return true;
  }

  async nextPerPeer(urgent: boolean, excluded: readonly string[] = []) {
    const heads = new Map<string, RemoteJobInboxRecord>();
    for (const row of this.rows) {
      if (row.done || excluded.includes(row.peerDeviceId) || heads.has(row.peerDeviceId)) continue;
      if (['job.stop', 'job.stopped'].includes(row.type) === urgent) heads.set(row.peerDeviceId, row);
    }
    return [...heads.values()];
  }

  // Same filter and order as the repository: unprocessed parts of one result from one pairing.
  async findResultParts(peer: string, epoch: string, fingerprint: string, pairedAt: number, remoteJobId: string, taskIndex: number, resultHash?: string) {
    return this.rows.filter((row: any) => !row.done && row.type === 'job.result' && row.peerDeviceId === peer && row.peerEpoch === epoch &&
      row.peerKeyFingerprint === fingerprint && row.peerPairedAt === pairedAt && row.body.remoteJobId === remoteJobId &&
      row.body.taskIndex === taskIndex && (!resultHash || row.body.resultHash === resultHash))
      .sort((left: any, right: any) => left.body.part.index - right.body.part.index);
  }

  async markProcessed(id: string) { await this.markProcessedMany([id]) }
  async markProcessedMany(ids: readonly string[]) { for (const row of this.rows) if (ids.includes(row.envelopeId)) row.done = true }
  async markFailed() {}
  async markFailedMany(ids: readonly string[]) {
    const failed = this.rows.filter(row => !row.done && ids.includes(row.envelopeId));
    for (const row of failed) row.attempts++;
    return failed.filter(row => row.attempts >= 5);
  }

  dead: string[] = [];
  async markDeadLetterProcessed(ids: readonly string[]) {
    this.dead.push(...ids);
    await this.markProcessedMany(ids);
  }
}

/** One parked parent on Mac P with one mirrored child running on Mac E. */
function world(accepted = true) {
  const parent = new LoopbackMacLink('P');
  const executor = new LoopbackMacLink('E', 'iMac');
  const other = new LoopbackMacLink('X', 'Other Mac');
  LoopbackMacLink.connect(parent, executor);
  LoopbackMacLink.connect(parent, other);
  const atExecutor: LinkEnvelope[] = [];
  executor.handle('jobs', envelope => { atExecutor.push(envelope) });

  const link: any = {
    localJobId: 'mirror-job', localTaskIndex: 0, role: 'mirror', peerDeviceId: 'E', peerDeviceName: 'iMac',
    requestId: 'req-1', parentThreadId: 'thread-p', linkState: 'direct', lastCheckinAt: null,
    remoteJobId: accepted ? 'job-e' : null, remoteTaskIndex: accepted ? 0 : null,
    stopId: null, stopSentAt: null, stopReceipt: null,
    // The pairing the job was launched under; reports from any other pairing are ignored.
    peerKeyFingerprint: parent.peer('E')!.keyFingerprint, peerPairedAt: parent.peer('E')!.pairedAt, peerEpoch: null,
  };
  const find = (match: boolean) => (match ? { ...link } : undefined);
  const links = {
    findByLocalTask: async(jobId: string, index: number) => find(jobId === link.localJobId && index === 0),
    findByRequest:   async(peer: string, requestId: string) => find(peer === link.peerDeviceId && requestId === link.requestId),
    findByRemoteJob: async(peer: string, jobId: string) => find(peer === link.peerDeviceId && jobId === link.remoteJobId),
    setAccepted:     async(_j: string, _i: number, remoteJobId: string, index: number) => { link.remoteJobId ??= remoteJobId; link.remoteTaskIndex ??= index },
    setLinkState:    async(peer: string, state: string) => { if (peer === link.peerDeviceId) link.linkState = state },
    recordCheckin:   async(_j: string, _i: number, at: string) => { link.lastCheckinAt = at },
    recordStopSent:  async(_j: string, _i: number, stopId: string, stopSentAt: string) => { Object.assign(link, { stopId, stopSentAt, stopReceipt: null }) },
    recordStopReceipt: async(peer: string, _r: string, stopId: string, stopReceipt: unknown) => {
      if (peer === link.peerDeviceId && stopId === link.stopId) link.stopReceipt = stopReceipt;
    },
    listForPeer: async(peer: string) => peer === link.peerDeviceId ? [{ ...link }] : [],
    listMirrors: async() => [{ ...link }],
    bindPeerEpoch:   async(_j: string, _i: number, epoch: string) => { link.peerEpoch ??= epoch; return link.peerEpoch === epoch },
  };

  let job: any = {
    jobId: 'mirror-job', status: 'running', createdAt: 0, parentChannel: 'sulla-desktop', parentThreadId: 'thread-p', results: [],
    tasks: [{ agentId: 'worker', label: 'Remote worker', prompt: 'synthetic brief', status: 'running', runLocation: 'remote', depth: 1,
      // The dispatcher saves the exact spawn it sent, so a restart can resend it unchanged.
      remote: {
        deviceId: 'E', requestId: 'req-1',
        spawnBody: {
          v: 1, requestId: 'req-1',
          parent: { deviceId: 'P', jobId: 'mirror-job', taskIndex: 0, threadId: 'thread-p', depth: 0 },
          task: { taskIndex: 0, prompt: 'synthetic brief' },
        },
      } }],
  };
  const patchTask = (patch: object) => { job = { ...job, tasks: [{ ...job.tasks[0], ...patch }] } };
  const jobs = {
    getJob:        async() => structuredClone(job),
    updateJobTask: async(_j: string, _i: number, patch: object) => { patchTask(patch); return job },
    recordTaskReturn: async(_j: string, _i: number, accept: any) => {
      patchTask({ result: accept.result, summary: accept.summary, status: accept.status, acceptedResult: accept.acceptedResult, returnedAt: 1 });
      return job;
    },
    recordTaskCompletionOnce: async(_j: string, _i: number, completion: unknown) => {
      if (job.tasks[0].completion) return false;
      patchTask({ completion, status: 'error' });
      return true;
    },
    completeJob: async(_j: string, results: unknown[]) => { job = { ...job, status: 'completed', results }; return job },
  };
  const states = {
    mutateJob: async(_id: string, mutate: (current: any) => any) => {
      const next = mutate(structuredClone(job));
      if (next) job = next;
      return next;
    },
    notifyPresentationChange: vi.fn(),
  };
  const delivery = { deliver: vi.fn(async() => true) };
  const receipts = new Set<string>();
  const messaging = {
    appendRemoteCheckin: vi.fn(async(_j: string, _i: number, _p: string, checkinId: string, checkin: any) => {
      if (receipts.has(checkinId)) return null;
      receipts.add(checkinId);
      return { checkinId, ...checkin };
    }),
    messagesForTask:       async() => [],
    markMessagesDelivered: vi.fn(async() => {}),
  };
  const notifier = { notify: vi.fn(async() => {}) };
  const runtime = { abortScopes: new Map<string, any>() };
  const stops = { stopTask: vi.fn(async() => { patchTask({ status: 'stopped' }); return 'stopped' }) };
  const inboxStore = new MemoryInbox();

  const startMirror = async() => {
    const mirror = new RemoteJobMirror({
      link: parent, inbox: new RemoteJobInbox(inboxStore, parent), processor: new RemoteJobInboxProcessor(inboxStore),
      links, jobs, states, messaging, delivery, notifier, runtime, stops,
    } as any);
    await mirror.start();
    await settle();
    return mirror;
  };
  const fromExecutor = async(type: string, body: object, id?: string, from = executor) => {
    await from.send('P', 'jobs.reply', type, { v: 1, ...body }, { ...(id ? { id } : {}), urgent: type === 'job.stopped' });
    await settle();
  };
  const sent = (type: string) => atExecutor.filter(envelope => envelope.type === type);
  return {
    parent, inboxStore, link, links, runtime, delivery, messaging, notifier, stops, startMirror, fromExecutor, sent,
    task: () => job.tasks[0], job: () => job,
  };
}

const result = { remoteJobId: 'job-e', taskIndex: 0, status: 'completed', summary: 'done on the iMac', output: { answer: 42 }, returnedAt: AT };

describe('parent mirror of a job running on another Mac', () => {
  // Story: A result from the iMac wakes the local parked parent like a local child, exactly once
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC10
  // Catches: a resent result waking the parent twice, or the mirror staying "running"
  it('delivers a remote result to the parent once, even when the other Mac sends it again', async() => {
    const w = world();
    await w.startMirror();

    await w.fromExecutor('job.result', result, 'result-1');
    await w.fromExecutor('job.result', result, 'result-1');
    await w.fromExecutor('job.result', result, 'result-1-after-restart');

    expect(w.delivery.deliver).toHaveBeenCalledTimes(1);
    expect(w.job().status).toBe('completed');
    expect(w.task().status).toBe('completed');
    expect(JSON.stringify(w.job().results)).toContain('42');
  });

  // Story: A large result from the iMac that arrives piece by piece still reaches the parent, whole and once
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC10
  // Catches: waiting for later parts being counted as failed attempts, so the result is dead-lettered
  it('completes once from a six-part result that arrives one part at a time', async() => {
    const w = world();
    await w.startMirror();
    const output = { report: 'x'.repeat(1_620_000) };
    const parts = new RemoteJobPayloadCodec().encode('job.result', { ...result, v: 1, output });
    expect(parts).toHaveLength(6);

    for (const [index, part] of parts.entries()) {
      expect(w.delivery.deliver).not.toHaveBeenCalled();
      await w.fromExecutor('job.result', part.body, part.id ?? `part-${ index }`);
    }

    expect(w.inboxStore.dead).toEqual([]);
    expect(w.delivery.deliver).toHaveBeenCalledTimes(1);
    expect(w.job().status).toBe('completed');
    expect(w.task().status).toBe('completed');
    expect((w.task() as any).result.output).toEqual(output);
    expect(w.inboxStore.rows.every(row => row.done)).toBe(true);
  });

  // Story: When the iMac hasn't allowed this Mac, the waiting parent is told why, once
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: a not_granted rejection leaving the parent parked forever, or waking it on every resend
  it('ends the mirror with not_granted and wakes the parent once', async() => {
    const w = world(false);
    await w.startMirror();
    const rejection = { requestId: 'req-1', code: 'not_granted', message: 'This Mac has not been allowed to use that Mac.' };

    await w.fromExecutor('job.rejected', rejection, 'rejected-1');
    await w.fromExecutor('job.rejected', rejection, 'rejected-2');

    expect(w.delivery.deliver).toHaveBeenCalledTimes(1);
    expect(w.task().status).toBe('error');
    expect(JSON.stringify([w.task(), w.job()])).toContain('not_granted');
  });

  // Story: When the iMac withdraws the grant mid-job, the waiting parent is woken once
  // Asked: 2026-12-30 · Source: ACCEPTANCE line 18 (one-way per-peer grant)
  // Catches: the lost notice and a later not_granted refusal each waking the parent
  it('wakes the parent once when the grant is withdrawn and a later command is refused', async() => {
    const w = world();
    await w.startMirror();

    await w.fromExecutor('job.state', {
      remoteJobId: 'job-e', taskIndex: 0, status: 'lost', lifecycleStatus: 'lost', stateReason: 'grant withdrawn', at: AT,
    }, 'lost-1');
    await w.fromExecutor('job.rejected', { requestId: 'req-1', code: 'not_granted', message: 'not allowed' }, 'rejected-late');

    expect(w.delivery.deliver).toHaveBeenCalledTimes(1);
    expect(w.task().status).toBe('lost');
  });

  // Story: Check-ins from the iMac reach the parent here, once each
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC10
  // Catches: check-ins being dropped, or the parent being notified again on a resend
  it('notifies the parent once per remote check-in', async() => {
    const w = world();
    await w.startMirror();
    const checkin = { remoteJobId: 'job-e', taskIndex: 0, checkinId: 'c-1', summary: 'halfway', at: AT };

    await w.fromExecutor('job.checkin', checkin, 'c-1');
    await w.fromExecutor('job.checkin', checkin, 'c-1-resent');

    expect(w.notifier.notify).toHaveBeenCalledTimes(1);
    expect(w.messaging.appendRemoteCheckin.mock.calls[0][4]).toMatchObject({ summary: 'halfway' });
  });

  // Story: Only the Mac running the job can report on it
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: another paired Mac completing or stopping a mirror by guessing its job id
  it('ignores a result and a stop sent by a different Mac', async() => {
    const w = world();
    await w.startMirror();
    const third = new LoopbackMacLink('Y');
    LoopbackMacLink.connect(w.parent, third);

    await w.fromExecutor('job.result', result, 'forged-result', third);
    await w.fromExecutor('job.stopped', { stopId: 's', remoteJobId: 'job-e', receivedAt: AT, stoppedAt: AT, partial: false }, 'forged-stop', third);

    expect(w.delivery.deliver).not.toHaveBeenCalled();
    expect(w.stops.stopTask).not.toHaveBeenCalled();
    expect(w.task().status).toBe('running');
  });

  // Story: A message sent here reaches the remote agent
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9
  // Catches: send_job_message not leaving this Mac, or never being marked delivered
  it('sends a parent message to the executing Mac and marks it delivered', async() => {
    const w = world();
    const mirror = await w.startMirror();

    await mirror.sendMessage('mirror-job', 0, { id: 'm-1', message: 'change course' } as any, 'manager');
    await settle();

    expect(w.sent('job.message').map(e => e.body)).toEqual([expect.objectContaining({ remoteJobId: 'job-e', messageId: 'm-1', text: 'change course' })]);
    expect(w.messaging.markMessagesDelivered).toHaveBeenCalledWith(['m-1'], expect.anything());
  });

  // Story: After a restart here the remote job is re-attached, never started a second time
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: restart recovery launching an accepted job again on the other Mac
  it('syncs an accepted remote job after a restart instead of spawning it again', async() => {
    const w = world(true);
    const first = await w.startMirror();
    first.stop();
    await w.startMirror();

    expect(w.sent('job.spawn')).toHaveLength(0);
    expect(w.sent('job.sync').length).toBeGreaterThan(0);
    expect(w.task().status).toBe('running');
  });

  // Story: A job the iMac lost ends here with an error that wakes the parent once
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: known:false being ignored (parent parked forever) or waking the parent twice
  it('fails a job the executing Mac no longer knows and wakes the parent once', async() => {
    const w = world();
    await w.startMirror();
    const unknown = {
      requestId: 'req-1', remoteJobId: 'job-e', parentDeviceId: 'P', parentJobId: 'mirror-job', parentTaskIndex: 0, known: false,
    };

    await w.fromExecutor('job.sync', unknown, 'unknown-1');
    await w.fromExecutor('job.sync', unknown, 'unknown-2');

    expect(w.task().status).toBe('lost');
    expect(w.job().status).toBe('failed');
    expect(w.job().results[0]).toMatchObject({ status: 'error' });
    expect(w.delivery.deliver).toHaveBeenCalledTimes(1);
  });

  // Story: A launch interrupted by a restart still reaches the iMac, as one job
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: an unaccepted spawn being forgotten, or resent under a new id that would run twice
  it('resends an unaccepted spawn under its original request id', async() => {
    const w = world(false);
    const first = await w.startMirror();
    first.stop();
    await w.startMirror();

    expect(w.sent('job.spawn').map(e => [e.id, (e.body as any).requestId])).toEqual([['req-1', 'req-1']]);
  });

  // Story: Stop reaches the remote job even while the launch has not been accepted, and survives a restart
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: a stop dropped because there is no remote job id yet, or resent after restart as a different stop
  it('sends an urgent stop before the other Mac has accepted, and replays the same stop after a restart', async() => {
    const w = world(false);
    const scope = new RemoteMirrorAbortScope('mirror-job', 0, w.links as any, w.parent);

    scope.abortJob(); // what a parent stop cascade calls for every child job
    await vi.waitFor(() => expect(w.sent('job.stop')).toHaveLength(1));

    const [stop] = w.sent('job.stop');
    expect(stop.urgent).toBe(true);
    expect(stop.body).toMatchObject({ requestId: 'req-1', mode: 'now' });
    expect((stop.body as any).remoteJobId).toBeUndefined();

    await w.startMirror();
    expect(w.sent('job.stop').map(e => e.id)).toEqual([stop.id]);
    expect(w.sent('job.spawn')).toHaveLength(0);
  });

  // Story: The stop receipt from the iMac is recorded and the mirror shows stopped
  // Asked: 2026-12-30 · Source: mockups/mac-to-mac.html frame 5; acceptance AC11
  // Catches: the receipt being lost, or applying it sending a second stop back
  it('records the stop receipt and stops the mirror without echoing a stop', async() => {
    const w = world();
    await w.startMirror();
    w.runtime.abortScopes.get('mirror-job').abortTask(0);
    await vi.waitFor(() => expect(w.sent('job.stop')).toHaveLength(1));

    await w.fromExecutor('job.stopped', {
      stopId: w.link.stopId, remoteJobId: 'job-e', requestId: 'req-1', receivedAt: AT, stoppedAt: AT, partial: true,
    });

    expect(w.link.stopReceipt).toMatchObject({ partial: true, durationMs: expect.any(Number) });
    expect(w.task().status).toBe('stopped');
    expect(w.sent('job.stop')).toHaveLength(1);
  });

  // Story: Unpairing the iMac stops showing its jobs as alive here
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC12
  // Catches: a revoked Mac's job staying "running", or its late result still being accepted
  it('ends the mirror when the other Mac is unpaired', async() => {
    const w = world();
    await w.startMirror();

    w.parent.revoke('E');
    await settle();

    expect(w.task().status).toBe('lost');
    expect(w.task().stateReason).toMatch(/revoked/);
    expect(w.runtime.abortScopes.has('mirror-job')).toBe(false);
  });

  // Story: A wrap-up asked here reaches the remote agent, and it is stopped if it never returns
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 (stop including wrap_up)
  // Catches: the wrap-up never leaving this Mac, or the grace timer never starting for a remote job
  it('delivers a wrap-up to the iMac and stops the job there when the grace period ends', async() => {
    const w = world();
    const mirror = await w.startMirror();
    let expire: (() => void) | undefined;
    const wrapUp = new JobWrapUpService(
      { stopTask: async(_j: string, index: number) => { w.runtime.abortScopes.get('mirror-job').abortTask(index); return 'stopped' } } as any,
      { send: async(input: any) => {
        await input.onQueued({ id: 'wrap-1', taskIndex: 0, threadId: '' });
        await mirror.sendMessage(input.jobId, 0, { id: 'wrap-1', message: input.message } as any, 'manager');
      } },
      { schedule: (_ms, callback) => { expire = callback; return 0 as any }, cancel: () => {} },
    );
    // The provider wires delivery acknowledgements to the wrap-up timer the same way.
    w.messaging.markMessagesDelivered.mockImplementation((async(ids: string[], threadId: string) => wrapUp.messagesConsumed(ids, threadId)) as any);

    await wrapUp.request('mirror-job', [0], { kind: 'human' } as any, 'enough', 120, 'return what you have');
    await settle();

    expect(w.sent('job.message').map(e => (e.body as any).text)).toEqual(['return what you have']);
    expect(w.sent('job.stop')).toHaveLength(0);
    expire!();
    await vi.waitFor(() => expect(w.sent('job.stop')).toHaveLength(1));
  });

  // Story: Stopping a remote agent hands back what it had finished
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC11
  // Catches: the partial output from the iMac being thrown away, or waking the parent as a completed job
  it('keeps the partial result the iMac returns after a stop', async() => {
    const w = world();
    await w.startMirror();
    w.runtime.abortScopes.get('mirror-job').abortTask(0);
    await vi.waitFor(() => expect(w.sent('job.stop')).toHaveLength(1));
    await w.fromExecutor('job.stopped', {
      stopId: w.link.stopId, remoteJobId: 'job-e', requestId: 'req-1', receivedAt: AT, stoppedAt: AT, partial: true,
    });

    await w.fromExecutor('job.result', { ...result, summary: 'got halfway', output: { rows: 7 } }, 'partial-1');

    expect(w.job().results).toEqual([expect.objectContaining({ status: 'stopped', output: 'got halfway', result: { rows: 7 } })]);
    expect(w.task().status).toBe('stopped');
    expect(w.delivery.deliver).not.toHaveBeenCalled();
  });
});
