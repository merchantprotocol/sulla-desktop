// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The real Mac-to-Mac link (Epic A): two RealMacLinks with real on-disk journals, joined by in-memory
 * direct and Cloud routes, on a manual clock. Synthetic data only.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { LinkEnvelope, MacLinkEvent } from '@pkg/main/macLink/MacLinkContract';
import { LinkJournal } from '@pkg/main/macLink/link/LinkJournal';
import { RealMacLink } from '@pkg/main/macLink/link/RealMacLink';

import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, settle, until } from './MacLinkTestKit';

class Pair {
  readonly root = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-link-'));
  readonly clock = new ManualClock();
  readonly direct = MemoryRoute.pair('direct', 'mac', 'imac');
  readonly cloud = MemoryRoute.pair('cloud', 'mac', 'imac');
  readonly directories = {
    mac:  new MemoryPeerDirectory([peerRecord('imac')]),
    imac: new MemoryPeerDirectory([peerRecord('mac')]),
  };

  readonly events: MacLinkEvent[] = [];
  readonly got: string[] = [];
  mac!: RealMacLink;
  imac!: RealMacLink;

  journalPath(side: 'mac' | 'imac'): string { return path.join(this.root, side, 'link.journal') }

  async boot(side: 'mac' | 'imac'): Promise<void> {
    const journal = new LinkJournal(this.journalPath(side));
    await journal.initialize();
    const end = side === 'mac' ? 0 : 1;
    this.direct[1 - end].incarnation = journal.incarnationId;
    this.cloud[1 - end].incarnation = journal.incarnationId;
    const link = new RealMacLink(this.directories[side], fakeAuthenticator, () => side, journal, this.clock, [this.direct[end], this.cloud[end]]);
    this[side] = link;
    if (side === 'mac') link.on(event => this.events.push(event));
    else link.handle('chat', (envelope: LinkEnvelope) => { this.got.push(envelope.id) });
  }

  send(id: string, options: Record<string, unknown> = {}) {
    return this.mac.send('imac', 'chat', 'm', { id }, { id, ...options });
  }

