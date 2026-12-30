// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import '../../Support/TestHomeEnv';

import { describe, expect, it, vi } from 'vitest';

import { RemoteJobInboxProcessor } from '../../../app/Services/remoteJobs/RemoteJobInboxProcessor';
import type { RemoteJobInboxRecord } from '../../../app/Services/remoteJobs/RemoteJobInboxRepository';

vi.mock('electron', () => {
  const app = { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false };
  return { default: { app }, app, safeStorage: {} };
});

/** In-memory inbox with the repository's lane rules, so the drain logic is tested on its own. */
class MemoryInbox {
  rows: (RemoteJobInboxRecord & { done?: boolean })[] = [];
  afterRead?: () => void;
  private sequence = 0;

  add(envelopeId: string, type: string, peerDeviceId = 'E'): void {
    this.rows.push({ envelopeId, type, peerDeviceId, sequence: ++this.sequence, body: {}, receivedAt: '', attempts: 0 });
  }

  async nextPerPeer(urgent: boolean, excluded: readonly string[] = []) {
    const heads = new Map<string, RemoteJobInboxRecord>();
    for (const row of this.rows) {
      if (row.done || excluded.includes(row.peerDeviceId) || heads.has(row.peerDeviceId)) continue;
      if (['job.stop', 'job.stopped'].includes(row.type) === urgent) heads.set(row.peerDeviceId, row);
    }
    const result = [...heads.values()];
    if (!urgent) {
      const hook = this.afterRead;
      this.afterRead = undefined;
      hook?.();
    }
    return result;
  }

  async findResultParts() { return [] }
  async markProcessed(id: string) { await this.markProcessedMany([id]) }
  async markProcessedMany(ids: readonly string[]) { for (const row of this.rows) if (ids.includes(row.envelopeId)) row.done = true }
  async markFailed() {}
  async markFailedMany() {}
}

const settle = async() => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)) };

describe('remote job inbox processing', () => {
  // Story: Jonathon can stop a remote agent quickly even while the other Mac is busy with a launch
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC11
  // Catches: a stop waiting behind a slow spawn or result
  it('handles a stop while an earlier normal message is still being worked on', async() => {
    const inbox = new MemoryInbox();
    const processor = new RemoteJobInboxProcessor(inbox);
    const handled: string[] = [];
    let release!: () => void;
    processor.register('job.spawn', () => new Promise<void>(resolve => { release = resolve }));
    processor.register('job.stop', async row => { handled.push(row.envelopeId) });
    inbox.add('spawn', 'job.spawn');
    processor.start();
    await settle();

    inbox.add('stop', 'job.stop');
    processor.wake();
    await settle();

    expect(handled).toEqual(['stop']);
    release();
  });

  // Story: A remote agent's result reaches the parked parent without waiting for more traffic
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC9 and AC10
  // Catches: a message that arrives as the drain is finishing staying unprocessed (lost wakeup)
  it('processes a result that arrives just as the previous drain finds nothing left', async() => {
    const inbox = new MemoryInbox();
    const processor = new RemoteJobInboxProcessor(inbox);
    const handled: string[] = [];
    processor.register('job.result', async row => { handled.push(row.envelopeId) });
    inbox.afterRead = () => {
      inbox.add('result', 'job.result');
      processor.wake();
    };

    processor.start();
    await settle();

    expect(handled).toEqual(['result']);
  });

  // Story: Ten remote agents and a second Mac keep working when one message cannot be handled
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md, acceptance AC8/AC9
  // Catches: one failing message blocking other Macs, or a later one overtaking it on the same Mac
  it('holds order for a Mac with a failing message and still serves other Macs', async() => {
    const inbox = new MemoryInbox();
    const processor = new RemoteJobInboxProcessor(inbox);
    const handled: string[] = [];
    processor.register('job.checkin', async row => {
      if (row.envelopeId === 'bad') throw new Error('synthetic failure');
      handled.push(row.envelopeId);
    });
    inbox.add('bad', 'job.checkin', 'E1');
    inbox.add('after-bad', 'job.checkin', 'E1');
    inbox.add('other', 'job.checkin', 'E2');

    processor.start();
    await settle();

    expect(handled).toEqual(['other']);
  });
});
