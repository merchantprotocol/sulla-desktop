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
  type LinkStreamPosition,
  type MacLink,
  type MacLinkEvent,
  type PeerDeviceId,
} from '../MacLinkContract';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import { MAC_LINK_CHAT_REPLY_CHANNEL, MAC_LINK_JOBS_REPLY_CHANNEL } from '../MacLinkChannelNames';
import { LinkJournal, LINK_EXPIRED_ENVELOPE_TYPE, LINK_REJECTED_ENVELOPE_TYPE } from './LinkJournal';
import { SystemLinkClock, type LinkClock } from './LinkClock';
import type { LinkRoute, LinkRouteFrameEvent, LinkRouteStateEvent, LinkWireFrame } from './LinkRoute';
import { SecretBodyGuard } from './SecretBodyGuard';

export interface LinkStats {
  windowSize: number;
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
}

const HEARTBEAT_INTERVAL_MS = 2_000;
const PEER_SILENCE_MS = 4_000;
const MAX_LATENCY_SAMPLES = 200;
const MAX_HANDLER_RETRIES = 5;
const DEAD_LETTER_ERROR = 'Handler failed after bounded retries';
const MIN_RETRANSMIT_MS = 500;
const MAX_RETRANSMIT_MS = 5_000;

interface PingState {
  route: LinkRoute;
  lastSentAt?: number;
  outstanding: Map<string, number>;
  missedPings: number;
}

/** Durable MacLink protocol engine. Routes provide only authenticated raw frames. */
export class RealMacLink implements MacLink {
  private readonly peersById = new Map<PeerDeviceId, LinkPeer>();
  private readonly handlers = new Map<LinkChannel, LinkHandler>();
  private readonly ephemeral = new Map<LinkChannel, Set<LinkEphemeralHandler>>();
  private readonly listeners = new Set<(event: MacLinkEvent) => void>();
  private readonly connected = new Map<PeerDeviceId, Map<LinkRoute, boolean>>();
  private readonly routeLastSeen = new Map<PeerDeviceId, Map<LinkRoute, number>>();
  private readonly inFlight = new Map<string, { route: LinkRoute; seqs: Set<number> }>();
  private readonly retransmitTimers = new Map<string, unknown>();
  private readonly draining = new Set<string>();
  private readonly retryAttempts = new Map<string, number>();
  private readonly drainRetryTimers = new Map<string, unknown>();
  private readonly pings = new Map<PeerDeviceId, PingState>();
  private readonly peerEpochs = new Map<PeerDeviceId, string>();
  private readonly pairedRecords = new Map<PeerDeviceId, PairedPeerRecord>();
  private readonly revocationsReceived = new Set<PeerDeviceId>();
  private readonly revoking = new Set<PeerDeviceId>();
  private readonly pendingRevocations = new Map<PeerDeviceId, { epoch: string; route: LinkRoute; finish: () => void }>();
  private readonly pendingResumes = new Map<PeerDeviceId, { id: string; route: LinkRoute; sendGeneration: number }>();
  private readonly sendGenerations = new Map<PeerDeviceId, number>();
  private readonly incomingRevocationChallenges = new Map<PeerDeviceId, { epoch: string; route: LinkRoute; nonce: string; expiresAt: number }>();
  private readonly ephemeralOffsets = new Map<string, number>();
  private readonly latencySamples: number[] = [];
  private readonly routeUnsubscribers: Array<() => void> = [];
  private readonly bodyGuard: SecretBodyGuard;
  private readonly clock: LinkClock;
  private readonly localId: PeerDeviceId;
  private readonly heartbeat: unknown;
  private readonly unsubscribeDirectory: () => void;
  private directoryChangeTask: Promise<void> = Promise.resolve();
  private closed = false;
  private readonly revoked = new Set<PeerDeviceId>();

