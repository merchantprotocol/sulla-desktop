// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';

import {
  MacLinkError,
  type LinkChannel,
  type LinkEnvelope,
  type LinkEphemeralFrame,
  type LinkEphemeralHandler,
  type LinkHandler,
  type LinkPeer,
  type LinkSendOptions,
  type LinkSendReceipt,
  type MacLink,
  type MacLinkEvent,
  type PeerDeviceId,
} from '../MacLinkContract';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import { LinkJournal, LINK_EXPIRED_ENVELOPE_TYPE } from './LinkJournal';
import { SystemLinkClock, type LinkClock } from './LinkClock';
import type { LinkRoute, LinkRouteFrameEvent, LinkRouteStateEvent, LinkWireFrame } from './LinkRoute';
import { SecretBodyGuard } from './SecretBodyGuard';

export interface LinkStats {
  windowSize: number;
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

const HEARTBEAT_INTERVAL_MS = 1_000;
const PEER_SILENCE_MS = 5_000;
const MAX_LATENCY_SAMPLES = 200;

/** Durable MacLink protocol engine. Routes provide only authenticated raw frames. */
export class RealMacLink implements MacLink {
  private readonly peersById = new Map<PeerDeviceId, LinkPeer>();
  private readonly handlers = new Map<LinkChannel, LinkHandler>();
  private readonly ephemeral = new Map<LinkChannel, Set<LinkEphemeralHandler>>();
  private readonly listeners = new Set<(event: MacLinkEvent) => void>();
  private readonly connected = new Map<PeerDeviceId, Map<LinkRoute, boolean>>();
  private readonly draining = new Set<string>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly drainRetryTimers = new Map<string, unknown>();
  private readonly pings = new Map<PeerDeviceId, { id: string; sentAt: number; route: LinkRoute }>();
  private readonly latencySamples: number[] = [];
  private readonly routeUnsubscribers: Array<() => void> = [];
  private readonly bodyGuard: SecretBodyGuard;
  private readonly clock: LinkClock;
  private readonly localId: PeerDeviceId;
  private readonly heartbeat: unknown;
  private readonly unsubscribeDirectory: () => void;
  private closed = false;
  private readonly revoked = new Set<PeerDeviceId>();

  constructor(
    private readonly directory: PeerDirectory,
    authenticator: PeerAuthenticator,
    localDeviceId: () => PeerDeviceId,
    private readonly journal: LinkJournal,
    clock: LinkClock = new SystemLinkClock(),
    private readonly routes: readonly LinkRoute[] = [],
    bodyGuard: SecretBodyGuard = new SecretBodyGuard(),
  ) {
    if (!authenticator || typeof authenticator.verify !== 'function') throw new TypeError('MacLink requires a PeerAuthenticator');
    this.clock = clock;
    this.bodyGuard = bodyGuard;
    this.localId = localDeviceId();
    for (const peer of directory.list()) this.peersById.set(peer.deviceId, this.toLinkPeer(peer));
    for (const route of routes) {
      this.routeUnsubscribers.push(route.onFrame(event => { void this.receive(event, route).catch(() => undefined) }));
      this.routeUnsubscribers.push(route.onState(event => { void this.onRouteState(route, event).catch(() => undefined) }));
    }
    this.unsubscribeDirectory = directory.onChange(peers => { void this.onDirectoryChanged(peers).catch(() => undefined) });
    this.heartbeat = this.clock.setInterval(() => { void this.heartbeatTick().catch(() => undefined) }, HEARTBEAT_INTERVAL_MS);
    void this.openRoutes(directory.list());
  }

  localDeviceId(): PeerDeviceId { return this.localId }
  peers(): LinkPeer[] { return [...this.peersById.values()].map(peer => ({ ...peer })) }
  peer(deviceId: PeerDeviceId): LinkPeer | undefined {
    const peer = this.peersById.get(deviceId);
    return peer ? { ...peer } : undefined;
  }

