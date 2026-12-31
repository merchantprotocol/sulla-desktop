// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentJobRemoteLinkRepository } from '../../../app/Services/remoteJobs/AgentJobRemoteLinkRepository';
import { RemoteJobInbox } from '../../../app/Services/remoteJobs/RemoteJobInbox';
import { RemoteJobInboxProcessor } from '../../../app/Services/remoteJobs/RemoteJobInboxProcessor';
import { RemoteJobInboxRepository } from '../../../app/Services/remoteJobs/RemoteJobInboxRepository';
import { LoopbackMacLink } from '../../../../main/macLink/LoopbackMacLink';
import { TestDatabase } from '../../Support/TestDatabase';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

dbDescribe('remote job persistence', () => {
  const database = new TestDatabase();
  // Same contract as PostgresClient.query: resolves to the rows array.
  const client = { query: (sql: string, values?: unknown[]) => database.query(sql, values) as Promise<any[]> };
  const links = new AgentJobRemoteLinkRepository(client);
  const inbox = new RemoteJobInboxRepository(client);

  beforeAll(async() => { await database.initialize() }, 60_000);
  beforeEach(async() => { await database.query('TRUNCATE agent_job_remote_links, remote_job_inbox') });
  afterAll(async() => database.dispose());

  const link = (localTaskIndex: number, localJobId = 'mirror-job') => ({
    localJobId, localTaskIndex, role: 'mirror' as const, peerDeviceId: 'E', peerDeviceName: 'iMac',
    requestId: `${ localJobId }-${ localTaskIndex }`, parentThreadId: 'thread-p',
  });

  // Story: Ten agents on the iMac each stay tied to their own mirror here, across restarts
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8/AC10
  // Catches: links overwriting each other, or an accepted or unaccepted mirror being forgotten
  it('keeps ten parallel remote tasks apart and remembers which were accepted', async() => {
    for (let index = 0; index < 10; index++) await links.create(link(index));
    await links.setAccepted('mirror-job', 3, 'remote-3', 0);
    await links.setAccepted('mirror-job', 3, 'remote-duplicate', 0);

    const reopened = new AgentJobRemoteLinkRepository(client);
    expect(await reopened.listForPeer('E')).toHaveLength(10);
    expect((await reopened.findByRemoteJob('E', 'remote-3'))?.localTaskIndex).toBe(3);
    expect((await reopened.findUnacceptedMirrors()).map(row => row.localTaskIndex).sort()).toEqual([0, 1, 2, 4, 5, 6, 7, 8, 9]);
    expect((await reopened.findByRequest('E', 'mirror-job-7'))?.peerDeviceName).toBe('iMac');
    expect(await reopened.findByRemoteJob('other-mac', 'remote-3')).toBeUndefined();
  });

  // Story: The rail shows the link is down and then the stop receipt from the iMac
  // Asked: 2026-12-30 · Source: mockups/mac-to-mac.html frame 5; acceptance AC10/AC11
  // Catches: link state or receipt not saved, or a receipt for another stop being applied
  it('stores link state and only the matching stop receipt', async() => {
    await links.create(link(0));
    await links.setAccepted('mirror-job', 0, 'remote-0', 0);
    await links.setLinkState('E', 'down');
    await links.recordStopSent('mirror-job', 0, 'stop-1', '2026-12-30T00:00:00.000Z');
    await links.recordStopReceipt('E', 'remote-0', 'stale-stop', { durationMs: 9, partial: false });
    expect((await links.findByLocalTask('mirror-job', 0))?.stopReceipt).toBeNull();

    await links.recordStopReceipt('E', 'remote-0', 'stop-1', { durationMs: 1200, partial: true });

    expect(await links.findByLocalTask('mirror-job', 0)).toMatchObject({
      linkState: 'down', stopReceipt: { durationMs: 1200, partial: true },
    });
  });

  // Story: A result or check-in is delivered exactly once, even after a reconnect or restart
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC10
  // Catches: a redelivered envelope running its handler twice, or a stored one lost on restart
  it('processes a redelivered envelope once and resumes it after a restart', async() => {
    const parent = new LoopbackMacLink('P');
    const executor = new LoopbackMacLink('E');
    LoopbackMacLink.connect(parent, executor);
    const stopped = new RemoteJobInboxProcessor(inbox); // app quits before processing
    const receiver = new RemoteJobInbox(inbox, parent);
    receiver.start(stopped);
    stopped.stop();
    await executor.send('P', 'jobs.reply', 'job.checkin', { v: 1, note: 'synthetic' }, { id: 'envelope-1' });
    await vi.waitFor(async() => expect(await parent.pending('E')).toBe(0));
    await vi.waitFor(async() => expect(await inbox.nextPerPeer(false)).toHaveLength(1));
    receiver.stop();
    // The sender never saw the ack and delivers the same envelope again.
    expect(await inbox.insert({ envelopeId: 'envelope-1', peerDeviceId: 'E',
      peerEpoch: 'epoch', peerKeyFingerprint: 'fp-E', peerPairedAt: 1, sequence: 1, type: 'job.checkin', body: {}, receivedAt: 0 })).toBe(false);

    const handled: string[] = [];
    const restarted = new RemoteJobInboxProcessor(inbox);
    restarted.register('job.checkin', async row => { handled.push(row.envelopeId) });
    restarted.start();
    await vi.waitFor(async() => expect(await inbox.nextPerPeer(false)).toEqual([]));
    restarted.wake();
    await new Promise(resolve => setImmediate(resolve));
    restarted.stop();

    expect(handled).toEqual(['envelope-1']);
  });
});