  constructor(
    private readonly directory: PeerDirectory,
    private readonly authenticator: PeerAuthenticator,
    localDeviceId: () => PeerDeviceId,
    private readonly journal: LinkJournal,
    clock: LinkClock = new SystemLinkClock(),
    private readonly routes: readonly LinkRoute[] = [],
    bodyGuard: SecretBodyGuard = new SecretBodyGuard(),
  ) {
    if (!authenticator || typeof authenticator.createChallenge !== 'function' ||
        typeof authenticator.prove !== 'function' || typeof authenticator.verify !== 'function' ||
        typeof authenticator.proveTranscript !== 'function' || typeof authenticator.verifyTranscript !== 'function') {
      throw new TypeError('MacLink requires a PeerAuthenticator');
    }
    this.clock = clock;
    this.bodyGuard = bodyGuard;
    this.localId = localDeviceId();
    for (const peer of directory.list()) {
      this.peersById.set(peer.deviceId, this.toLinkPeer(peer));
      this.peerEpochs.set(peer.deviceId, peer.epoch);
      this.pairedRecords.set(peer.deviceId, peer);
    }
    for (const route of routes) {
      this.routeUnsubscribers.push(route.onFrame(event => { void this.receive(event, route).catch(() => undefined) }));
      this.routeUnsubscribers.push(route.onState(event => { void this.onRouteState(route, event).catch(() => undefined) }));
    }
    this.unsubscribeDirectory = directory.onChange(peers => {
      const active = new Set(peers.filter(peer => !peer.revokedAt).map(peer => peer.deviceId));
      for (const peerId of this.peersById.keys()) if (!active.has(peerId)) this.beginLocalRevocation(peerId);
      this.directoryChangeTask = this.directoryChangeTask.then(() => this.onDirectoryChanged(peers)).catch(() => undefined);
    });
    this.heartbeat = this.clock.setInterval(() => { void this.heartbeatTick().catch(() => undefined) }, HEARTBEAT_INTERVAL_MS);
    void this.preparePeers(directory.list()).catch(() => undefined);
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
    const pairedPeer = this.assertSendable(to, channel, options.notice === 'terminal', type);
    if (options.requireOnline && !this.hasFreshRoute(to)) throw new MacLinkError('offline', `Device ${ to } is offline`);
    if (type === LINK_EXPIRED_ENVELOPE_TYPE || type === LINK_REJECTED_ENVELOPE_TYPE) throw new Error('MacLink envelope type is reserved');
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
      epoch: pairedPeer.epoch,
      ...(options.urgent ? { urgent: true } : {}),
      ...(options.notice === 'terminal' ? { notice: 'terminal' as const } : {}),
      from: this.localId,
      to,
      sentAt: now,
      body: persistedBody,
    };
    const expiresAt = options.ttlMs === undefined
      ? undefined
      : now + Math.max(0, Number.isFinite(options.ttlMs) ? options.ttlMs : 0);
    const urgent = options.urgent === true;
    const queued = await this.journal.enqueue(to, channel, pairedPeer.epoch, urgent, id, seq => ({ ...envelope, seq }), expiresAt);
    // The journal's fsynced copy is authoritative before transport can observe it.
    // A route outage or a second persistence step must not make send() reject
    // after the durable receipt has already been committed.
    if (queued.newlyQueued) void this.flushEnvelope(to, { ...envelope, seq: queued.seq }).catch(() => undefined);
    return { id, seq: queued.seq, persisted: true };
  }

  sendEphemeral<TBody extends LinkStreamPosition>(to: PeerDeviceId, channel: LinkChannel, type: string, body: TBody): boolean {
    this.assertSendable(to, channel);
    if (!body || typeof body.streamId !== 'string' || !body.streamId || !Number.isSafeInteger(body.offset) || body.offset < 0) {
      throw new TypeError('MacLink ephemeral body must include a streamId and non-negative integer offset');
    }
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
    for (const peer of this.peersById.keys()) {
      for (const envelope of this.journal.pendingIncoming(peer, channel)) {
        void this.drain(peer, channel, envelope.epoch, !!envelope.urgent).catch(() => undefined);
      }
    }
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
    for (const handle of this.retransmitTimers.values()) this.clock.clearTimeout(handle);
    this.retransmitTimers.clear();
    this.inFlight.clear();
    this.pendingResumes.clear();
    await this.directoryChangeTask;
    for (const peerId of this.peersById.keys()) for (const route of this.routes) route.close(peerId);
    await this.journal.close();
  }

  private assertSendable(to: PeerDeviceId, channel: LinkChannel, terminalNotice = false, type?: string): PairedPeerRecord {
    if (this.closed) throw new MacLinkError('closed', 'MacLink is closed');
    if (to === this.localId) throw new MacLinkError('self_target', 'Cannot send to this device');
    if (this.revoked.has(to) || this.revoking.has(to)) throw new MacLinkError('revoked', `Device ${ to } has been revoked`);
    const peer = this.directory.get(to);
    if (!peer || !this.peersById.has(to)) throw new MacLinkError('not_paired', `Device ${ to } is not paired`);
    if (peer.revokedAt) throw new MacLinkError('revoked', `Device ${ to } has been revoked`);
    if (terminalNotice && !this.isAllowedTerminalNotice(channel, type)) {
      throw new TypeError('Terminal notices are restricted to reply-channel notices');
    }
    if (!terminalNotice && !this.hasChannelGrant(peer, channel, 'outbound')) {
      const direction = this.isReplyChannel(channel) ? 'has not been granted access to this device' : 'has not granted this device access';
      throw new MacLinkError('not_granted', `Device ${ to } ${ direction }`);
    }
    if (this.peerEpochs.get(to) !== peer.epoch) throw new MacLinkError('offline', `Device ${ to } is reconnecting after pairing changed`);
    return peer;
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

  private async preparePeers(peers: PairedPeerRecord[]): Promise<void> {
    const active = new Map(peers.map(peer => [peer.deviceId, peer]));
    for (const peerId of this.journal.peerIds()) {
      const paired = active.get(peerId);
      try {
        if (!paired) await this.journal.dropPeer(peerId);
        else {
          for (const epoch of this.journal.epochsForPeer(peerId)) {
            if (epoch !== paired.epoch) await this.journal.dropPeerEpoch(peerId, epoch);
          }
        }
      } catch { /* Epoch checks below still prevent stale journal entries from crossing routes. */ }
    }
    await this.openRoutes(peers);
  }

  private async onDirectoryChanged(records: PairedPeerRecord[]): Promise<void> {
    if (this.closed) return;
    for (const record of records) {
      if (!record.revokedAt) continue;
      const previous = this.peersById.get(record.deviceId);
      if (!previous || (previous.grants.useThisMac === record.grants.useThisMac &&
          previous.grants.thisMacCanUse === record.grants.thisMacCanUse)) continue;
      const updated = this.toLinkPeer(record, previous);
      this.peersById.set(record.deviceId, updated);
      this.emit({ type: 'peer-updated', peer: { ...updated } });
    }
    const active = new Set(records.filter(peer => !peer.revokedAt).map(peer => peer.deviceId));
    for (const deviceId of [...this.peersById.keys()]) {
      if (active.has(deviceId)) continue;
      this.beginLocalRevocation(deviceId);
    }
    for (const record of records) {
      if (record.revokedAt) continue;
      this.revoked.delete(record.deviceId);
      const previous = this.peersById.get(record.deviceId);
      const previousEpoch = this.peerEpochs.get(record.deviceId);
      const epochChanged = previousEpoch !== undefined && previousEpoch !== record.epoch;
      if (epochChanged) {
        for (const route of this.routes) route.close(record.deviceId);
        this.connected.delete(record.deviceId);
        this.routeLastSeen.delete(record.deviceId);
        this.pings.delete(record.deviceId);
        this.clearPeerTimers(record.deviceId);
        this.clearPeerInFlight(record.deviceId);
        this.clearEphemeralOffsets(record.deviceId);
        try { await this.journal.dropPeerEpoch(record.deviceId, previousEpoch) } catch { /* Stale epochs are filtered before transport. */ }
      }
      this.peerEpochs.set(record.deviceId, record.epoch);
      this.pairedRecords.set(record.deviceId, record);
      const next = this.toLinkPeer(record, epochChanged ? undefined : previous);
      this.peersById.set(record.deviceId, next);
      if (!previous) this.emit({ type: 'peer-added', peer: { ...next } });
      else {
        if (epochChanged && previous.route !== 'offline') {
          this.emit({ type: 'route-changed', deviceId: record.deviceId, from: previous.route, to: 'offline' });
        }
        this.emit({ type: 'peer-updated', peer: { ...next } });
      }
    }
    if (!this.closed) await this.openRoutes(records);
  }

  private beginLocalRevocation(peerId: PeerDeviceId): void {
    if (this.closed || this.revoked.has(peerId) || this.revoking.has(peerId)) return;
    this.revoking.add(peerId);
    const peerInitiated = this.revocationsReceived.delete(peerId);
    void (peerInitiated ? Promise.resolve() : this.sendRevocationNotice(peerId))
      .catch(() => undefined)
      .finally(() => this.finishRevocation(peerId));
  }

  private finishRevocation(peerId: PeerDeviceId): void {
    if (this.revoked.has(peerId)) return;
    this.revoking.delete(peerId);
    this.revoked.add(peerId);
    this.peersById.delete(peerId);
    this.peerEpochs.delete(peerId);
    this.pairedRecords.delete(peerId);
    for (const route of this.routes) route.close(peerId);
    this.connected.delete(peerId);
    this.routeLastSeen.delete(peerId);
    this.pings.delete(peerId);
    this.pendingResumes.delete(peerId);
    this.clearPeerTimers(peerId);
    this.clearPeerInFlight(peerId);
    this.clearEphemeralOffsets(peerId);
    this.emit({ type: 'peer-revoked', deviceId: peerId });
    void this.journal.dropPeer(peerId).catch(() => undefined);
  }

  private async onRouteState(route: LinkRoute, event: LinkRouteStateEvent): Promise<void> {
    if (!this.peersById.has(event.peerId) || this.revoking.has(event.peerId) || this.revoked.has(event.peerId)) return;
    if (event.connected && event.incarnation) {
      const previousIncarnation = this.journal.peerIncarnation(event.peerId);
      const changed = await this.journal.observePeerIncarnation(event.peerId, event.incarnation);
      if (changed && previousIncarnation) {
        this.clearPeerTimers(event.peerId);
        this.clearPeerInFlight(event.peerId, true);
      }
    }
    const states = this.connected.get(event.peerId) ?? new Map<LinkRoute, boolean>();
    states.set(route, event.connected);
    this.connected.set(event.peerId, states);
    const routeTimes = this.routeLastSeen.get(event.peerId) ?? new Map<LinkRoute, number>();
    if (event.connected) routeTimes.set(route, event.lastSeenAt ?? this.clock.now());
    else routeTimes.delete(route);
    this.routeLastSeen.set(event.peerId, routeTimes);
    const current = this.peersById.get(event.peerId)!;
    const previousRoute = current.route;
    if (event.connected) current.lastSeenAt = event.lastSeenAt ?? this.clock.now();
    if (event.lastSeenAt !== undefined) current.lastSeenAt = event.lastSeenAt;
    if (event.rttMs !== undefined) current.rttMs = event.rttMs;
    this.updatePeerRoute(event.peerId);
    if (previousRoute !== current.route) {
      this.clearPeerInFlight(event.peerId);
      this.pings.delete(event.peerId);
    }
    const selected = this.selectedRoute(event.peerId);
    if (selected && (previousRoute !== current.route || (event.connected && selected === route))) {
      if (event.connected && selected === route) this.clearPeerInFlight(event.peerId);
      void this.replayThenResume(event.peerId, selected).catch(() => undefined);
    }
  }

  private async receive(event: LinkRouteFrameEvent, route: LinkRoute): Promise<void> {
    const peerId = event.peerId;
    const directoryPeer = this.directory.get(peerId);
    const paired = directoryPeer ?? (this.revoking.has(peerId) ? this.pairedRecords.get(peerId) : undefined);
    if (this.closed || this.revoked.has(peerId) || (this.revoking.has(peerId) && event.frame.kind !== 'unpair-challenge') ||
        !paired || (directoryPeer?.revokedAt && !this.revoking.has(peerId)) ||
        (!this.revoking.has(peerId) && this.peerEpochs.get(peerId) !== paired.epoch)) return;
    const peer = this.peersById.get(peerId);
    if (!peer) return;
    peer.lastSeenAt = this.clock.now();
    const routeStates = this.connected.get(peerId) ?? new Map<LinkRoute, boolean>();
    routeStates.set(route, true);
    this.connected.set(peerId, routeStates);
    const routeTimes = this.routeLastSeen.get(peerId) ?? new Map<LinkRoute, number>();
    routeTimes.set(route, peer.lastSeenAt);
    this.routeLastSeen.set(peerId, routeTimes);
    this.updatePeerRoute(peerId);
    this.emit({ type: 'peer-updated', peer: { ...peer } });
    const frame = event.frame;
    if (frame.kind === 'unpair') {
      if (frame.from !== peerId || frame.to !== this.localId || frame.epoch !== paired.epoch) return;
      const nonce = this.authenticator.createChallenge();
      this.incomingRevocationChallenges.set(peerId, {
        epoch: paired.epoch,
        route,
        nonce,
        expiresAt: this.clock.now() + 5_000,
      });
      await this.sendRouteFrame(route, peerId, { kind: 'unpair-challenge', from: this.localId, to: peerId, epoch: paired.epoch, nonce });
      return;
    }
    if (frame.kind === 'unpair-challenge') {
      const pending = this.pendingRevocations.get(peerId);
      if (frame.from !== peerId || frame.to !== this.localId || !pending || pending.epoch !== frame.epoch || pending.route !== route) return;
      try {
        const signature = await this.authenticator.prove({
          nonce: frame.nonce,
          localDeviceId: this.localId,
          peerDeviceId: peerId,
          route: route.kind,
          epoch: frame.epoch,
        });
        await this.sendRouteFrame(route, peerId, {
          kind: 'unpair-proof', from: this.localId, to: peerId, epoch: frame.epoch, nonce: frame.nonce, signature,
        });
      } catch { /* A refused handshake on the peer's next contact still revokes it there. */ }
      pending.finish();
      return;
    }
    if (frame.kind === 'unpair-proof') {
      const challenge = this.incomingRevocationChallenges.get(peerId);
      if (frame.from !== peerId || frame.to !== this.localId || frame.epoch !== paired.epoch || !challenge ||
          challenge.epoch !== frame.epoch || challenge.route !== route || challenge.nonce !== frame.nonce || challenge.expiresAt < this.clock.now()) return;
      this.incomingRevocationChallenges.delete(peerId);
      let verified: PairedPeerRecord | null;
      try {
        verified = await this.authenticator.verify({
          deviceId: peerId,
          localDeviceId: this.localId,
          nonce: frame.nonce,
          signature: frame.signature,
          route: route.kind,
          epoch: frame.epoch,
          tailnetLogin: route.kind === 'direct' && paired.pairingRoute === 'tailnet' ? paired.tailnetLogin : null,
          transport: route.kind === 'cloud' ? 'lan' : paired.pairingRoute === 'tailnet' ? 'serve' : 'lan',
          sourceAddress: event.sourceAddress ?? '',
        });
      } catch { return }
      if (!verified || verified.deviceId !== peerId || verified.epoch !== paired.epoch) return;
      this.revocationsReceived.add(peerId);
      await this.directory.markRevokedByPeer(peerId);
      return;
    }
    if (frame.kind === 'env') {
      let envelope = frame.envelope;
      if (envelope.from !== peerId || envelope.to !== this.localId || envelope.epoch !== paired.epoch ||
          !frame.senderIncarnation || !Number.isSafeInteger(envelope.seq) || envelope.seq < 1 || !envelope.id || !envelope.type) return;
      if (frame.expiresAt !== undefined && frame.expiresAt <= this.clock.now() && envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE) {
        envelope = { ...envelope, type: LINK_EXPIRED_ENVELOPE_TYPE, body: null };
      }
      const currentPeer = this.directory.get(peerId);
      if (!currentPeer || currentPeer.revokedAt || currentPeer.epoch !== envelope.epoch) return;
      const rejected = envelope.type === LINK_REJECTED_ENVELOPE_TYPE ||
        !this.hasChannelGrant(currentPeer, envelope.channel, 'inbound') || !this.isKnownChannel(envelope.channel);
      const knownIncarnation = this.journal.peerIncarnation(peerId);
      if (knownIncarnation && knownIncarnation !== frame.senderIncarnation) return;
      if (await this.journal.observePeerIncarnation(peerId, frame.senderIncarnation)) {
        this.clearPeerTimers(peerId);
        this.clearPeerInFlight(peerId, true);
      }
      let stored: 'stored' | 'duplicate';
      try {
        if (rejected) stored = await this.journal.storeRejectedIncoming(envelope, frame.senderIncarnation);
        else {
          this.bodyGuard.encode(envelope.body);
          stored = await this.journal.storeIncoming(envelope, frame.senderIncarnation);
        }
      } catch { return }
      if (stored === 'stored' || stored === 'duplicate') {
        const urgent = !!envelope.urgent;
        const cumulative = this.journal.storedAck(peerId, envelope.channel, envelope.epoch, urgent);
        if (cumulative) this.sendFrame(peerId, { kind: 'ack', channel: envelope.channel, epoch: envelope.epoch, urgent, seq: cumulative.seq, id: cumulative.id });
        if (stored === 'duplicate') {
          const status = this.journal.incomingStatus(peerId, envelope.epoch, envelope.id);
          if (status?.consumed) {
            this.sendFrame(peerId, {
              kind: 'done', id: envelope.id, channel: status.channel, epoch: status.epoch, urgent: status.urgent,
              seq: status.seq, ...(status.deadLetter === undefined ? {} : { deadLetter: status.deadLetter }),
            });
          }
        }
        void this.drain(peerId, envelope.channel, envelope.epoch, urgent).catch(() => undefined);
      }
      return;
    }
    if (frame.kind === 'ack') {
      if (frame.epoch !== paired.epoch) return;
      const urgent = !!frame.urgent;
      const delivered = await this.journal.markDeliveredThrough(peerId, frame.channel, frame.epoch, urgent, frame.seq, frame.id);
      for (const item of delivered) {
        this.removeInFlight(peerId, item.envelope.channel, item.envelope.epoch, !!item.envelope.urgent, item.envelope.seq);
        if (!item.expired) this.emitDelivered(peerId, item.envelope);
      }
      return;
    }
    if (frame.kind === 'done') {
      if (frame.epoch !== paired.epoch) return;
      const urgent = !!frame.urgent;
      if (!this.journal.matchesOutgoing(peerId, frame.channel, frame.epoch, urgent, frame.seq, frame.id)) return;
      const delivered = await this.journal.markDeliveredThrough(peerId, frame.channel, frame.epoch, urgent, frame.seq, frame.id);
      for (const item of delivered) {
        this.removeInFlight(peerId, item.envelope.channel, item.envelope.epoch, !!item.envelope.urgent, item.envelope.seq);
        if (!item.expired) this.emitDelivered(peerId, item.envelope);
      }
      if (frame.deadLetter !== undefined) await this.markRemoteDeadLetter(peerId, frame.channel, frame.epoch, urgent, frame.seq, frame.deadLetter);
      await this.emitConsumedThrough(peerId, frame.channel, frame.epoch, urgent, frame.seq);
      return;
    }
    if (frame.kind === 'eph') {
      if (frame.frame.from !== peerId || frame.frame.to !== this.localId) return;
      if (!this.hasChannelGrant(paired, frame.frame.channel, 'inbound')) {
        this.emit({ type: 'not-granted', deviceId: peerId, id: '', channel: frame.frame.channel, error: 'not_granted' });
        return;
      }
      const body = frame.frame.body as LinkStreamPosition;
      if (!body || typeof body.streamId !== 'string' || !body.streamId || !Number.isSafeInteger(body.offset) || body.offset < 0) return;
      try { this.bodyGuard.encode(frame.frame.body) } catch { return }
      const offsetKey = this.ephemeralOffsetKey(peerId, frame.frame.channel, body.streamId);
      const priorOffset = this.ephemeralOffsets.get(offsetKey);
      if (priorOffset !== undefined && body.offset <= priorOffset) return;
      this.ephemeralOffsets.set(offsetKey, body.offset);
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
      const sentAt = pending?.route === route ? pending.outstanding.get(frame.id) : undefined;
      if (!pending || sentAt === undefined) return;
      pending.outstanding.clear();
      pending.missedPings = 0;
      const rtt = Math.max(0, this.clock.now() - sentAt);
      peer.rttMs = peer.rttMs === undefined ? rtt : peer.rttMs * 0.8 + rtt * 0.2;
      this.emit({ type: 'peer-updated', peer: { ...peer } });
      return;
    }
    if (frame.kind === 'resume') {
      if (route !== this.selectedRoute(peerId)) return;
      if (await this.journal.observePeerIncarnation(peerId, frame.incarnation)) {
        this.clearPeerTimers(peerId);
        this.clearPeerInFlight(peerId, frame.replyTo !== undefined);
      }
      if (frame.replyTo) {
        const request = this.pendingResumes.get(peerId);
        if (!request || request.id !== frame.replyTo || request.route !== route) return;
        this.pendingResumes.delete(peerId);
        await this.reconcileResume(peerId, paired.epoch, frame, request.sendGeneration);
        if (this.sendGenerations.get(peerId) !== request.sendGeneration && this.selectedRoute(peerId) === route) {
          void this.replayThenResume(peerId, route).catch(() => undefined);
        }
      } else {
        await this.sendResume(peerId, frame.id);
      }
    }
  }

  private async reconcileResume(
    peerId: PeerDeviceId,
    currentEpoch: string,
    frame: Extract<LinkWireFrame, { kind: 'resume' }>,
    requestGeneration: number,
  ): Promise<void> {
    const pending = this.journal.pending(peerId);
    const scopes = new Set([...pending.map(envelope => LinkJournal.resumeKey(envelope.channel, envelope.epoch, !!envelope.urgent, this.journal.incarnationId)),
      ...Object.keys(frame.stored), ...Object.keys(frame.consumed ?? {}), ...Object.keys(frame.deadLetters ?? {})]);
    for (const key of scopes) {
      const scope = LinkJournal.parseResumeKey(key);
      if (!scope || scope.epoch !== currentEpoch || scope.senderIncarnation !== this.journal.incarnationId) continue;
      const { channel, epoch, urgent } = scope;
      const peerStored = Math.max(0, Number(frame.stored[key]) || 0);
      const peerStoredAhead = frame.storedAhead?.[key] ?? [];
      const snapshot = pending.filter(envelope => envelope.channel === channel && envelope.epoch === epoch && !!envelope.urgent === urgent)
        .sort((a, b) => a.seq - b.seq);
      const acknowledged = snapshot.filter(envelope => envelope.seq <= peerStored);
      const target = acknowledged[acknowledged.length - 1];
      if (target) {
        const delivered = await this.journal.markDeliveredThrough(peerId, channel, epoch, urgent, target.seq, target.id);
        for (const item of delivered) if (!item.expired) this.emitDelivered(peerId, item.envelope);
      }
      for (const envelope of snapshot) {
        if (envelope.seq <= peerStored) continue;
        const storedOutOfOrder = peerStoredAhead.some(range => envelope.seq >= range.from && envelope.seq <= range.to);
        const expiry = this.journal.expiresAt(peerId, envelope.epoch, envelope.id, envelope.seq);
        const resumeStillFresh = this.sendGenerations.get(peerId) === requestGeneration;
        if (resumeStillFresh && !storedOutOfOrder && expiry !== null && expiry <= this.clock.now()) {
          const expired = await this.journal.expire(peerId, channel, epoch, urgent, envelope.seq, envelope.id, peerStored);
          if (expired?.newlyExpired) this.emit({ type: 'expired', deviceId: peerId, id: envelope.id, channel });
        }
        await this.flushEnvelope(peerId, envelope);
      }
      const peerConsumed = Math.min(peerStored, Math.max(0, Number(frame.consumed?.[key]) || 0));
      for (const deadLetter of frame.deadLetters?.[key] ?? []) {
        if (!Number.isSafeInteger(deadLetter.seq) || deadLetter.seq < 1 || deadLetter.seq > peerConsumed) continue;
        await this.markRemoteDeadLetter(peerId, channel, epoch, urgent, deadLetter.seq, deadLetter.error);
      }
      if (peerConsumed) await this.emitConsumedThrough(peerId, channel, epoch, urgent, peerConsumed);
    }
  }

  /** Send the signed one-way revocation while an existing authenticated route is still open. */
  private async sendRevocationNotice(peerId: PeerDeviceId): Promise<void> {
    const peer = this.pairedRecords.get(peerId);
    const route = this.selectedRoute(peerId);
    if (!peer || !route) return;
    this.revoking.add(peerId);
    let timer: unknown;
    let finish = (): void => undefined;
    const response = new Promise<void>(resolve => {
      finish = () => {
        this.clock.clearTimeout(timer);
        if (this.pendingRevocations.get(peerId)?.finish === finish) this.pendingRevocations.delete(peerId);
        resolve();
      };
      timer = this.clock.setTimeout(finish, 1_000);
      this.pendingRevocations.set(peerId, { epoch: peer.epoch, route, finish });
    });
    try {
      let sendTimeout: unknown;
      const sent = await Promise.race([
        this.sendRouteFrame(route, peerId, { kind: 'unpair', from: this.localId, to: peerId, epoch: peer.epoch }),
        new Promise<boolean>(resolve => { sendTimeout = this.clock.setTimeout(() => resolve(false), 500) }),
      ]);
      this.clock.clearTimeout(sendTimeout);
      if (!sent) finish();
    } catch { finish() }
    await response;
  }

  private sendRouteFrame(route: LinkRoute, peerId: PeerDeviceId, frame: LinkWireFrame): Promise<boolean> {
    return route.sendWithAck ? route.sendWithAck(peerId, frame) : Promise.resolve(route.send(peerId, frame));
  }

  private async replayThenResume(peerId: PeerDeviceId, route: LinkRoute): Promise<void> {
    if (this.revoking.has(peerId) || this.revoked.has(peerId)) return;
    await this.flushPeer(peerId);
    if (this.selectedRoute(peerId) === route) await this.sendResume(peerId);
  }

  private async sendResume(peerId: PeerDeviceId, replyTo?: string): Promise<void> {
    if (this.revoking.has(peerId) || this.revoked.has(peerId) || this.directory.get(peerId)?.revokedAt) return;
    const route = this.selectedRoute(peerId);
    if (!route) return;
    const id = randomUUID();
    const frame: LinkWireFrame = {
      kind: 'resume',
      id,
      ...(replyTo === undefined ? {} : { replyTo }),
      incarnation: this.journal.incarnationId,
      stored: this.journal.storedThrough(peerId),
      storedAhead: this.journal.storedAhead(peerId),
      consumed: this.journal.consumedThrough(peerId),
      deadLetters: this.journal.deadLettersThrough(peerId),
    };
    if (replyTo === undefined) this.pendingResumes.set(peerId, { id, route, sendGeneration: this.sendGenerations.get(peerId) ?? 0 });
    const sent = route.send(peerId, frame);
    if (!sent && replyTo === undefined && this.pendingResumes.get(peerId)?.id === id) this.pendingResumes.delete(peerId);
  }

  private async emitConsumedThrough(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number): Promise<void> {
    const consumed = await this.journal.markOutgoingConsumedThrough(peerId, channel, epoch, urgent, seq);
    for (const item of consumed) {
      if (!item.expired) this.emit({ type: 'consumed', deviceId: peerId, id: item.id, channel: item.channel, seq: item.seq });
    }
  }

  private async markRemoteDeadLetter(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number, error: string): Promise<void> {
    const message = error.slice(0, 256) || DEAD_LETTER_ERROR;
    const result = await this.journal.markOutgoingDeadLetter(peerId, channel, epoch, urgent, seq, message);
    if (result?.newlyDeadLettered) this.emit({ type: 'dead-letter', deviceId: peerId, id: result.id, channel, error: message });
  }

  private async flushPeer(peerId: PeerDeviceId, urgent?: boolean): Promise<void> {
    const epoch = this.directory.get(peerId)?.epoch;
    if (!epoch || this.revoked.has(peerId)) return;
    for (const envelope of this.journal.pending(peerId)) {
      if (envelope.epoch === epoch && (urgent === undefined || !!envelope.urgent === urgent)) await this.flushEnvelope(peerId, envelope);
    }
  }

  private async flushEnvelope(peerId: PeerDeviceId, envelope: LinkEnvelope): Promise<void> {
    const paired = this.directory.get(peerId);
    if (!paired || paired.revokedAt || paired.epoch !== envelope.epoch || this.revoked.has(peerId) || this.revoking.has(peerId)) return;
    const urgent = !!envelope.urgent;
    if (!this.isAllowedTerminalNotice(envelope.channel, envelope.type, envelope.notice === 'terminal')) {
      if (!this.hasChannelGrant(paired, envelope.channel, 'outbound')) {
        const result = await this.journal.markOutgoingDeadLetter(peerId, envelope.channel, envelope.epoch, urgent, envelope.seq, 'not_granted');
        if (result?.newlyDeadLettered) this.emit({ type: 'dead-letter', deviceId: peerId, id: result.id, channel: envelope.channel, error: 'not_granted' });
        return;
      }
    }
    const expiry = this.journal.expiresAt(peerId, envelope.epoch, envelope.id, envelope.seq);
    if (expiry !== null && expiry <= this.clock.now()) {
      const expired = await this.journal.expire(peerId, envelope.channel, envelope.epoch, urgent, envelope.seq, envelope.id);
      if (expired) {
        if (expired.newlyExpired) {
          this.emit({ type: 'expired', deviceId: peerId, id: envelope.id, channel: envelope.channel });
        }
        const route = this.selectedRoute(peerId);
        if (route?.send(peerId, this.envelopeFrame(peerId, expired.envelope))) {
          this.sendGenerations.set(peerId, (this.sendGenerations.get(peerId) ?? 0) + 1);
          this.trackInFlight(peerId, expired.envelope, route);
        }
        return;
      }
      if (!this.journal.pending(peerId, envelope.channel).some(item => item.id === envelope.id && item.epoch === envelope.epoch && !!item.urgent === urgent && item.seq === envelope.seq)) return;
    }
    const route = this.selectedRoute(peerId);
    if (!route) return;
    const key = this.laneKey(peerId, envelope.channel, envelope.epoch, urgent);
    const current = this.inFlight.get(key);
    if (current?.route === route && current.seqs.has(envelope.seq)) return;
    // Record the attempt before writing the frame. If the process dies between
    // these steps, conservative TTL handling still avoids replacing a possibly
    // stored envelope with a tombstone on the next boot.
    await this.journal.markAttempted(peerId, envelope.channel, envelope.epoch, urgent, envelope.seq, envelope.id);
    if (!route.send(peerId, this.envelopeFrame(peerId, envelope))) return;
    this.sendGenerations.set(peerId, (this.sendGenerations.get(peerId) ?? 0) + 1);
    this.trackInFlight(peerId, envelope, route);
  }

  private envelopeFrame(peerId: PeerDeviceId, envelope: LinkEnvelope): Extract<LinkWireFrame, { kind: 'env' }> {
    const expiresAt = this.journal.expiresAt(peerId, envelope.epoch, envelope.id, envelope.seq);
    return {
      kind: 'env',
      senderIncarnation: this.journal.incarnationId,
      ...(expiresAt === null ? {} : { expiresAt }),
      envelope,
    };
  }

  private trackInFlight(peerId: PeerDeviceId, envelope: LinkEnvelope, route: LinkRoute): void {
    const key = this.laneKey(peerId, envelope.channel, envelope.epoch, !!envelope.urgent);
    const state = this.inFlight.get(key);
    const flight = state?.route === route ? state : { route, seqs: new Set<number>() };
    flight.seqs.add(envelope.seq);
    this.inFlight.set(key, flight);
    this.scheduleRetransmit(peerId, envelope.channel, envelope.epoch, !!envelope.urgent, route);
  }

  private hasFreshRoute(peerId: PeerDeviceId): boolean {
    const route = this.selectedRoute(peerId);
    if (!route) return false;
    const lastSeenAt = this.routeLastSeen.get(peerId)?.get(route);
    return lastSeenAt !== undefined && this.clock.now() - lastSeenAt < 2_000;
  }

  private laneKey(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean): string {
    return `${ peerId }\u0000${ LinkJournal.resumeKey(channel, epoch, urgent, this.journal.incarnationId) }`;
  }

  private scheduleRetransmit(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, route: LinkRoute): void {
    const key = this.laneKey(peerId, channel, epoch, urgent);
    const flight = this.inFlight.get(key);
    // Anchor the timer to the oldest in-flight envelope. New sends must not
    // indefinitely postpone a retry on a busy lane.
    if (flight?.route === route && this.retransmitTimers.has(key)) return;
    const previous = this.retransmitTimers.get(key);
    if (previous !== undefined) this.clock.clearTimeout(previous);
    const rtt = this.peersById.get(peerId)?.rttMs ?? MIN_RETRANSMIT_MS / 2;
    const delay = Math.max(MIN_RETRANSMIT_MS, Math.min(MAX_RETRANSMIT_MS, Math.ceil(rtt * 2)));
    const timer = this.clock.setTimeout(() => {
      this.retransmitTimers.delete(key);
      const flight = this.inFlight.get(key);
      const paired = this.directory.get(peerId);
      if (!flight || flight.route !== route || this.selectedRoute(peerId) !== route || !paired || paired.revokedAt ||
          paired.epoch !== epoch || this.revoked.has(peerId) || this.revoking.has(peerId)) return;
      const pending = this.journal.pending(peerId, channel).filter(envelope => envelope.epoch === epoch &&
        !!envelope.urgent === urgent && flight.seqs.has(envelope.seq));
      if (!pending.length) {
        this.inFlight.delete(key);
        return;
      }
      flight.seqs.clear();
      void Promise.all(pending.map(envelope => this.flushEnvelope(peerId, envelope))).then(() => {
        if (this.inFlight.get(key)?.route === route) this.scheduleRetransmit(peerId, channel, epoch, urgent, route);
      }).catch(() => undefined);
    }, delay);
    this.retransmitTimers.set(key, timer);
  }

  private clearPeerInFlight(peerId: PeerDeviceId, preservePendingResume = false): void {
    if (!preservePendingResume) this.pendingResumes.delete(peerId);
    const prefix = `${ peerId }\u0000`;
    for (const [key, timer] of this.retransmitTimers) {
      if (!key.startsWith(prefix)) continue;
      this.clock.clearTimeout(timer);
      this.retransmitTimers.delete(key);
    }
    for (const key of this.inFlight.keys()) if (key.startsWith(prefix)) this.inFlight.delete(key);
  }

  private removeInFlight(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean, seq: number): void {
    const key = this.laneKey(peerId, channel, epoch, urgent);
    const flight = this.inFlight.get(key);
    if (!flight) return;
    flight.seqs.delete(seq);
    if (flight.seqs.size > 0) return;
    this.inFlight.delete(key);
    const timer = this.retransmitTimers.get(key);
    if (timer !== undefined) this.clock.clearTimeout(timer);
    this.retransmitTimers.delete(key);
  }

  private emitDelivered(peerId: PeerDeviceId, envelope: LinkEnvelope): void {
    this.recordLatency(Math.max(0, this.clock.now() - envelope.sentAt));
    this.emit({ type: 'delivered', deviceId: peerId, id: envelope.id, channel: envelope.channel, seq: envelope.seq, deliveredAt: this.clock.now() });
  }

  private async drain(peerId: PeerDeviceId, channel: LinkChannel, epoch: string, urgent: boolean): Promise<void> {
    const key = `${ peerId }\u0000${ LinkJournal.resumeKey(channel, epoch, urgent, this.journal.peerIncarnation(peerId) ?? '') }`;
    if (this.closed || this.draining.has(key) || this.revoked.has(peerId)) return;
    this.draining.add(key);
    try {
      while (!this.revoked.has(peerId)) {
        if (this.directory.get(peerId)?.epoch !== epoch) return;
        const envelope = this.journal.nextIncoming(peerId, channel, epoch, urgent);
        if (!envelope) return;
        const handler = this.handlers.get(channel);
        if (envelope.type === LINK_REJECTED_ENVELOPE_TYPE) {
          if (!await this.deadLetterIncoming(peerId, envelope, 'not_granted')) return;
          continue;
        }
        const peer = this.directory.get(peerId);
        if (!peer || !this.hasChannelGrant(peer, channel, 'inbound') || (!handler && !this.waitsForHandler(channel))) {
          const deadLettered = await this.deadLetterIncoming(peerId, envelope, 'not_granted');
          if (!deadLettered) return;
          continue;
        }
        // A known channel whose handler is not registered yet (startup order) waits; handle() drains it later.
        if (!handler && envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE) return;
        try {
          if (envelope.type !== LINK_EXPIRED_ENVELOPE_TYPE) await handler!(envelope);
        } catch {
          const attempt = (this.retryAttempts.get(key) ?? 0) + 1;
          if (attempt > MAX_HANDLER_RETRIES) {
            this.retryAttempts.delete(key);
            const deadLettered = await this.journal.markDeadLetterIncoming(peerId, channel, epoch, urgent, envelope.seq, envelope.id, DEAD_LETTER_ERROR);
            if (!deadLettered) return;
            this.emit({ type: 'dead-letter', deviceId: peerId, id: envelope.id, channel, error: DEAD_LETTER_ERROR });
            this.sendFrame(peerId, {
              kind: 'done', id: envelope.id, channel, epoch, urgent, seq: envelope.seq, deadLetter: DEAD_LETTER_ERROR,
            });
            continue;
          }
          this.retryAttempts.set(key, attempt);
          const delay = Math.min(5_000, 250 * 2 ** Math.min(attempt - 1, MAX_HANDLER_RETRIES - 1));
          const timer = this.clock.setTimeout(() => {
            this.drainRetryTimers.delete(key);
            void this.drain(peerId, channel, epoch, urgent).catch(() => undefined);
          }, delay);
          this.drainRetryTimers.set(key, timer);
          return;
        }
        this.retryAttempts.delete(key);
        if (this.revoking.has(peerId) || this.revoked.has(peerId) || this.directory.get(peerId)?.revokedAt) return;
        if (!await this.journal.markConsumed(peerId, channel, epoch, urgent, envelope.seq, envelope.id)) return;
        this.sendFrame(peerId, { kind: 'done', id: envelope.id, channel, epoch, urgent, seq: envelope.seq });
      }
    } finally { this.draining.delete(key) }
  }

  private hasChannelGrant(peer: Pick<PairedPeerRecord, 'grants'>, channel: LinkChannel, direction: 'inbound' | 'outbound'): boolean {
    if (channel === 'control') return true;
    if (this.isReplyChannel(channel)) {
      return direction === 'outbound' ? peer.grants.useThisMac : peer.grants.thisMacCanUse;
    }
    return direction === 'outbound' ? peer.grants.thisMacCanUse : peer.grants.useThisMac;
  }

  /** Channels this build understands; anything else from a peer is refused before journaling. */
  private isKnownChannel(channel: LinkChannel): boolean {
    return channel === 'control' || channel === 'chat' || channel === 'jobs' || this.isReplyChannel(channel);
  }

  /** Known channels whose handler registers later in startup; 'control' has no consumer in this build, so it never waits. */
  private waitsForHandler(channel: LinkChannel): boolean {
    return channel !== 'control' && this.isKnownChannel(channel);
  }

  private isReplyChannel(channel: LinkChannel): boolean {
    return channel === MAC_LINK_CHAT_REPLY_CHANNEL || channel === MAC_LINK_JOBS_REPLY_CHANNEL;
  }

  private isAllowedTerminalNotice(channel: LinkChannel, type?: string, requested = true): boolean {
    // Only a job refusal/stop on jobs.reply may leave without useThisMac; chat replies always need the grant.
    if (!requested || channel !== MAC_LINK_JOBS_REPLY_CHANNEL) return false;
    return type === 'job.rejected' || type === 'job.stopped';
  }

  private async deadLetterIncoming(peerId: PeerDeviceId, envelope: LinkEnvelope, reason: string): Promise<boolean> {
    const urgent = !!envelope.urgent;
    const deadLettered = await this.journal.markDeadLetterIncoming(
      peerId, envelope.channel, envelope.epoch, urgent, envelope.seq, envelope.id, reason,
    );
    if (!deadLettered) return false;
    this.emit({ type: 'not-granted', deviceId: peerId, id: envelope.id, channel: envelope.channel, error: 'not_granted' });
    this.emit({ type: 'dead-letter', deviceId: peerId, id: envelope.id, channel: envelope.channel, error: reason });
    this.sendFrame(peerId, {
      kind: 'done', id: envelope.id, channel: envelope.channel, epoch: envelope.epoch,
      urgent, seq: envelope.seq, deadLetter: reason,
    });
    return true;
  }

  private async heartbeatTick(): Promise<void> {
    const now = this.clock.now();
    for (const peer of this.peersById.values()) {
      if (this.revoking.has(peer.deviceId) || this.revoked.has(peer.deviceId)) continue;
      const states = this.connected.get(peer.deviceId);
      const routeTimes = this.routeLastSeen.get(peer.deviceId);
      for (const [route, isConnected] of states ?? []) {
        const lastSeenAt = routeTimes?.get(route);
        if (!isConnected || lastSeenAt === undefined || now - lastSeenAt < PEER_SILENCE_MS) continue;
        this.markRouteUnhealthy(peer.deviceId, route);
      }
      const selected = this.selectedRoute(peer.deviceId);
      if (!selected) {
        this.pings.delete(peer.deviceId);
        continue;
      }
      let pingState = this.pings.get(peer.deviceId);
      if (!pingState || pingState.route !== selected) {
        pingState = { route: selected, outstanding: new Map(), missedPings: 0 };
        this.pings.set(peer.deviceId, pingState);
      }
      for (const [id, sentAt] of pingState.outstanding) {
        if (now - sentAt < HEARTBEAT_INTERVAL_MS) continue;
        pingState.outstanding.delete(id);
        pingState.missedPings++;
      }
      if (pingState.missedPings >= 2) {
        this.pings.delete(peer.deviceId);
        this.markRouteUnhealthy(peer.deviceId, selected);
        continue;
      }
      if (pingState.lastSentAt === undefined || now - pingState.lastSentAt >= HEARTBEAT_INTERVAL_MS) {
        const ping = { id: randomUUID(), sentAt: now };
        pingState.lastSentAt = now;
        pingState.outstanding.set(ping.id, ping.sentAt);
        selected.send(peer.deviceId, { kind: 'ping', id: ping.id, sentAt: ping.sentAt });
      }
    }
    for (const peer of this.peersById.keys()) await this.expirePending(peer);
  }

  private async expirePending(peerId: PeerDeviceId): Promise<void> {
    const epoch = this.directory.get(peerId)?.epoch;
    if (!epoch) return;
    const due = this.journal.pending(peerId).some(envelope => {
      if (envelope.epoch !== epoch) return false;
      const expiresAt = this.journal.expiresAt(peerId, envelope.epoch, envelope.id, envelope.seq);
      return expiresAt !== null && expiresAt <= this.clock.now();
    });
    if (!due) return;
    const route = this.selectedRoute(peerId);
    if (!route) return;
    const pending = this.pendingResumes.get(peerId);
    const generation = this.sendGenerations.get(peerId) ?? 0;
    if (pending?.route === route && pending.sendGeneration >= generation) return;
    await this.replayThenResume(peerId, route);
  }

  private sendFrame(peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    const paired = this.directory.get(peerId);
    if (this.closed || this.revoking.has(peerId) || this.revoked.has(peerId) || !paired || paired.revokedAt ||
        this.peerEpochs.get(peerId) !== paired.epoch) return false;
    const route = this.selectedRoute(peerId);
    return route ? route.send(peerId, frame) : false;
  }

  private markRouteUnhealthy(peerId: PeerDeviceId, route: LinkRoute): void {
    if (this.revoking.has(peerId) || this.revoked.has(peerId)) return;
    this.pings.delete(peerId);
    if (route.markUnhealthy) {
      route.markUnhealthy(peerId);
      return;
    }
    route.close(peerId);
    void this.onRouteState(route, { peerId, connected: false }).catch(() => undefined);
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
      trustSource: record.trustSource,
      grants: { ...record.grants },
      isOtherAccount: record.isOtherAccount,
      tailnetLogin: record.tailnetLogin ?? '',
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

  private clearPeerTimers(peerId: PeerDeviceId): void {
    for (const [key, timer] of this.drainRetryTimers) {
      if (!key.startsWith(`${ peerId }\u0000`)) continue;
      this.clock.clearTimeout(timer);
      this.drainRetryTimers.delete(key);
      this.retryAttempts.delete(key);
    }
  }

  private clearEphemeralOffsets(peerId: PeerDeviceId): void {
    const prefix = `${ peerId }\u0000`;
    for (const key of this.ephemeralOffsets.keys()) if (key.startsWith(prefix)) this.ephemeralOffsets.delete(key);
  }

  private ephemeralOffsetKey(peerId: PeerDeviceId, channel: LinkChannel, streamId: string): string {
    return `${ peerId }\u0000${ channel }\u0000${ streamId }`;
  }

  private recordLatency(value: number): void {
    if (!Number.isFinite(value) || value < 0) return;
    this.latencySamples.push(value);
    if (this.latencySamples.length > MAX_LATENCY_SAMPLES) this.latencySamples.shift();
  }
}
