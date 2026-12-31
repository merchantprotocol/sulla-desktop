// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/*
 * Contract tests for the Mac-to-Mac link (Epic A). They run against LoopbackMacLink,
 * the reference stub. The real link (pairing builder S1, link-core builder S2) must
 * pass the same file: swap LinkPair.create() to build two real links.
 *
 * `it.fails` marks a story the stub does not implement yet. It passes while the stub
 * lacks the behavior and FAILS the moment the behavior appears, so whoever implements
 * it must flip the test to a plain `it`. `it.todo` marks what a unit cannot reach on the
 * stub (needs the real outbox, handshake or clock).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LoopbackMacLink } from './LoopbackMacLink';
import { MacLinkError, type LinkEnvelope, type LinkStreamPosition, type MacLinkEvent } from './MacLinkContract';

class Deferred {
  readonly promise: Promise<void>;
  resolve!: () => void;
  constructor() { this.promise = new Promise<void>(res => { this.resolve = res }) }
}

class LinkPair {
  readonly events: MacLinkEvent[] = [];
  private constructor(readonly mac: LoopbackMacLink, readonly imac: LoopbackMacLink) {
    mac.on(event => this.events.push(event));
  }

  static create(): LinkPair {
    const mac = new LoopbackMacLink('mac');
    const imac = new LoopbackMacLink('imac');
    LoopbackMacLink.connect(mac, imac);
    return new LinkPair(mac, imac);
  }

  /** Registers a durable handler on the iMac that records ids in arrival order. */
  recordOnImac(channel: string, behavior: (e: LinkEnvelope) => Promise<void> | void = () => undefined): string[] {
    const seen: string[] = [];
    this.imac.handle(channel, (e: LinkEnvelope) => { seen.push(e.id); return behavior(e) });
    return seen;
  }

  /** Test-only fake credential assembled at runtime so no scanner sees a literal. */
  static fakeCredential(): string { return ['sk', 'ant', 'api03', 'A'.repeat(48)].join('-') }
}

const flush = async() => { await new Promise<void>(resolve => setImmediate(resolve)) };

