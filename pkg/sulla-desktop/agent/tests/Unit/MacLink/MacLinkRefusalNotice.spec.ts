// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Remote sub-agents over the real Mac-to-Mac link: a Mac that has withdrawn (or never gave) access can
 * still tell the asking Mac "no" or "stopped". Synthetic data only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RemoteJobEnvelopeSender } from '@pkg/agent/app/Services/remoteJobs/RemoteJobEnvelopeSender';
import type { LinkEnvelope } from '@pkg/main/macLink/MacLinkContract';
import { LinkJournal } from '@pkg/main/macLink/link/LinkJournal';
import { RealMacLink } from '@pkg/main/macLink/link/RealMacLink';

import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, settle, until } from './MacLinkTestKit';

describe('a Mac refusing a remote job it has not allowed', () => {
  let root: string;
  let routes: ReturnType<typeof MemoryRoute.pair>;
  let requester: RealMacLink;
  let host: RealMacLink;
  const got: string[] = [];

  /** The requester still believes it may use the host; the host has access switched off. */
  beforeEach(async() => {
    got.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-refusal-'));
    routes = MemoryRoute.pair('direct', 'mac', 'imac');
    const boot = async(side: 'mac' | 'imac', peerId: string, thisMacCanUse: boolean) => {
      const journal = new LinkJournal(path.join(root, side, 'link.journal'));
      await journal.initialize();
      const end = side === 'mac' ? 0 : 1;
      routes[1 - end].incarnation = journal.incarnationId;
      const directory = new MemoryPeerDirectory([peerRecord(peerId, { grants: { useThisMac: false, thisMacCanUse } })]);
      return new RealMacLink(directory, fakeAuthenticator, () => side, journal, new ManualClock(), [routes[end]]);
    };
    requester = await boot('mac', 'imac', true);
    host = await boot('imac', 'mac', false);
    requester.handle('jobs.reply', (envelope: LinkEnvelope) => { got.push(envelope.type) });
    MemoryRoute.up(...routes);
    await settle();
  });
  afterEach(async() => {
    MemoryRoute.down(...routes);
    await settle();
    await requester.close();
    await host.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Story 9: The Mac that asked is told when the other Mac refuses or stops its sub-agent
  // Asked: 2026-12-30 · Source: Coding Manager brief on the Epic A/B merge (refusal and stop notices with the grant off)
  // Catches: the notice being refused by the sender's own grant check, leaving the asking Mac waiting forever
  it('delivers the not_granted rejection and the stopped notice', async() => {
    const sender = new RemoteJobEnvelopeSender(() => host);
    const at = new Date(1_000_000).toISOString();

    // The ordinary reply path keeps its grant check; only the terminal notice path skips it.
    await expect(sender.sendReply('mac', 'job.rejected', { v: 1, requestId: 'req-1', code: 'not_granted', message: 'not allowed' }, { id: 'plain-1' }))
      .rejects.toThrow('not granted');

    await sender.sendTerminalNotice('mac', 'job.rejected', { v: 1, requestId: 'req-1', code: 'not_granted', message: 'not allowed' }, { id: 'rejected-1' });
    await sender.sendTerminalNotice('mac', 'job.stopped',
      { v: 1, stopId: 'stop-1', requestId: 'req-2', remoteJobId: 'job-2', taskIndex: 0, receivedAt: at, stoppedAt: at, partial: false },
      { id: 'stopped-1', urgent: true });

    await until(() => got.length >= 2, 1_000);
    expect([...got].sort()).toEqual(['job.rejected', 'job.stopped']);
  });

  // Story 9: The notice path does not let anything else through
  // Asked: 2026-12-30 · Source: Coding Manager brief on the Epic A/B merge (other reply types stay refused)
  // Catches: the fix opening the reply channel to results, progress or state from a Mac with access off
  it('still refuses every other reply type', async() => {
    for (const type of ['job.accepted', 'job.state', 'job.checkin', 'job.result', 'job.sync']) {
      await expect(host.send('mac', 'jobs.reply', type, { v: 1, requestId: 'req-1' }, { id: type })).rejects.toMatchObject({ code: 'not_granted' });
    }
    await settle();
    expect(got).toEqual([]);
  });

  // Story 9: Marking something as a terminal notice does not get chat or other job data past a withdrawn grant
  // Asked: 2026-12-30 · Source: Coding Manager brief on #4971 (only job.rejected / job.stopped on jobs.reply skip the grant)
  // Catches: the notice flag being honoured on any channel or type, leaking replies from a Mac with access off
  it('refuses a chat reply or a job result even when marked as a terminal notice', async() => {
    requester.handle('chat.reply', (envelope: LinkEnvelope) => { got.push(envelope.type) });
    await expect(host.send('mac', 'chat.reply', 'job.rejected', { v: 1 }, { id: 'chat-1', notice: 'terminal' }))
      .rejects.toThrow('Terminal notices are restricted');
    await expect(host.send('mac', 'jobs.reply', 'job.result', { v: 1 }, { id: 'result-1', notice: 'terminal' }))
      .rejects.toThrow('Terminal notices are restricted');
    await settle();
    expect(got).toEqual([]);
  });
});
