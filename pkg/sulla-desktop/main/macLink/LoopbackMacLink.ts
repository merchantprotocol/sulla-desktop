// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import {
  MAC_LINK_MAX_BODY_BYTES, MacLinkError,
  type LinkChannel, type LinkEnvelope, type LinkStreamPosition, type LinkEphemeralHandler, type LinkHandler, type LinkPeer,
  type LinkSendOptions, type LinkSendReceipt, type MacLink, type MacLinkEvent, type PeerDeviceId,
} from './MacLinkContract';

/**
 * In-memory stub of the contract. Two instances joined with connect() behave like
 * two paired Macs with a perfect direct route: ordered, exactly-once, no persistence.
 * For callers' specs (Epic B) until the real link lands. Not wired in production.
 */
export class LoopbackMacLink implements MacLink {
  private readonly remotes = new Map<PeerDeviceId, { link: LoopbackMacLink; peer: LinkPeer }>();
  private readonly handlers = new Map<LinkChannel, LinkHandler>();
  private readonly ephemeral = new Map<LinkChannel, Set<LinkEphemeralHandler>>();
  private readonly listeners = new Set<(event: MacLinkEvent) => void>();
  private readonly seqs = new Map<string, number>();
  private readonly seen = new Set<string>();
  private readonly queue = new Map<string, LinkEnvelope[]>();
  private readonly draining = new Set<string>();

  private readonly epoch = randomUUID();
  private online = true;

  constructor(private readonly deviceId: PeerDeviceId, private readonly name = deviceId) {}

  /** Test helper: simulate this Mac losing every route (requireOnline sends then throw 'offline'). */
  setOnline(online: boolean): void { this.online = online }

  /** Pair two loopback links both ways. */
  static connect(a: LoopbackMacLink, b: LoopbackMacLink): void {
    a.attach(b);
    b.attach(a);
  }

  private attach(other: LoopbackMacLink): void {
    const peer: LinkPeer = {
      deviceId: other.deviceId, name: other.name, platform: 'darwin', keyFingerprint: `fp-${ other.deviceId }`,
      trustSource: 'code', grants: { useThisMac: true, thisMacCanUse: true }, isOtherAccount: false,
      tailnetLogin: 'owner@example.com', pairedAt: Date.now(), online: true, route: 'direct', lastSeenAt: Date.now(),
    };
    this.remotes.set(other.deviceId, { link: other, peer });
    this.emit({ type: 'peer-added', peer: { ...peer } });
  }

  revoke(deviceId: PeerDeviceId): void {
    if (!this.remotes.delete(deviceId)) return;
    this.emit({ type: 'peer-revoked', deviceId });
  }

  localDeviceId(): PeerDeviceId { return this.deviceId }
  peers(): LinkPeer[] { return [...this.remotes.values()].map(({ peer }) => ({ ...peer })) }
  peer(deviceId: PeerDeviceId): LinkPeer | undefined {
    const found = this.remotes.get(deviceId);
    return found ? { ...found.peer } : undefined;
  }

  async send<TBody>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody, options: LinkSendOptions = {}): Promise<LinkSendReceipt> {
    if (to === this.deviceId) throw new MacLinkError('self_target', 'Cannot send to this device');
    const remote = this.remotes.get(to);
    if (!remote) throw new MacLinkError('not_paired', `Device ${ to } is not paired`);
    if (Buffer.byteLength(JSON.stringify(body ?? null)) > MAC_LINK_MAX_BODY_BYTES) throw new MacLinkError('body_too_large', 'Body too large');
    if (options.requireOnline && !this.online) throw new MacLinkError('offline', `Device ${ to } is offline`);
    const urgent = options.urgent === true;
    const key = `${ to }\u0000${ channel }\u0000${ urgent ? 'u' : 'n' }`;
    const seq = (this.seqs.get(key) ?? 0) + 1;
    this.seqs.set(key, seq);
    const envelope: LinkEnvelope<TBody> = {
      id: options.id ?? randomUUID(), channel, type, seq, epoch: this.epoch, ...(urgent ? { urgent: true } : {}),
      ...(options.notice === 'terminal' ? { notice: 'terminal' as const } : {}), from: this.deviceId, to, sentAt: Date.now(), body,
    };
    remote.link.accept(envelope, this);
    return { id: envelope.id, seq, persisted: true };
  }

  sendEphemeral<TBody extends LinkStreamPosition>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody): boolean {
    const remote = this.remotes.get(to);
    if (!remote) return false;
    for (const listener of remote.link.ephemeral.get(channel) ?? []) listener({ channel, type, from: this.deviceId, to, sentAt: Date.now(), body });
    return true;
  }

  handle<TBody>(channel: LinkChannel, handler: LinkHandler<TBody>): () => void {
    if (this.handlers.has(channel)) throw new Error(`A durable handler is already registered for channel ${ channel }`);
    this.handlers.set(channel, handler as LinkHandler);
    for (const key of this.queue.keys()) void this.drain(key);
    return () => { if (this.handlers.get(channel) === handler) this.handlers.delete(channel) };
  }

  onEphemeral<TBody>(channel: LinkChannel, listener: LinkEphemeralHandler<TBody>): () => void {
    const set = this.ephemeral.get(channel) ?? new Set<LinkEphemeralHandler>();
    set.add(listener as LinkEphemeralHandler);
    this.ephemeral.set(channel, set);
    return () => set.delete(listener as LinkEphemeralHandler);
  }

  on(listener: (event: MacLinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async pending(deviceId: PeerDeviceId, channel?: LinkChannel): Promise<number> {
    let count = 0;
    for (const [key, list] of this.queue) if (key.startsWith(`${ deviceId }\u0000`) && (!channel || key.split('\u0000')[1] === channel)) count += list.length;
    return count;
  }

  private accept(envelope: LinkEnvelope, sender: LoopbackMacLink): void {
    if (!this.remotes.has(envelope.from)) return;
    const dedupe = `${ envelope.from }\u0000${ envelope.id }`;
    if (this.seen.has(dedupe)) return;
    this.seen.add(dedupe);
    const key = `${ envelope.from }\u0000${ envelope.channel }\u0000${ envelope.urgent ? 'u' : 'n' }`;
    // Append to the live array: drain() holds this same reference while it awaits a handler,
    // so replacing the array here would strand envelopes that arrive mid-drain.
    const list = this.queue.get(key);
    if (list) list.push(envelope);
    else this.queue.set(key, [envelope]);
    sender.emit({ type: 'delivered', deviceId: this.deviceId, id: envelope.id, channel: envelope.channel, seq: envelope.seq, deliveredAt: Date.now() });
    void this.drain(key, sender);
  }

  private async drain(key: string, sender?: LoopbackMacLink): Promise<void> {
    if (this.draining.has(key)) return;
    this.draining.add(key);
    try {
      for (let list = this.queue.get(key); list?.length; list = this.queue.get(key)) {
        const envelope = list[0];
        const handler = this.handlers.get(envelope.channel);
        if (!handler) return;
        try { await handler(envelope) } catch { return }
        list.shift();
        (sender ?? this.remotes.get(envelope.from)?.link)?.emit({ type: 'consumed', deviceId: this.deviceId, id: envelope.id, channel: envelope.channel, seq: envelope.seq });
      }
    } finally {
      this.draining.delete(key);
    }
  }

  private emit(event: MacLinkEvent): void {
    for (const listener of this.listeners) listener(event);
  }
}