  async send<TBody>(
    to: PeerDeviceId,
    channel: LinkChannel,
    type: string,
    body: TBody,
    options: LinkSendOptions = {},
  ): Promise<LinkSendReceipt> {
    this.assertSendable(to);
    if (type === LINK_EXPIRED_ENVELOPE_TYPE) throw new Error('MacLink envelope type is reserved');
    const encoded = this.bodyGuard.encode(body);
    const id = options.id ?? randomUUID();
    const now = this.clock.now();
    let persistedBody: TBody;
    try { persistedBody = JSON.parse(encoded.json) as TBody } catch { persistedBody = body }
    const envelope: LinkEnvelope<TBody> = {
      id,
      channel,
      type,
      seq: 0,
      from: this.localId,
      to,
      sentAt: now,
      body: persistedBody,
    };
    const expiresAt = options.ttlMs === undefined
      ? undefined
      : now + Math.max(0, Number.isFinite(options.ttlMs) ? options.ttlMs : 0);
    const queued = await this.journal.enqueue(to, channel, id, seq => ({ ...envelope, seq }), expiresAt);
    // The journal's fsynced copy is authoritative before transport can observe it.
    // A route outage or a second persistence step must not make send() reject
    // after the durable receipt has already been committed.
    if (queued.newlyQueued || this.journal.pending(to, channel).some(item => item.id === id)) {
      void this.flushPeer(to).catch(() => undefined);
    }
    return { id, seq: queued.seq, persisted: true };
  }

  sendEphemeral<TBody>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody): boolean {
    this.assertSendable(to);
    const encoded = this.bodyGuard.encode(body);
    const frame: LinkEphemeralFrame<TBody> = {
      channel,
      type,
      from: this.localId,
      to,
      sentAt: this.clock.now(),
      body: JSON.parse(encoded.json) as TBody,
    };
    const selected = this.selectedRoute(to);
    return selected ? selected.send(to, { kind: 'eph', frame }) : false;
  }

  handle<TBody>(channel: LinkChannel, handler: LinkHandler<TBody>): () => void {
    if (this.handlers.has(channel)) throw new Error(`A durable handler is already registered for channel ${ channel }`);
    this.handlers.set(channel, handler as LinkHandler);
    for (const peer of this.peersById.keys()) void this.drain(peer, channel).catch(() => undefined);
    return () => { if (this.handlers.get(channel) === handler) this.handlers.delete(channel) };
  }

  onEphemeral<TBody>(channel: LinkChannel, listener: LinkEphemeralHandler<TBody>): () => void {
    const listeners = this.ephemeral.get(channel) ?? new Set<LinkEphemeralHandler>();
    listeners.add(listener as LinkEphemeralHandler);
    this.ephemeral.set(channel, listeners);
    return () => listeners.delete(listener as LinkEphemeralHandler);
  }

