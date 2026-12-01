// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { ConversationServerPresenceOutcome, ConversationServerPresenceRequest } from '../../shared/conversationServerPresenceContract';
import { ConversationServerPresenceHeartbeat, type ConversationServerPresenceIpc } from './ConversationServerPresenceHeartbeat';

const LEASE = 'lease-0123456789';

/** Manual clock: only due callbacks run, so the spec controls exactly when renewals fire. */
class FakeTimers {
  private now = 0;
  private next = 1;
  private readonly pending = new Map<number, { at: number; run: () => void }>();

  setTimeout(run: () => void, delay: number): number {
    const handle = this.next++;
    this.pending.set(handle, { at: this.now + delay, run });
    return handle;
  }

  clearTimeout(handle: number): void { this.pending.delete(handle); }

  get scheduled(): number[] { return [...this.pending.values()].map(entry => entry.at - this.now); }

  async advance(ms: number): Promise<void> {
    this.now += ms;
    for (const [handle, entry] of [...this.pending]) {
      if (entry.at > this.now) continue;
      this.pending.delete(handle);
      entry.run();
    }
    await flush();
  }
}

/** Records every request in order and answers with whatever the spec queued (default: renewed). */
class FakePresence implements ConversationServerPresenceIpc {
  readonly calls: string[] = [];
  answer: ConversationServerPresenceOutcome | (() => Promise<ConversationServerPresenceOutcome>) = { ok: true, renewIntervalSeconds: 30 };

  heartbeat(request: ConversationServerPresenceRequest): Promise<ConversationServerPresenceOutcome> {
    this.calls.push(`PUT ${ request.serverId } ${ request.leaseId }`);
    return typeof this.answer === 'function' ? this.answer() : Promise.resolve(this.answer);
  }

  release(request: ConversationServerPresenceRequest): Promise<ConversationServerPresenceOutcome> {
    this.calls.push(`DELETE ${ request.serverId } ${ request.leaseId }`);
    return Promise.resolve({ ok: true, renewIntervalSeconds: null });
  }
}

const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function setup() {
  const timers = new FakeTimers();
  const ipc = new FakePresence();
  const heartbeat = new ConversationServerPresenceHeartbeat(ipc, timers, () => LEASE);
  return { timers, ipc, heartbeat };
}

