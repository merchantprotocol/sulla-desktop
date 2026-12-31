// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkPeer, PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import { CloudRelayLinkRoute } from '../cloudRoute/CloudRelayLinkRoute';
import { SystemLinkClock, type LinkClock } from './LinkClock';
import { LinkHandshakeSession, type LinkTranscriptProofProvider } from './LinkHandshakeSession';
import { LinkWireFrameValidator } from './LinkWireFrameValidator';
import type { LinkRoute, LinkRouteFrameEvent, LinkRouteStateEvent, LinkWireFrame } from './LinkRoute';

const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
type CloudRouteFactory = (peerId: PeerDeviceId) => CloudRelayLinkRoute;

interface PeerConnection {
  peer: PairedPeerRecord;
  route: CloudRelayLinkRoute;
  direction: 'inbound' | 'outbound';
  handshake?: LinkHandshakeSession;
  transportUp: boolean;
  authenticated: boolean;
  connecting: boolean;
  handshakeStarted: boolean;
  closed: boolean;
  attempts: number;
  retryTimer?: unknown;
  frameUnsubscribe?: () => void;
  stateUnsubscribe?: () => void;
  rttMs?: number;
  receiveTail: Promise<void>;
}

/** Adapts S5's one-peer Cloud transport to LinkRoute and applies the same paired-key handshake as direct. */
export class CloudRelayLinkRouteAdapter implements LinkRoute {
  readonly kind = 'cloud' as const;
  readonly priority = 50;

  private readonly peers = new Map<PeerDeviceId, PeerConnection>();
  private readonly frames = new Set<(event: LinkRouteFrameEvent) => void>();
  private readonly states = new Set<(event: LinkRouteStateEvent) => void>();
  private readonly validator = new LinkWireFrameValidator();

  constructor(
    private readonly directory: PeerDirectory,
    private readonly localDeviceId: () => PeerDeviceId,
    private readonly localIncarnation: () => string,
    private readonly proofProvider: LinkTranscriptProofProvider,
    private readonly clock: LinkClock = new SystemLinkClock(),
    private readonly createRoute: CloudRouteFactory = () => new CloudRelayLinkRoute(directory),
  ) {}

  async open(peer: PairedPeerRecord): Promise<void> {
    const current = this.peers.get(peer.deviceId);
    if (current && !current.closed && current.peer.epoch === peer.epoch) {
      current.peer = peer;
      if (!current.transportUp && !current.connecting && current.retryTimer === undefined) await this.connect(current);
      return;
    }
    this.close(peer.deviceId);
    const connection: PeerConnection = {
      peer,
      route: this.createRoute(peer.deviceId),
      // Every Cloud endpoint dials the relay, but only one paired Mac
      // initiates the route-independent proof so both peers share one session.
      direction: this.localDeviceId() < peer.deviceId ? 'outbound' : 'inbound',
      transportUp: false,
      authenticated: false,
      connecting: true,
      handshakeStarted: false,
      closed: false,
      attempts: 0,
      receiveTail: Promise.resolve(),
    };
    this.peers.set(peer.deviceId, connection);
    connection.frameUnsubscribe = connection.route.onFrame(frame => {
      connection.receiveTail = connection.receiveTail.then(() => this.receive(connection, frame)).catch(() => this.fail(connection));
    });
    connection.stateUnsubscribe = connection.route.onState(state => this.onTransportState(connection, state));
    await this.connect(connection);
  }

  close(peerId: PeerDeviceId): void {
    const connection = this.peers.get(peerId);
    if (!connection) return;
    this.peers.delete(peerId);
    connection.closed = true;
    if (connection.retryTimer !== undefined) this.clock.clearTimeout(connection.retryTimer);
    connection.handshake?.close();
    connection.frameUnsubscribe?.();
    connection.stateUnsubscribe?.();
    connection.route.dispose();
    if (connection.authenticated) this.emitState({ peerId, connected: false });
    connection.authenticated = false;
  }

  /** Close a silent relay session and keep the route's capped reconnect policy. */
  markUnhealthy(peerId: PeerDeviceId): void {
    const connection = this.peers.get(peerId);
    if (connection) this.fail(connection);
  }

  send(peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    const connection = this.peers.get(peerId);
    if (!connection || connection.closed || !connection.transportUp || !connection.authenticated) return false;
    void this.sendWithAck(peerId, frame);
    return true;
  }

  async sendWithAck(peerId: PeerDeviceId, frame: LinkWireFrame): Promise<boolean> {
    const connection = this.peers.get(peerId);
    if (!connection || connection.closed || !connection.transportUp || !connection.authenticated) return false;
    try {
      await connection.route.send(frame as unknown as Record<string, unknown>);
      return !connection.closed && connection.authenticated;
    } catch {
      this.fail(connection);
      return false;
    }
  }

  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onState(listener: (event: LinkRouteStateEvent) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }

