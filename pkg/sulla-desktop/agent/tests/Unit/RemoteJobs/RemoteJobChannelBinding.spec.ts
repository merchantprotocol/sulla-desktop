// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * A remote-job message is only honoured on the link channel whose grant protects it. Synthetic data only.
 */
import '../../Support/TestHomeEnv';

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { RemoteJobExecutor } from '../../../app/Services/remoteJobs/RemoteJobExecutor';
import { RemoteJobInbox } from '../../../app/Services/remoteJobs/RemoteJobInbox';
import { RemoteJobInboxProcessor } from '../../../app/Services/remoteJobs/RemoteJobInboxProcessor';
import { RemoteJobMirror } from '../../../app/Services/remoteJobs/RemoteJobMirror';
import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import { LinkJournal } from '../../../../main/macLink/link/LinkJournal';
import { RealMacLink } from '../../../../main/macLink/link/RealMacLink';
import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, settle, until } from '../MacLink/MacLinkTestKit';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));

const drain = async() => { for (let i = 0; i < 30; i++) await new Promise(resolve => setImmediate(resolve)) };

describe('remote job messages stay on the channel that guards them', () => {
  // Story 10: A Mac that may only give this Mac work cannot push job results or progress into it
  // Asked: 2026-12-31 · Source: Coding Manager brief after the Opus pre-merge review (grant bypass, #4974)
  // Catches: a reply sent on the request channel passing the wrong grant and being stored for the Mirror
  it('drops a result or check-in that arrives on the request channel', async() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-binding-'));
    const routes = MemoryRoute.pair('direct', 'mac', 'imac');
    const boot = async(side: 'mac' | 'imac', peerId: string, grants: { useThisMac: boolean; thisMacCanUse: boolean }) => {
      const journal = new LinkJournal(path.join(root, side, 'link.journal'));
      await journal.initialize();
      const end = side === 'mac' ? 0 : 1;
      routes[1 - end].incarnation = journal.incarnationId;
      const directory = new MemoryPeerDirectory([peerRecord(peerId, { grants })]);
      return new RealMacLink(directory, fakeAuthenticator, () => side, journal, new ManualClock(), [routes[end]]);
    };
    // This Mac lets the iMac use it, and has no permission to use the iMac.
    const mac = await boot('mac', 'imac', { useThisMac: true, thisMacCanUse: false });
    const imac = await boot('imac', 'mac', { useThisMac: false, thisMacCanUse: true });
    const stored: string[] = [];
    const inbox = new RemoteJobInbox({ insert: async(row: any) => { stored.push(row.type); return true } } as any, mac);
    inbox.start({ start: () => {}, wake: () => {} } as any);
    MemoryRoute.up(...routes);
    await settle();

    await imac.send('mac', 'jobs', 'job.result', { v: 1 });
    await imac.send('mac', 'jobs', 'job.checkin', { v: 1 });
    // A real request on the same channel still gets in, and arrives after the two above.
    await imac.send('mac', 'jobs', 'job.spawn', { v: 1 });
    await until(() => stored.includes('job.spawn'), 1_000);

    expect(stored).toEqual(['job.spawn']);

    inbox.stop();
    MemoryRoute.down(...routes);
    await settle();
    await mac.close();
    await imac.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Story 10: Both Macs' sync messages reach the right side when this Mac does both jobs
  // Asked: 2026-12-31 · Source: Coding Manager brief after the Opus pre-merge review (#4974)
  // Catches: the Mirror replacing the Executor's job.sync handler, so the other Mac's probe is never answered
  it('sends a sync probe to the executor and a known:false answer to the mirror', async() => {
    const local = new LoopbackMacLink('P');
    const imac = new LoopbackMacLink('E', 'iMac');
    LoopbackMacLink.connect(local, imac);
    const rows: any[] = [];
    const inbox = {
      insert:      async() => true,
      nextPerPeer: async(urgent: boolean) => urgent ? [] : rows.filter(row => !row.done).slice(0, 1),
      findResultParts:         async() => [],
      markProcessed:           async(id: string) => { for (const row of rows) if (row.envelopeId === id) row.done = true },
      markProcessedMany:       async(ids: string[]) => { for (const row of rows) if (ids.includes(row.envelopeId)) row.done = true },
      markFailedMany:          async() => [],
      markDeadLetterProcessed: async() => {},
    };
    const processor = new RemoteJobInboxProcessor(inbox as any);
    const pairing = { peerEpoch: 'epoch-1', peerKeyFingerprint: local.peer('E')!.keyFingerprint, peerPairedAt: local.peer('E')!.pairedAt };

    // Executor side: this Mac ran a job for the iMac and no longer has it.
    const executorLink = {
      ...pairing, role: 'executor', peerDeviceId: 'E', requestId: 'req-exec', localJobId: 'exec-job', localTaskIndex: 0,
      remoteJobId: 'imac-job', remoteTaskIndex: 0, parentThreadId: 'remote-thread',
    };
    const sender = { sendReply: vi.fn(async(..._args: any[]) => true), send: vi.fn(async() => true) };
    const executor = new RemoteJobExecutor(
      { getJob: async() => undefined } as any, { findByRequest: async() => executorLink } as any,
      { pendingExecutorTasks: async() => [] } as any, {} as any, {} as any, {} as any, sender as any, {} as any,
      Date.now, id => id, () => true, () => true, undefined, undefined, { allowsJobs: () => true },
    );

    // Mirror side: this Mac also has a job running on the iMac.
    const mirrorLink = {
      ...pairing, role: 'mirror', peerDeviceId: 'E', requestId: 'req-mirror', localJobId: 'mirror-job', localTaskIndex: 0,
    };
    const job = { jobId: 'mirror-job', status: 'running', tasks: [{ agentId: 'worker', label: 'Remote worker', status: 'running' }] };
    const recordTaskCompletionOnce = vi.fn(async(..._args: any[]) => false);
    const mirror = new RemoteJobMirror({
      link: local, inbox: new RemoteJobInbox(inbox as any, local), processor,
      links: { listMirrors: async() => [], findByRequest: async() => mirrorLink },
      jobs:  { getJob: async() => job, recordTaskCompletionOnce },
    } as any);

    executor.start(processor);
    await mirror.start();
    const add = (envelopeId: string, body: object) => {
      rows.push({ ...pairing, envelopeId, type: 'job.sync', peerDeviceId: 'E', sequence: rows.length + 1, body, receivedAt: 0, attempts: 0 });
      processor.wake();
    };

    add('probe', { v: 1, requestId: 'req-exec', remoteJobId: 'exec-job', parentDeviceId: 'E', parentJobId: 'imac-job', parentTaskIndex: 0 });
    await drain();

    expect(sender.sendReply).toHaveBeenCalledTimes(1);
    expect(sender.sendReply.mock.calls[0][1]).toBe('job.sync');
    expect(sender.sendReply.mock.calls[0][2]).toMatchObject({ requestId: 'req-exec', known: false });
    expect(recordTaskCompletionOnce).not.toHaveBeenCalled();

    add('answer', { v: 1, requestId: 'req-mirror', remoteJobId: 'imac-job-2', parentDeviceId: 'P', parentJobId: 'mirror-job', parentTaskIndex: 0, known: false });
    await drain();

    expect(recordTaskCompletionOnce).toHaveBeenCalledTimes(1);
    expect(sender.sendReply).toHaveBeenCalledTimes(1);

    executor.stop();
    mirror.stop();
  });
});