  on(listener: (event: MacLinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  pending(deviceId: PeerDeviceId, channel?: LinkChannel): Promise<number> {
    return this.journal.countPending(deviceId, channel);
  }

  stats(): LinkStats {
    const sorted = [...this.latencySamples].sort((a, b) => a - b);
    const percentile = (p: number): number | null => sorted.length ? sorted[Math.ceil(p * sorted.length) - 1] : null;
    return { windowSize: MAX_LATENCY_SAMPLES, sampleCount: sorted.length, p50Ms: percentile(0.5), p95Ms: percentile(0.95) };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clock.clearInterval(this.heartbeat);
    this.unsubscribeDirectory();
    for (const unsubscribe of this.routeUnsubscribers) unsubscribe();
    for (const handle of this.drainRetryTimers.values()) this.clock.clearTimeout(handle);
    this.drainRetryTimers.clear();
    for (const peerId of this.peersById.keys()) for (const route of this.routes) route.close(peerId);
    await this.journal.close();
  }

  private assertSendable(to: PeerDeviceId): void {
    if (this.closed) throw new MacLinkError('closed', 'MacLink is closed');
    if (to === this.localId) throw new MacLinkError('self_target', 'Cannot send to this Mac');
    if (this.revoked.has(to)) throw new MacLinkError('revoked', `Device ${ to } has been revoked`);
    if (!this.directory.get(to) || !this.peersById.has(to)) throw new MacLinkError('not_paired', `Device ${ to } is not paired`);
  }

  private async openRoutes(peers: PairedPeerRecord[]): Promise<void> {
    for (const peer of peers) {
      if (!this.peersById.has(peer.deviceId)) continue;
      const routeStates = this.connected.get(peer.deviceId) ?? new Map<LinkRoute, boolean>();
      this.connected.set(peer.deviceId, routeStates);
      for (const route of this.routes) {
        try { await route.open(peer) } catch { /* Routes retry independently and report state when reachable. */ }
      }
    }
  }

  private async onDirectoryChanged(records: PairedPeerRecord[]): Promise<void> {
    const active = new Set(records.map(peer => peer.deviceId));
    for (const deviceId of [...this.peersById.keys()]) {
      if (active.has(deviceId)) continue;
      if (this.revoked.has(deviceId)) continue;
      this.revoked.add(deviceId);
      this.peersById.delete(deviceId);
      for (const route of this.routes) route.close(deviceId);
      for (const [key, timer] of this.drainRetryTimers) {
        if (!key.startsWith(`${ deviceId }\u0000`)) continue;
        this.clock.clearTimeout(timer);
        this.drainRetryTimers.delete(key);
        this.retryAttempts.delete(key);
      }
      try { await this.journal.dropPeer(deviceId) } catch { /* Refusal is immediate even if storage is temporarily unavailable. */ }
      for (const key of this.sentTimes.keys()) if (key.startsWith(`${ deviceId }\u0000`)) this.sentTimes.delete(key);
      this.emit({ type: 'peer-revoked', deviceId });
    }
    for (const record of records) {
      this.revoked.delete(record.deviceId);
      const previous = this.peersById.get(record.deviceId);
      const next = this.toLinkPeer(record, previous);
      this.peersById.set(record.deviceId, next);
      if (!previous) this.emit({ type: 'peer-added', peer: { ...next } });
      else this.emit({ type: 'peer-updated', peer: { ...next } });
    }
    await this.openRoutes(records);
  }

  private async onRouteState(route: LinkRoute, event: LinkRouteStateEvent): Promise<void> {
    if (!this.peersById.has(event.peerId)) return;
    const states = this.connected.get(event.peerId) ?? new Map<LinkRoute, boolean>();
    states.set(route, event.connected);
    this.connected.set(event.peerId, states);
    const current = this.peersById.get(event.peerId)!;
    if (event.connected) current.lastSeenAt = event.lastSeenAt ?? this.clock.now();
    if (event.lastSeenAt) current.lastSeenAt = event.lastSeenAt;
    if (event.rttMs !== undefined) current.rttMs = event.rttMs;
    this.updatePeerRoute(event.peerId);
    if (event.connected) {
      void this.sendResume(event.peerId).catch(() => undefined);
      void this.flushPeer(event.peerId).catch(() => undefined);
    }
  }

  private async receive(event: LinkRouteFrameEvent, route: LinkRoute): Promise<void> {
    const peerId = event.peerId;
    if (this.closed || this.revoked.has(peerId) || !this.directory.get(peerId)) return;
    const peer = this.peersById.get(peerId);
    if (!peer) return;
    peer.lastSeenAt = this.clock.now();
    const routeStates = this.connected.get(peerId) ?? new Map<LinkRoute, boolean>();
    routeStates.set(route, true);
    this.connected.set(peerId, routeStates);
    this.updatePeerRoute(peerId);
    this.emit({ type: 'peer-updated', peer: { ...peer } });
    const frame = event.frame;
    if (frame.kind === 'env') {
      const envelope = frame.envelope;
      if (envelope.from !== peerId || envelope.to !== this.localId) return;
      try { this.bodyGuard.encode(envelope.body) } catch { return }
      let stored: 'stored' | 'duplicate';
      try { stored = await this.journal.storeIncoming(envelope) } catch { return }
      if (stored === 'stored' || stored === 'duplicate') {
        const cumulative = this.journal.storedAck(peerId, envelope.channel);
        if (cumulative) this.sendFrame(peerId, { kind: 'ack', channel: envelope.channel, seq: cumulative.seq, id: cumulative.id });
        void this.drain(peerId, envelope.channel).catch(() => undefined);
      }
      return;
    }
    if (frame.kind === 'ack') {
      const delivered = await this.journal.markDeliveredThrough(peerId, frame.channel, frame.seq, frame.id);
      for (const item of delivered) {
        if (item.expired) this.sentTimes.delete(`${ peerId }\u0000${ item.envelope.id }`);
        else this.emitDelivered(peerId, item.envelope);
      }
      return;
    }
    if (frame.kind === 'done') {
      const identity = this.journal.outgoingIdentity(peerId, frame.id);
      if (identity) await this.emitConsumedThrough(peerId, identity.channel, identity.seq);
      return;
    }
    if (frame.kind === 'eph') {
      if (frame.frame.from !== peerId || frame.frame.to !== this.localId) return;
      for (const listener of this.ephemeral.get(frame.frame.channel) ?? []) {
        try { listener(frame.frame) } catch { /* A listener cannot disrupt other channels. */ }
      }
      return;
    }
    if (frame.kind === 'ping') {
      route.send(peerId, { kind: 'pong', id: frame.id, sentAt: frame.sentAt });
      return;
    }
    if (frame.kind === 'pong') {
      const pending = this.pings.get(peerId);
      if (!pending || pending.id !== frame.id || pending.route !== route) return;
      this.pings.delete(peerId);
      const rtt = Math.max(0, this.clock.now() - pending.sentAt);
      peer.rttMs = peer.rttMs === undefined ? rtt : peer.rttMs * 0.8 + rtt * 0.2;
      this.emit({ type: 'peer-updated', peer: { ...peer } });
      return;
    }
    if (frame.kind === 'resume') {
      await this.reconcileResume(peerId, frame.stored, frame.consumed);
    }
  }

  private async reconcileResume(
    peerId: PeerDeviceId,
    stored: Record<string, number>,
    consumed: Record<string, number> = {},
  ): Promise<void> {
    const pending = this.journal.pending(peerId);
    const channels = new Set([...pending.map(envelope => envelope.channel), ...Object.keys(stored), ...Object.keys(consumed)]);
    for (const channel of channels) {
      const peerStored = Math.max(0, Number(stored[channel]) || 0);
      const snapshot = pending.filter(envelope => envelope.channel === channel).sort((a, b) => a.seq - b.seq);
      const acknowledged = snapshot.filter(envelope => envelope.seq <= peerStored);
      const target = acknowledged[acknowledged.length - 1];
      if (target) {
        const delivered = await this.journal.markDeliveredThrough(peerId, channel, target.seq, target.id);
        for (const item of delivered) {
          if (item.expired) this.sentTimes.delete(`${ peerId }\u0000${ item.envelope.id }`);
          else this.emitDelivered(peerId, item.envelope);
        }
      }
      for (const envelope of snapshot) if (envelope.seq > peerStored) await this.flushEnvelope(peerId, envelope);
      const peerConsumed = Math.min(peerStored, Math.max(0, Number(consumed[channel]) || 0));
      if (peerConsumed) await this.emitConsumedThrough(peerId, channel, peerConsumed);
    }
  }

  private async sendResume(peerId: PeerDeviceId): Promise<void> {
    this.sendFrame(peerId, {
      kind: 'resume',
      stored: this.journal.storedThrough(peerId),
      consumed: this.journal.consumedThrough(peerId),
    });
  }

  private async emitConsumedThrough(peerId: PeerDeviceId, channel: LinkChannel, seq: number): Promise<void> {
    const consumed = await this.journal.markOutgoingConsumedThrough(peerId, channel, seq);
    for (const item of consumed) {
      if (!item.expired) this.emit({ type: 'consumed', deviceId: peerId, id: item.id, channel: item.channel, seq: item.seq });
    }
  }

  private async flushPeer(peerId: PeerDeviceId): Promise<void> {
    for (const envelope of this.journal.pending(peerId)) await this.flushEnvelope(peerId, envelope);
  }

  private async flushEnvelope(peerId: PeerDeviceId, envelope: LinkEnvelope): Promise<void> {
    const expiry = this.journal.expiresAt(peerId, envelope.id);
    if (expiry !== null && expiry <= this.clock.now()) {
      const expired = await this.journal.expire(peerId, envelope.channel, envelope.seq, envelope.id);
      if (expired) {
        if (expired.newlyExpired) {
          this.sentTimes.delete(`${ peerId }\u0000${ envelope.id }`);
          this.emit({ type: 'expired', deviceId: peerId, id: envelope.id, channel: envelope.channel });
        }
        this.sendFrame(peerId, { kind: 'env', envelope: expired.envelope });
        return;
      }
      if (!this.journal.pending(peerId, envelope.channel).some(item => item.id === envelope.id && item.seq === envelope.seq)) return;
    }
    const route = this.selectedRoute(peerId);
    if (!route) return;
    // Record the attempt before writing the frame. If the process dies between
    // these steps, conservative TTL handling still avoids replacing a possibly
    // stored envelope with a tombstone on the next boot.
    await this.journal.markAttempted(peerId, envelope.channel, envelope.seq, envelope.id);
    const sent = route.send(peerId, { kind: 'env', envelope });
    const timingKey = `${ peerId }\u0000${ envelope.id }`;
    if (sent && !this.sentTimes.has(timingKey)) this.rememberSentAt(peerId, envelope.id, this.clock.now());
  }

  private emitDelivered(peerId: PeerDeviceId, envelope: LinkEnvelope): void {
    const sentAt = this.sentAt(peerId, envelope.id) ?? envelope.sentAt;
    this.recordLatency(Math.max(0, this.clock.now() - sentAt));
    this.sentTimes.delete(`${ peerId }\u0000${ envelope.id }`);
    this.emit({ type: 'delivered', deviceId: peerId, id: envelope.id, channel: envelope.channel, seq: envelope.seq, deliveredAt: this.clock.now() });
  }

  private async drain(peerId: PeerDeviceId, channel: LinkChannel): Promise<void> {
    const key = `${ peerId }\u0000${ channel }`;
    if (this.closed || this.draining.has(key) || this.revoked.has(peerId)) return;
    this.draining.add(key);
    try {
      while (!this.revoked.has(peerId)) {
        const envelope = this.journal.nextIncoming(peerId, channel);
        const handler = this.handlers.get(channel);
        if (!envelope || (envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE && !handler)) return;
        try {
          if (envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE) await handler!(envelope);
        } catch {
          const attempt = (this.retryAttempts.get(key) ?? 0) + 1;
          this.retryAttempts.set(key, attempt);
          const delay = Math.min(5_000, 250 * 2 ** Math.min(attempt - 1, 5));
          const timer = this.clock.setTimeout(() => {
            this.drainRetryTimers.delete(key);
            void this.drain(peerId, channel).catch(() => undefined);
          }, delay);
          this.drainRetryTimers.set(key, timer);
          return;
        }
        this.retryAttempts.delete(key);
        if (!await this.journal.markConsumed(peerId, channel, envelope.seq, envelope.id)) return;
        this.sendFrame(peerId, { kind: 'done', id: envelope.id });
      }
    } finally { this.draining.delete(key) }
  }

  private async heartbeatTick(): Promise<void> {
    const now = this.clock.now();
    for (const peer of this.peersById.values()) {
      if (!peer.online) continue;
      if (peer.lastSeenAt > 0 && now - peer.lastSeenAt >= PEER_SILENCE_MS) {
        const selected = this.selectedRoute(peer.deviceId);
        if (selected) {
          const states = this.connected.get(peer.deviceId);
          states?.set(selected, false);
          this.updatePeerRoute(peer.deviceId);
          const record = this.directory.get(peer.deviceId);
          if (record) {
            selected.close(peer.deviceId);
            void selected.open(record);
          }
        }
        continue;
      }
      const selected = this.selectedRoute(peer.deviceId);
      if (!selected) continue;
      const current = this.pings.get(peer.deviceId);
      if (current && (current.route !== selected || now - current.sentAt > PEER_SILENCE_MS)) {
        this.pings.delete(peer.deviceId);
      }
      if (!this.pings.has(peer.deviceId)) {
        const ping = { id: randomUUID(), sentAt: now, route: selected };
        this.pings.set(peer.deviceId, ping);
        selected.send(peer.deviceId, { kind: 'ping', id: ping.id, sentAt: now });
      }
    }
    for (const peer of this.peersById.keys()) await this.expirePending(peer);
  }

  private async expirePending(peerId: PeerDeviceId): Promise<void> {
    for (const envelope of this.journal.pending(peerId)) {
      const expiresAt = this.journal.expiresAt(peerId, envelope.id);
      if (expiresAt !== null && expiresAt <= this.clock.now()) {
        await this.flushEnvelope(peerId, envelope);
      }
    }
  }

  private sendFrame(peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    const route = this.selectedRoute(peerId);
    return route ? route.send(peerId, frame) : false;
  }

  private selectedRoute(peerId: PeerDeviceId): LinkRoute | undefined {
    const states = this.connected.get(peerId);
    return this.routes.filter(route => states?.get(route) === true).sort((a, b) => b.priority - a.priority)[0];
  }

  private updatePeerRoute(peerId: PeerDeviceId): void {
    const peer = this.peersById.get(peerId);
    if (!peer) return;
    const selected = this.selectedRoute(peerId);
    const route: LinkPeer['route'] = selected?.kind ?? 'offline';
    const online = selected !== undefined;
    const previousRoute = peer.route;
    const changed = peer.online !== online || previousRoute !== route;
    peer.online = online;
    peer.route = route;
    if (previousRoute !== route) {
      peer.rttMs = undefined;
      this.emit({ type: 'route-changed', deviceId: peerId, from: previousRoute, to: route });
    }
    if (changed) this.emit({ type: 'peer-updated', peer: { ...peer } });
  }

  private toLinkPeer(record: PairedPeerRecord, previous?: LinkPeer): LinkPeer {
    const route = previous?.route ?? 'offline';
    const online = previous?.online ?? false;
    return {
      deviceId: record.deviceId,
      name: record.name,
      platform: record.platform,
      keyFingerprint: record.keyFingerprint,
      tailnetLogin: record.tailnetLogin,
      pairedAt: record.pairedAt,
      online,
      route,
      lastSeenAt: previous?.lastSeenAt ?? 0,
      ...(previous?.rttMs === undefined ? {} : { rttMs: previous.rttMs }),
    };
  }

  private emit(event: MacLinkEvent): void {
    for (const listener of this.listeners) {
      try { listener(event) } catch { /* One consumer cannot interrupt link delivery. */ }
    }
  }

  // Delivery timing is keyed per peer/id and intentionally bounded to live outbox work.
  private readonly sentTimes = new Map<string, number>();
  private sentAt(peerId: PeerDeviceId, id: string): number | null { return this.sentTimes.get(`${ peerId }\u0000${ id }`) ?? null }
  private rememberSentAt(peerId: PeerDeviceId, id: string, sentAt: number): void { this.sentTimes.set(`${ peerId }\u0000${ id }`, sentAt) }
  private recordLatency(value: number): void {
    if (!Number.isFinite(value) || value <= 0) return;
    this.latencySamples.push(value);
    if (this.latencySamples.length > MAX_LATENCY_SAMPLES) this.latencySamples.shift();
  }
}