  private async connect(connection: PeerConnection): Promise<void> {
    if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection) return;
    connection.transportUp = false;
    connection.authenticated = false;
    connection.connecting = true;
    connection.handshakeStarted = false;
    connection.handshake?.close();
    connection.handshake = new LinkHandshakeSession({
      route: 'cloud',
      direction: connection.direction,
      expectedPeer: connection.peer,
      requestTailnetLogin: null,
      transport: 'cloud',
      sourceAddress: '',
      localDeviceId: this.localDeviceId,
      localIncarnation: this.localIncarnation,
      directory: this.directory,
      proofProvider: this.proofProvider,
      clock: this.clock,
      timeoutMs: 15_000,
      send: frame => connection.route.send(frame as unknown as Record<string, unknown>),
      ready: (peerId, epoch, remoteIncarnation) => {
        const paired = this.directory.get(peerId);
        if (connection.closed || peerId !== connection.peer.deviceId || epoch !== connection.peer.epoch ||
            !paired || paired.revokedAt || paired.epoch !== epoch) return this.fail(connection);
        connection.authenticated = true;
        connection.attempts = 0;
        if (connection.retryTimer !== undefined) this.clock.clearTimeout(connection.retryTimer);
        connection.retryTimer = undefined;
        this.emitState({ peerId, connected: true, lastSeenAt: this.clock.now(), rttMs: connection.rttMs, incarnation: remoteIncarnation });
      },
      failed: () => this.fail(connection),
    });
    try {
      await connection.route.connect(this.toLinkPeer(connection.peer));
      if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection) return;
      connection.connecting = false;
      if (connection.transportUp) this.startHandshake(connection);
      else this.scheduleReconnect(connection);
    } catch {
      connection.connecting = false;
      this.scheduleReconnect(connection);
    }
  }

  private onTransportState(connection: PeerConnection, state: { state: 'up' | 'down'; rttMs?: number; reason?: string }): void {
    if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection) return;
    if (state.rttMs !== undefined) connection.rttMs = state.rttMs;
    if (state.state === 'up') {
      connection.transportUp = true;
      this.startHandshake(connection);
      return;
    }
    if (state.reason === 'connecting') {
      connection.transportUp = false;
      return;
    }
    const wasAuthenticated = connection.authenticated;
    connection.transportUp = false;
    connection.authenticated = false;
    connection.handshakeStarted = false;
    connection.handshake?.close();
    if (wasAuthenticated) this.emitState({ peerId: connection.peer.deviceId, connected: false });
    if (!connection.connecting && state.reason !== 'connecting' && state.reason !== 'closed') this.scheduleReconnect(connection);
  }

  private startHandshake(connection: PeerConnection): void {
    if (!connection.transportUp || connection.authenticated || connection.handshakeStarted || !connection.handshake || connection.closed) return;
    connection.handshakeStarted = true;
    if (connection.direction === 'outbound') connection.handshake.beginOutbound();
    else connection.handshake.beginInbound();
  }

  private async receive(connection: PeerConnection, frame: unknown): Promise<void> {
    if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection) return;
    const consumed = await connection.handshake?.receive(frame);
    if (consumed || !connection.authenticated || !this.validator.isValid(frame)) return;
    for (const listener of this.frames) {
      try { listener({ peerId: connection.peer.deviceId, frame }) } catch { /* isolate link consumers */ }
    }
  }

  private fail(connection: PeerConnection): void {
    if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection) return;
    const wasAuthenticated = connection.authenticated;
    connection.authenticated = false;
    connection.transportUp = false;
    connection.connecting = false;
    connection.handshake?.close();
    connection.route.close();
    if (wasAuthenticated) this.emitState({ peerId: connection.peer.deviceId, connected: false });
    this.scheduleReconnect(connection);
  }

  private scheduleReconnect(connection: PeerConnection): void {
    if (connection.closed || this.peers.get(connection.peer.deviceId) !== connection || connection.retryTimer !== undefined) return;
    const exponent = Math.min(connection.attempts, 5);
    const base = Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** exponent);
    const delay = Math.round(base * (0.75 + this.clock.random() * 0.5));
    connection.attempts++;
    connection.retryTimer = this.clock.setTimeout(() => {
      connection.retryTimer = undefined;
      void this.connect(connection);
    }, Math.min(MAX_RETRY_MS, delay));
  }

  private toLinkPeer(peer: PairedPeerRecord): LinkPeer {
    return {
      deviceId: peer.deviceId,
      name: peer.name,
      platform: peer.platform,
      keyFingerprint: peer.keyFingerprint,
      trustSource: peer.trustSource,
      grants: { ...peer.grants },
      isOtherAccount: peer.isOtherAccount,
      tailnetLogin: peer.tailnetLogin ?? '',
      pairedAt: peer.pairedAt,
      online: false,
      route: 'offline',
      lastSeenAt: 0,
    };
  }

  private emitState(event: LinkRouteStateEvent): void {
    for (const listener of this.states) {
      try { listener(event) } catch { /* isolate link consumers */ }
    }
  }
}