describe('ConversationServerPresenceHeartbeat', () => {
  it('leases the open server while focused and renews it every 30 s with the same lease id', async() => {
    // risk: data accuracy; the viewer must be counted online in the server they have open, as one lease
    const { timers, ipc, heartbeat } = setup();
    heartbeat.setServer('srv-a');
    expect(ipc.calls).toEqual([]); // not focused yet: nothing sent
    heartbeat.setFocused(true);
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`]);
    expect(timers.scheduled).toEqual([30_000]);

    await timers.advance(29_999);
    expect(ipc.calls).toHaveLength(1);
    await timers.advance(1);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `PUT srv-a ${ LEASE }`]);
  });

  it('releases the lease when the page loses the screen, sends nothing while off screen and leases again on focus', async() => {
    // risk: data accuracy + cost; a blurred window or hidden tab must stop counting the user and stop polling Cloud
    const { timers, ipc, heartbeat } = setup();
    heartbeat.setServer('srv-a');
    heartbeat.setFocused(true);
    await flush();
    heartbeat.setFocused(false);
    await flush();
    expect(heartbeat.running).toBe(false);
    await timers.advance(5 * 60_000);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `DELETE srv-a ${ LEASE }`]); // one release, no renewals

    heartbeat.setFocused(true);
    await flush();
    expect(ipc.calls.slice(2)).toEqual([`PUT srv-a ${ LEASE }`]); // the server stayed open across the blur
  });

  it('releases the old server\'s lease on navigation and leases the new one', async() => {
    // risk: data accuracy; leaving a server must stop counting the user there right away
    const { timers, ipc, heartbeat } = setup();
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    heartbeat.setServer('srv-b');
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `DELETE srv-a ${ LEASE }`, `PUT srv-b ${ LEASE }`]);

    heartbeat.setServer(null); // back to DMs or Discover
    await flush();
    await timers.advance(60_000);
    expect(ipc.calls.slice(3)).toEqual([`DELETE srv-b ${ LEASE }`]);
    expect(heartbeat.running).toBe(false);
  });

  it('releases once on sign-out and renews nothing until sign-in; on unmount releases and never sends again', async() => {
    // risk: auth + data accuracy; signing out must stop counting the user, and nothing is sent after the page is gone
    const { timers, ipc, heartbeat } = setup();
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    heartbeat.setSignedIn(false);
    await timers.advance(60_000);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `DELETE srv-a ${ LEASE }`]);

    heartbeat.setSignedIn(true);
    await flush();
    expect(ipc.calls).toHaveLength(3);
    heartbeat.stop();
    await flush();
    expect(ipc.calls[3]).toBe(`DELETE srv-a ${ LEASE }`);
    heartbeat.setFocused(false);
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-b');
    await timers.advance(60_000);
    expect(ipc.calls).toHaveLength(4);
  });

  it('recovers from a "signed out" answer on the next Cloud status update while still signed in', async() => {
    // risk: data accuracy; one stale 401 must not silence presence for the rest of the session
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = { ok: false, reason: 'signed_out' };
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    await timers.advance(60_000);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`]); // refused: no hammering

    ipc.answer = { ok: true, renewIntervalSeconds: 30 };
    heartbeat.setSignedIn(true); // the status update still says signed in: no change on its own
    heartbeat.retry(); // the page calls retry() on every Cloud status update
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `PUT srv-a ${ LEASE }`]);
    expect(heartbeat.running).toBe(true);
  });

  it('sends the release for the old server only after its in-flight renewal settles', async() => {
    // risk: data accuracy; a DELETE that overtakes its PUT would leave the user counted in a server they left
    const { ipc, heartbeat } = setup();
    let answer!: (value: ConversationServerPresenceOutcome) => void;
    ipc.answer = () => new Promise(resolve => { answer = resolve; });
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    heartbeat.setServer('srv-b');
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`]); // nothing overtakes the pending PUT

    const settleA = answer;
    ipc.answer = { ok: true, renewIntervalSeconds: 30 };
    settleA({ ok: true, renewIntervalSeconds: 30 });
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `DELETE srv-a ${ LEASE }`, `PUT srv-b ${ LEASE }`]);
  });

  it('goes quiet on an older Cloud without the presence route, and tries again on the next visit', async() => {
    // risk: cost/reliability; a missing route must not be hammered every 30 s, and must never surface an error
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = { ok: false, reason: 'unsupported' };
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    await timers.advance(5 * 60_000);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`]);
    expect(heartbeat.running).toBe(false);

    heartbeat.setServer(null);
    heartbeat.setServer('srv-a');
    await flush();
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `PUT srv-a ${ LEASE }`]);
  });

  it('treats a missing IPC answer (older main process) like a Cloud without presence', async() => {
    // risk: reliability; an unregistered channel must not throw or retry forever
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = () => Promise.resolve(undefined as unknown as ConversationServerPresenceOutcome);
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    await timers.advance(60_000);
    expect(ipc.calls).toHaveLength(1);
  });

  it('keeps renewing through a transient outage and retries a refused non-member after they join', async() => {
    // risk: data accuracy; a 503 must not drop presence for the visit, and a fresh member must start counting
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = { ok: false, reason: 'unavailable' };
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    await timers.advance(30_000);
    expect(ipc.calls).toHaveLength(2);

    ipc.answer = { ok: false, reason: 'forbidden' };
    await timers.advance(30_000);
    expect(ipc.calls).toHaveLength(3);
    await timers.advance(60_000);
    expect(ipc.calls).toHaveLength(3);

    ipc.answer = { ok: true, renewIntervalSeconds: 30 };
    heartbeat.retry();
    await flush();
    expect(ipc.calls).toHaveLength(4);
    expect(heartbeat.running).toBe(true);
  });

  it('follows Cloud\'s renew interval within safe bounds', async() => {
    // risk: cost; a bad renewIntervalSeconds must not turn into a tight loop
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = { ok: true, renewIntervalSeconds: 0.5 };
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    expect(timers.scheduled).toEqual([10_000]);
  });

  it('falls back to 30 s when Cloud sends a non-finite renew interval', async() => {
    // risk: cost; NaN or Infinity must not become a tight loop or a timer that never fires
    const { timers, ipc, heartbeat } = setup();
    ipc.answer = { ok: true, renewIntervalSeconds: Number.NaN };
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    expect(timers.scheduled).toEqual([30_000]);
  });

  it('ignores a late answer for a server the user already left', async() => {
    // risk: data accuracy; a slow PUT must not restart renewals for the old server
    const { timers, ipc, heartbeat } = setup();
    let answer!: (value: ConversationServerPresenceOutcome) => void;
    ipc.answer = () => new Promise(resolve => { answer = resolve; });
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    heartbeat.setFocused(false);
    answer({ ok: true, renewIntervalSeconds: 30 });
    await flush();
    await timers.advance(60_000);
    expect(ipc.calls).toEqual([`PUT srv-a ${ LEASE }`, `DELETE srv-a ${ LEASE }`]);
    expect(heartbeat.running).toBe(false);
  });

  it('does nothing without a presence channel', async() => {
    // risk: reliability; a page built without presence must work as before
    const timers = new FakeTimers();
    const heartbeat = new ConversationServerPresenceHeartbeat(null, timers, () => LEASE);
    heartbeat.setFocused(true);
    heartbeat.setServer('srv-a');
    await flush();
    expect(heartbeat.running).toBe(false);
    expect(timers.scheduled).toEqual([]);
  });
});