  async close(): Promise<void> {
    MemoryRoute.down(...this.direct);
    MemoryRoute.down(...this.cloud);
    await settle();
    await this.mac.close();
    await this.imac.close();
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}

describe('Mac-to-Mac real link', () => {
  let pair: Pair;
  beforeEach(async() => {
    pair = new Pair();
    await pair.boot('mac');
    await pair.boot('imac');
  });
  afterEach(() => pair.close());

  // Story 3: Messages arrive once each, in the order sent, and Stop does not wait behind them
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5 and AC7
  // Catches: reordering, duplicates, or an urgent Stop queued behind a slow message
  it('delivers in order exactly once, and an urgent envelope overtakes a busy lane', async() => {
    pair.imac.handle('jobs', () => undefined);
    MemoryRoute.up(...pair.direct);
    for (const id of ['a', 'b', 'c']) await pair.send(id);
    await pair.send('b');
    await until(() => pair.got.length >= 3);
    await settle();
    expect(pair.got).toEqual(['a', 'b', 'c']);

    const seen: string[] = [];
    let release!: () => void;
    const busy = new Promise<void>(resolve => { release = resolve });
    pair.mac.handle('chat', async(envelope: LinkEnvelope) => { seen.push(envelope.id); if (!envelope.urgent) await busy });
    await pair.imac.send('mac', 'chat', 'm', {}, { id: 'slow' });
    await pair.imac.send('mac', 'chat', 'stop', {}, { id: 'stop', urgent: true });
    await until(() => seen.includes('stop'));
    release();
    expect(seen).toEqual(['slow', 'stop']);
  });

  // Story 3: A sent message survives an app restart on the sending Mac and is stored before the receiver acknowledges
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5
  // Catches: an in-memory outbox, or an ack sent before the message is on the receiver's disk
  it('keeps unsent messages across a sender restart and journals them before acknowledging', async() => {
    await pair.send('a');
    await pair.mac.close();
    await pair.boot('mac');
    expect(await pair.mac.pending('imac', 'chat')).toBe(1);

    let onDiskAtAck: boolean | undefined;
    pair.direct[1].onSend = frame => {
      if (frame.kind === 'ack') onDiskAtAck ??= fs.readFileSync(pair.journalPath('imac'), 'utf8').includes('"a"');
    };
    MemoryRoute.up(...pair.direct);
    await until(() => pair.got.length === 1 && onDiskAtAck !== undefined);
    expect(onDiskAtAck).toBe(true);
  });

  // Story 3: A message already handled on the iMac is not handled again after it restarts
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5
  // Catches: dedupe kept only in memory, so a resend after restart runs a message twice
  it('does not handle a resent message again after the receiver restarts', async() => {
    pair.direct[1].lose = frame => frame.kind === 'ack' || frame.kind === 'done';
    MemoryRoute.up(...pair.direct);
    await pair.send('a');
    await until(() => pair.got.length === 1);
    await settle();
    MemoryRoute.down(...pair.direct);
    await pair.imac.close();
    pair.direct[1].lose = () => false;
    await pair.boot('imac');
    MemoryRoute.up(...pair.direct);
    await pair.send('b');
    await until(() => pair.got.includes('b'));
    await settle();

    expect(pair.got).toEqual(['a', 'b']);
  });

  // Story 3: When Tailscale drops the chat carries on over Cloud and returns to direct, nothing lost or doubled
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC4 and AC5
  // Catches: messages stuck on the dead route, or repeated on route change
  it('fails over to Cloud and back to direct with every message exactly once', async() => {
    MemoryRoute.up(...pair.cloud);
    MemoryRoute.up(...pair.direct);
    await pair.send('a');
    await until(() => pair.got.length === 1);
    MemoryRoute.down(...pair.direct);
    await pair.send('b');
    await until(() => pair.got.length === 2);
    expect(pair.mac.peer('imac')!.route).toBe('cloud');
    MemoryRoute.up(...pair.direct);
    await pair.send('c');
    await until(() => pair.got.length === 3);
    await settle();

    expect(pair.got).toEqual(['a', 'b', 'c']);
    expect(pair.mac.peer('imac')!.route).toBe('direct');
  });

  // Story 3: A message in flight when Tailscale dies is resent over the Cloud route that is already open
  // Asked: 2026-12-30 · Source: Feature Brief (no loss across failover)
  // Catches: the message waiting forever because no new connect event reflushes it
  it('resends an in-flight message when the route drops', async() => {
    MemoryRoute.up(...pair.cloud);
    MemoryRoute.up(...pair.direct);
    await settle();
    pair.direct[0].lose = frame => frame.kind === 'env';
    await pair.send('a');
    MemoryRoute.down(...pair.direct);

    await until(() => pair.got.length === 1, 1_000);
  });

  // Story 3: A message lost on a route that still looks connected is retransmitted
  // Asked: 2026-12-30 · Source: Feature Brief (retransmit timer)
  // Catches: one dropped frame blocking the channel until the next reconnect
  it('retransmits a silently lost message', async() => {
    MemoryRoute.up(...pair.direct);
    let dropped = false;
    pair.direct[0].lose = frame => {
      if (dropped || frame.kind !== 'env') return false;
      dropped = true;
      return true;
    };
    await pair.send('a');
    await pair.clock.advance(30_000);

    expect(pair.got).toEqual(['a']);
  });

  // Story 3: Sending adds only the new message to disk, so a long offline backlog stays fast
  // Asked: 2026-12-30 · Source: Feature Brief (send writes only the new envelope)
  // Catches: every send rewriting the whole outbox
  it('grows the journal by about one envelope per send, whatever the backlog', async() => {
    const body = { text: 'x'.repeat(4_000) };
    for (let i = 0; i < 20; i++) await pair.mac.send('imac', 'chat', 'm', body);
    const before = fs.statSync(pair.journalPath('mac')).size;
    await pair.mac.send('imac', 'chat', 'm', body);

    expect(fs.statSync(pair.journalPath('mac')).size - before).toBeLessThan(8_000);
  });

  // Story 3: A chat send to an unreachable Mac fails at once, and an expired unsent command is never run later
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC6
  // Catches: silent delayed delivery of something the user was told did not send
  it('refuses requireOnline sends while offline and never delivers an expired unsent command', async() => {
    await expect(pair.send('now', { requireOnline: true })).rejects.toMatchObject({ code: 'offline' });
    await pair.send('late', { ttlMs: 1_000 });
    await pair.clock.advance(3_000);
    MemoryRoute.up(...pair.direct);
    await pair.send('after');
    await until(() => pair.got.includes('after'));
    await settle();
    // The sender is told once the other Mac is back that the command expired.
    expect(pair.events).toContainEqual(expect.objectContaining({ type: 'expired', id: 'late' }));

    expect(pair.got).toEqual(['after']);
  });

  // Story 3: Retrying an expired message with the same id delivers it once
  // Asked: 2026-12-30 · Source: Feature Brief (stable ids across retries, TTL expiry)
  // Catches: the retry being swallowed as a duplicate of the expired one, so the message is lost
  it('delivers a same-id retry of an expired message exactly once', async() => {
    await pair.send('cmd', { ttlMs: 1_000 });
    await pair.clock.advance(3_000);
    MemoryRoute.up(...pair.direct);
    await until(() => pair.events.some(event => event.type === 'expired'));

    await pair.send('cmd');
    await until(() => pair.got.includes('cmd'));
    await settle();

    expect(pair.got).toEqual(['cmd']);
  });

  // Story 3: A command the iMac never stored still expires after one failed attempt
  // Asked: 2026-12-30 · Source: Feature Brief (TTL/requireOnline expire after an attempt)
  // Catches: a Stop or chat command running minutes later because it was tried once
  it('expires a command whose only attempt was lost', async() => {
    MemoryRoute.up(...pair.direct);
    await settle();
    pair.direct[0].lose = frame => frame.kind === 'env';
    await pair.send('stale', { ttlMs: 1_000, requireOnline: true });
    await settle();
    MemoryRoute.down(...pair.direct);
    await pair.clock.advance(5_000);
    pair.direct[0].lose = () => false;
    MemoryRoute.up(...pair.direct);
    await pair.send('after');
    await until(() => pair.got.includes('after'));
    await settle();

    expect(pair.got).toEqual(['after']);
  });

  // Story 3: If the iMac loses its journal (reinstall, wiped data) new messages still arrive
  // Asked: 2026-12-30 · Source: Feature Brief (wiped journal detected via incarnation id)
  // Catches: the receiver waiting forever for sequence numbers it will never see
  it('keeps delivering after the receiver journal is wiped', async() => {
    MemoryRoute.up(...pair.direct);
    await pair.send('a');
    await until(() => pair.got.length === 1);
    await settle();
    MemoryRoute.down(...pair.direct);
    await pair.imac.close();
    fs.rmSync(pair.journalPath('imac'));
    await pair.boot('imac');
    MemoryRoute.up(...pair.direct);
    await pair.send('b');

    await until(() => pair.got.includes('b'), 1_000);
  });

  // Story 2: Revoking a Mac cuts it off immediately in both directions
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12 (within 5 s)
  // Catches: a revoked Mac still being sent to, or its messages still being handled
  it('cuts off a revoked Mac: refuses sends, drops its queue and ignores its messages', async() => {
    await pair.send('queued');
    MemoryRoute.up(...pair.direct);
    const seen: string[] = [];
    pair.mac.handle('chat', (envelope: LinkEnvelope) => { seen.push(envelope.id) });
    await pair.directories.mac.revoke('imac');
    await settle();

    expect(pair.events).toContainEqual({ type: 'peer-revoked', deviceId: 'imac' });
    await expect(pair.send('x')).rejects.toMatchObject({ code: 'revoked' });
    await until(async() => await pair.mac.pending('imac') === 0, 5_000);
    await pair.imac.send('mac', 'chat', 'm', {}, { id: 'late' });
    await settle();
    expect(seen).toEqual([]);
  });

  // Story 2: A revocation recorded on disk is honoured on the very next frame
  // Asked: 2026-12-30 · Source: Feature Brief (per-frame revokedAt check)
  // Catches: frames from a revoked Mac being handled until a change event arrives
  it('drops a frame from a tombstoned peer before any change event', async() => {
    MemoryRoute.up(...pair.direct);
    await settle();
    pair.directories.imac.revokeSilently('mac');
    await pair.send('after-revoke');
    await settle();

    expect(pair.got).toEqual([]);
  });

  // Story 5: API keys never cross between the Macs
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC13
  // Catches: a credential in a message or a streamed delta reaching the other Mac
  it('refuses to send a credential, durable or streamed', async() => {
    const fake = ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-');
    const heard: unknown[] = [];
    pair.imac.onEphemeral('chat', frame => heard.push(frame.body));
    MemoryRoute.up(...pair.direct);

    await expect(pair.mac.send('imac', 'chat', 'm', { text: fake })).rejects.toMatchObject({ code: 'secret_detected' });
    expect(() => pair.mac.sendEphemeral('imac', 'chat', 'd', { streamId: 's', offset: 1, delta: fake } as any)).toThrow();
    await settle();
    expect(pair.got).toEqual([]);
    expect(heard).toEqual([]);
  });
});