describe('Mac-to-Mac link contract', () => {
  let pair: LinkPair;
  beforeEach(() => { pair = LinkPair.create() });
  afterEach(() => { vi.useRealTimers() });

  describe('S-A1 exactly-once, ordered delivery', () => {
    // Story: Jonathon's chat messages to the iMac arrive in the order he sent them, once each, even if the iMac wasn't listening yet
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5
    // Catches: reordered, dropped or duplicated chat envelopes
    it('delivers in send order exactly once, including envelopes sent before the handler existed', async() => {
      const first = await pair.mac.send('imac', 'chat', 'm', { n: 1 }, { id: 'e1' });
      await pair.mac.send('imac', 'chat', 'm', { n: 2 }, { id: 'e2' });
      expect(first.seq).toBe(1);
      const seen = pair.recordOnImac('chat');
      await flush();
      await pair.mac.send('imac', 'chat', 'm', { n: 3 }, { id: 'e3' });
      await pair.mac.send('imac', 'chat', 'm', { n: 3 }, { id: 'e3' }); // retry with same id
      await flush();
      expect(seen).toEqual(['e1', 'e2', 'e3']);
    });

    // Story: A chat message sent the instant the iMac's handler attaches is not stranded
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC5 (nothing lost)
    // Catches: an envelope accepted while the inbox is mid-drain never being handled (LoopbackMacLink.drain keeps a stale queue array)
    it.fails('S-A1 BUG(stub): delivers an envelope accepted while the backlog is still draining', async() => {
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'e1' });
      const seen = pair.recordOnImac('chat');
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'e2' });
      await flush();
      expect(seen).toEqual(['e1', 'e2']);
    });

    // Story: A chat envelope whose handler failed is redelivered before anything behind it, so nothing is lost or reordered
    // Asked: 2026-12-30 · Source: MAC-TO-MAC-LINK-CONTRACT.md (durable handler), AC5
    // Catches: a failed envelope being skipped, or later ones jumping ahead of it
    it('redelivers a failed envelope (same id) before later ones', async() => {
      let failedOnce = false;
      const seen = pair.recordOnImac('chat', e => {
        if (e.id === 'e1' && !failedOnce) { failedOnce = true; throw new Error('boom') }
      });
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'e1' });
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'e2' });
      await flush();
      const firstSuccess = seen.indexOf('e1', 1);
      expect(seen.filter(id => id === 'e2')).toHaveLength(1);
      expect(firstSuccess).toBeGreaterThan(-1);
      expect(seen.lastIndexOf('e1')).toBeLessThan(seen.indexOf('e2'));
    });

    // Story: After re-pairing (new epoch) the same envelope id is a new message, not swallowed as a duplicate
    // Asked: 2026-12-30 · Source: contract v1.1 (Epoch), AC5
    // Catches: dedupe keyed by id alone dropping a legitimate message after re-pair or journal wipe
    it.todo('S-A1 GAP(stub): dedupe is keyed with the pairing epoch (needs real link: re-pair changes epoch)');
    it.todo('S-A1 GAP(stub): envelopes sent while the route is down arrive once, in order, after reconnect and app restart (needs real outbox)');
  });

  describe('S-A2 offline chat sends are refused, not queued', () => {
    // Story: If the iMac is unreachable the chat send fails right away, so a message is never delivered silently later
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC6
    // Catches: requireOnline sends being queued and auto-sent when the peer returns
    it('throws offline, queues nothing, and sends nothing when the peer comes back', async() => {
      const seen = pair.recordOnImac('chat');
      pair.mac.setOnline(false);
      await expect(pair.mac.send('imac', 'chat', 'm', {}, { requireOnline: true })).rejects.toMatchObject({ code: 'offline' });
      pair.mac.setOnline(true);
      await flush();
      expect(seen).toEqual([]);
      expect(await pair.mac.pending('imac', 'chat')).toBe(0);
    });
  });

  describe('S-A3 urgent lane', () => {
    // Story: Stop reaches the iMac immediately even while its handler is busy with an earlier message
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC7
    // Catches: an urgent envelope queued behind a stuck normal envelope
    it('delivers an urgent envelope while a normal one is still being handled', async() => {
      const gate = new Deferred();
      const seen = pair.recordOnImac('chat', e => (e.urgent ? undefined : gate.promise));
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'busy' });
      await pair.mac.send('imac', 'chat', 'stop', {}, { id: 'stop', urgent: true });
      await flush();
      expect(seen).toEqual(['busy', 'stop']);
      gate.resolve();
    });
    it.todo('S-A3 GAP(stub): Stop is handled within 2 s end to end and handlers ack < 200 ms (needs real link clock)');
  });

  describe('S-A4 only paired, non-revoked peers', () => {
    // Story: Only Jonathon's own paired Macs can exchange messages
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC11
    // Catches: sending to or accepting from an unpaired device
    it('refuses sends to an unpaired device and to itself', async() => {
      await expect(pair.mac.send('stranger', 'chat', 'm', {})).rejects.toMatchObject({ code: 'not_paired' });
      await expect(pair.mac.send('mac', 'chat', 'm', {})).rejects.toMatchObject({ code: 'self_target' });
    });

    // Story: After Jonathon revokes the iMac, it can no longer send to or receive from this Mac, and the revoke is announced at once
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC12
    // Catches: a revoked peer still being able to push messages or being sendable-to
    it('on the revoking side: emits peer-revoked, refuses sends, and ignores inbound from the revoked peer', async() => {
      const seen: string[] = [];
      pair.mac.handle('chat', (e: LinkEnvelope) => { seen.push(e.id) });
      pair.mac.revoke('imac');
      expect(pair.events).toContainEqual({ type: 'peer-revoked', deviceId: 'imac' });
      expect(pair.mac.peers()).toEqual([]);
      const refused = await pair.mac.send('imac', 'chat', 'm', {}).catch((e: MacLinkError) => e.code);
      expect(['not_paired', 'revoked']).toContain(refused);
      await pair.imac.send('mac', 'chat', 'm', {}, { id: 'late' });
      await flush();
      expect(seen).toEqual([]);
    });

    // Story: Envelopes a peer sent before it was revoked are not handled after the revoke
    // Asked: 2026-12-30 · Source: contract v1.1 (revocation: inbound refused), AC12
    // Catches: stored-but-unhandled envelopes from a revoked peer being processed when a handler attaches later
    it.fails('S-A4 GAP(stub): drops already-stored inbound envelopes from a revoked peer', async() => {
      await pair.imac.send('mac', 'chat', 'm', {}, { id: 'pre-revoke' });
      pair.mac.revoke('imac');
      const seen: string[] = [];
      pair.mac.handle('chat', (e: LinkEnvelope) => { seen.push(e.id) });
      await flush();
      expect(seen).toEqual([]);
    });
    it.todo('S-A4 GAP(stub): revoke closes routes and discards the peer outbox within 5 s; the other Mac emits peer-revoked at next contact (needs real outbox + clock)');
    it.todo('S-A4 GAP(stub): handshake from a wrong key, wrong Tailscale login or wrong purpose tag is refused on both routes (PeerAuthenticator spec, S1)');
  });

  describe('S-A5 no secrets cross devices', () => {
    // Story: API keys and credentials never leave this Mac, whatever path a message takes
    // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC13
    // Catches: a credential-looking body being sent to the peer
    it.fails('S-A5 GAP(stub): send refuses a credential-looking body with secret_detected', async() => {
      pair.recordOnImac('chat');
      const err = await pair.mac.send('imac', 'chat', 'm', { text: LinkPair.fakeCredential() }).catch((e: MacLinkError) => e);
      expect(err).toBeInstanceOf(MacLinkError);
      expect((err as MacLinkError).code).toBe('secret_detected');
    });

    // Catches: stream deltas bypassing the secret guard
    it.fails('S-A5 GAP(stub): sendEphemeral never delivers a credential-looking delta', () => {
      const got: unknown[] = [];
      pair.imac.onEphemeral('chat', f => got.push(f.body));
      pair.mac.sendEphemeral('imac', 'chat', 'delta', { streamId: 's', offset: 1, text: LinkPair.fakeCredential() });
      expect(got).toEqual([]);
    });
    it.todo('S-A5 GAP(stub): history catch-up and both routes run the same secret guard (needs real link)');
  });

  describe('S-A6 stream delta offsets', () => {
    // Story: After a reconnect the chat stream never shows repeated or out-of-date text
    // Asked: 2026-12-30 · Source: contract v1.1 (Ephemeral order), AC5
    // Catches: stale or duplicate deltas reaching the listener
    it.fails('S-A6 GAP(stub): drops duplicate and stale deltas per streamId', () => {
      const offsets: number[] = [];
      pair.imac.onEphemeral<LinkStreamPosition>('chat', f => offsets.push(f.body.offset));
      for (const offset of [1, 2, 2, 1, 3]) pair.mac.sendEphemeral('imac', 'chat', 'delta', { streamId: 's', offset });
      expect(offsets).toEqual([1, 2, 3]);
    });
  });

  describe('S-A7 poison message', () => {
    // Story: One message that always crashes its handler cannot freeze chat forever
    // Asked: 2026-12-30 · Source: contract v1.1 (Handlers ack fast / dead-letter)
    // Catches: an endlessly failing envelope blocking every later envelope on the channel
    it.fails('S-A7 GAP(stub): bounded retries, then dead-letter event, then the next envelope is handled', async() => {
      vi.useFakeTimers();
      let attempts = 0;
      const seen = pair.recordOnImac('chat', e => {
        if (e.id === 'poison') { attempts++; throw new Error('always fails') }
      });
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'poison' });
      await pair.mac.send('imac', 'chat', 'm', {}, { id: 'next' });
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(attempts).toBeGreaterThan(0);
      expect(attempts).toBeLessThanOrEqual(6);
      expect(pair.events.some(e => e.type === 'dead-letter' && e.id === 'poison')).toBe(true);
      expect(seen).toContain('next');
    });
  });
});
