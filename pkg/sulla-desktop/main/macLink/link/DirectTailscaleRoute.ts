// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';

import { MAC_LINK_SIGNATURE_PURPOSE, type PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory } from '../PeerDirectory';
import { SystemLinkClock, type LinkClock } from './LinkClock';
import type { LinkRoute, LinkRouteFrameEvent, LinkRouteStateEvent, LinkUpgradeEndpoint, LinkWireFrame } from './LinkRoute';

const LINK_PATH = '/api/remote/v1/link';
const CONNECT_TIMEOUT_MS = 5_000;
const INITIAL_RETRY_MS = 250;
const MAX_RETRY_MS = 5_000;
const MAX_FRAME_BYTES = 600 * 1024;

interface HelloFrame { kind: 'hello'; deviceId: string; nonce: string; tailnetLogin: string; route: 'direct'; epoch: string; purpose: string }
interface ProofFrame { kind: 'proof'; deviceId: string; nonce: string; signature: string; route: 'direct'; epoch: string; purpose: string }
type Direction = 'inbound' | 'outbound';
interface SessionReady { peerId: PeerDeviceId; epoch: string }

export interface LinkReconnectSignals {
  onReconnect(listener: () => void): () => void;
}

/** Direct TLS WebSocket route through the peer's Tailscale Serve HTTPS listener. */
export class DirectTailscaleRoute implements LinkRoute, LinkUpgradeEndpoint {
  readonly kind = 'direct' as const;
  readonly priority = 100;
  private readonly desiredPeers = new Map<PeerDeviceId, PairedPeerRecord>();
  private readonly sessions = new Map<PeerDeviceId, LinkSocketSession>();
  private readonly reconnectTimers = new Map<PeerDeviceId, unknown>();
  private readonly attempts = new Map<PeerDeviceId, number>();
  private readonly frames = new Set<(event: LinkRouteFrameEvent) => void>();
  private readonly states = new Set<(event: LinkRouteStateEvent) => void>();
  private readonly unsubscribeReconnect?: () => void;

  constructor(
    private readonly directory: PeerDirectory,
    private readonly authenticator: PeerAuthenticator,
    private readonly localDeviceId: () => PeerDeviceId,
    private readonly clock: LinkClock = new SystemLinkClock(),
    reconnectSignals?: LinkReconnectSignals,
  ) {
    this.unsubscribeReconnect = reconnectSignals?.onReconnect(() => this.reconnectNow());
  }

  async open(peer: PairedPeerRecord): Promise<void> {
    const previous = this.desiredPeers.get(peer.deviceId);
    this.desiredPeers.set(peer.deviceId, peer);
    const endpointChanged = previous && (previous.dnsName !== peer.dnsName || previous.httpsPort !== peer.httpsPort || previous.epoch !== peer.epoch);
    if (endpointChanged) {
      const session = this.sessions.get(peer.deviceId);
      if (session) {
        this.sessions.delete(peer.deviceId);
        this.emitState({ peerId: peer.deviceId, connected: false });
        session.close();
      }
    }
    // Stable tie-break: only the lexically lower Sulla device id dials. The
    // higher id accepts that connection through its authenticated server path.
    if (this.localDeviceId() < peer.deviceId) this.scheduleDial(peer, true);
  }

  close(peerId: PeerDeviceId): void {
    this.desiredPeers.delete(peerId);
    const retry = this.reconnectTimers.get(peerId);
    if (retry) this.clock.clearTimeout(retry);
    this.reconnectTimers.delete(peerId);
    this.attempts.delete(peerId);
    const session = this.sessions.get(peerId);
    if (session) {
      this.sessions.delete(peerId);
      this.emitState({ peerId, connected: false });
      session.close();
    }
  }

  send(peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    return this.sessions.get(peerId)?.send(frame) ?? false;
  }

  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onState(listener: (event: LinkRouteStateEvent) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }

  /** Called only by RemoteAccessServer after its existing noServer upgrade accepts this exact path. */
  handleConnection(request: IncomingMessage, socket: WebSocket): void {
    const login = this.header(request.headers['tailscale-user-login']);
    if (!login) {
      socket.close(1008, 'Missing Tailscale identity');
      return;
    }
    new LinkSocketSession(
      socket,
      'inbound',
      undefined,
      login,
      this.localDeviceId,
      this.directory,
      this.authenticator,
      this.clock,
      (session, ready) => this.installSession(session, 'inbound', ready),
      (peerId, frame) => this.emitFrame(peerId, frame),
      peerId => this.sessionClosed(socket, peerId, 'inbound'),
    );
  }

  /** Wake/network monitor hook. The worker keeps its own capped retry after failures. */
  reconnectNow(): void {
    for (const [peerId, peer] of this.desiredPeers) {
      const session = this.sessions.get(peerId);
      if (session) {
        this.sessions.delete(peerId);
        this.emitState({ peerId, connected: false });
        session.close();
      }
      if (this.localDeviceId() < peerId) this.scheduleDial(peer, true);
    }
  }

  shutdown(): void {
    this.unsubscribeReconnect?.();
    for (const peerId of [...this.desiredPeers.keys()]) this.close(peerId);
    this.frames.clear();
    this.states.clear();
  }

  private scheduleDial(peer: PairedPeerRecord, immediate: boolean): void {
    if (!this.desiredPeers.has(peer.deviceId) || this.localDeviceId() >= peer.deviceId) return;
    if (this.sessions.get(peer.deviceId)?.isActive()) return;
    const old = this.reconnectTimers.get(peer.deviceId);
    if (old) this.clock.clearTimeout(old);
    const attempt = this.attempts.get(peer.deviceId) ?? 0;
    const base = immediate ? 0 : Math.min(MAX_RETRY_MS, INITIAL_RETRY_MS * 2 ** Math.min(attempt, 5));
    const jitter = immediate ? 0 : 0.75 + this.clock.random() * 0.5;
    const delay = Math.min(MAX_RETRY_MS, Math.round(base * jitter));
    const timer = this.clock.setTimeout(() => {
      this.reconnectTimers.delete(peer.deviceId);
      this.dial(peer);
    }, delay);
    this.reconnectTimers.set(peer.deviceId, timer);
  }

  private dial(peer: PairedPeerRecord): void {
    if (!this.desiredPeers.has(peer.deviceId) || this.localDeviceId() >= peer.deviceId) return;
    if (this.sessions.get(peer.deviceId)?.isActive()) return;
    const hostname = peer.dnsName.trim();
    if (!/^[a-z0-9.-]+$/i.test(hostname) || hostname.startsWith('.') || hostname.endsWith('.')) {
      this.attempts.set(peer.deviceId, (this.attempts.get(peer.deviceId) ?? 0) + 1);
      this.scheduleDial(peer, false);
      return;
    }
    const port = Number(peer.httpsPort);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      this.attempts.set(peer.deviceId, (this.attempts.get(peer.deviceId) ?? 0) + 1);
      this.scheduleDial(peer, false);
      return;
    }
    const socket = new WebSocket(`wss://${ hostname }:${ port }${ LINK_PATH }`, { handshakeTimeout: CONNECT_TIMEOUT_MS, maxPayload: MAX_FRAME_BYTES });
    const session = new LinkSocketSession(
      socket,
      'outbound',
      peer,
      null,
      this.localDeviceId,
      this.directory,
      this.authenticator,
      this.clock,
      (session, ready) => this.installSession(session, 'outbound', ready),
      (peerId, frame) => this.emitFrame(peerId, frame),
      peerId => this.sessionClosed(socket, peerId, 'outbound'),
    );
    this.sessions.set(peer.deviceId, session);
    socket.once('open', () => session.beginOutbound());
    socket.once('error', () => session.close());
  }

  private installSession(session: LinkSocketSession, direction: Direction, ready: SessionReady): void {
    const socket = session.socket;
    const peerId = ready.peerId;
    const localId = this.localDeviceId();
    if ((direction === 'inbound' && localId < peerId) || (direction === 'outbound' && localId > peerId)) {
      socket.close(1008, 'Non-preferred connection direction');
      return;
    }
    const currentPeer = this.directory.get(peerId);
    if (!currentPeer || currentPeer.epoch !== ready.epoch) {
      socket.close(1008, 'Peer is not paired');
      return;
    }
    const old = this.sessions.get(peerId);
    if (old && old.socket !== socket) old.close();
    this.sessions.set(peerId, session);
    this.attempts.delete(peerId);
    const retry = this.reconnectTimers.get(peerId);
    if (retry) this.clock.clearTimeout(retry);
    this.reconnectTimers.delete(peerId);
    this.emitState({ peerId, connected: true, lastSeenAt: this.clock.now() });
  }

  private sessionClosed(socket: WebSocket, peerId: PeerDeviceId, direction: Direction): void {
    const current = this.sessions.get(peerId);
    const wasCurrent = current?.socket === socket;
    if (wasCurrent) {
      this.sessions.delete(peerId);
      this.emitState({ peerId, connected: false });
    }
    if (!wasCurrent || direction !== 'outbound' || !this.desiredPeers.has(peerId) || this.localDeviceId() >= peerId) return;
    this.attempts.set(peerId, (this.attempts.get(peerId) ?? 0) + 1);
    const record = this.directory.get(peerId);
    if (record) this.scheduleDial(record, false);
  }

  private emitFrame(peerId: PeerDeviceId, frame: LinkWireFrame): void {
    for (const listener of this.frames) {
      try { listener({ peerId, frame }) } catch { /* A consumer cannot interrupt the transport. */ }
    }
  }

  private emitState(event: LinkRouteStateEvent): void {
    for (const listener of this.states) {
      try { listener(event) } catch { /* A consumer cannot interrupt the transport. */ }
    }
  }

  private header(value: string | string[] | undefined): string | null {
    const first = Array.isArray(value) ? value[0] : value;
    const login = typeof first === 'string' ? first.trim().toLowerCase() : '';
    return login || null;
  }
}

/** One WebSocket handshake and authenticated frame parser. */
class LinkSocketSession {
  private peerId?: PeerDeviceId;
  private localNonce?: string;
  private remoteNonce?: string;
  private remoteEpoch?: string;
  private remoteLogin: string | null = null;
  private authenticated = false;
  private failed = false;
  private processing: Promise<void> = Promise.resolve();
  private timeout: unknown;

  constructor(
    readonly socket: WebSocket,
    private readonly direction: Direction,
    private readonly expectedPeer: PairedPeerRecord | undefined,
    private readonly requestLogin: string | null,
    private readonly localDeviceId: () => PeerDeviceId,
    private readonly directory: PeerDirectory,
    private readonly authenticator: PeerAuthenticator,
    private readonly clock: LinkClock,
    private readonly ready: (linkSession: LinkSocketSession, session: SessionReady) => void,
    private readonly frame: (peerId: PeerDeviceId, frame: LinkWireFrame) => void,
    private readonly closed: (peerId: PeerDeviceId) => void,
  ) {
    if (socket.readyState === WebSocket.OPEN) this.armHandshakeTimeout();
    else socket.once('open', () => this.armHandshakeTimeout());
    socket.on('message', raw => {
      this.processing = this.processing.then(() => this.receive(raw)).catch(() => this.fail('Invalid link frame'));
    });
    socket.once('close', () => this.onClose());
  }

  isOpen(): boolean { return this.authenticated && this.socket.readyState === WebSocket.OPEN }
  isActive(): boolean { return !this.failed && this.socket.readyState < WebSocket.CLOSING }

  beginOutbound(): void {
    if (this.direction !== 'outbound' || !this.expectedPeer || this.failed) return;
    this.peerId = this.expectedPeer.deviceId;
    this.localNonce = this.authenticator.createChallenge();
    this.sendHello(this.expectedPeer.tailnetLogin, this.expectedPeer.epoch);
  }

  send(frame: LinkWireFrame): boolean {
    if (!this.isOpen()) return false;
    try { this.socket.send(JSON.stringify(frame)); return true } catch { return false }
  }

  close(): void {
    if (this.failed) return;
    this.failed = true;
    this.clock.clearTimeout(this.timeout);
    try { this.socket.close(1000, 'Link closed') } catch { this.socket.terminate() }
  }

  private async receive(raw: unknown): Promise<void> {
    if (this.failed) return;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) return this.fail('Link frame too large');
    let parsed: unknown;
    try { parsed = JSON.parse(text) } catch { return this.fail('Malformed link frame') }
    if (parsed && typeof parsed === 'object' && (parsed as { kind?: string }).kind === 'hello') return this.onHello(parsed as HelloFrame);
    if (parsed && typeof parsed === 'object' && (parsed as { kind?: string }).kind === 'proof') return this.onProof(parsed as ProofFrame);
    if (!this.authenticated || !this.peerId) return this.fail('Application frame before authentication');
    if (this.isWireFrame(parsed)) this.frame(this.peerId, parsed);
  }

  private armHandshakeTimeout(): void {
    if (this.failed || this.authenticated) return;
    this.timeout = this.clock.setTimeout(() => this.fail('Handshake timeout'), CONNECT_TIMEOUT_MS);
  }

  private async onHello(hello: HelloFrame): Promise<void> {
    if (!this.validHello(hello) || hello.deviceId === this.localDeviceId()) return this.fail('Invalid peer challenge');
    if (this.expectedPeer && hello.deviceId !== this.expectedPeer.deviceId) return this.fail('Unexpected peer identity');
    if (this.peerId && this.peerId !== hello.deviceId) return this.fail('Peer identity changed during handshake');
    const record = this.directory.get(hello.deviceId);
    if (!record || record.revokedAt || record.epoch !== hello.epoch) return this.fail('Peer is not paired in this epoch');
    const peerId = hello.deviceId;
    const remoteNonce = hello.nonce;
    this.peerId = peerId;
    this.remoteNonce = remoteNonce;
    this.remoteEpoch = hello.epoch;
    this.remoteLogin = typeof hello.tailnetLogin === 'string' ? hello.tailnetLogin.trim().toLowerCase() : null;
    if (!this.localNonce) {
      this.localNonce = this.authenticator.createChallenge();
      this.sendHello(record.tailnetLogin, record.epoch);
    }
    const signature = await this.authenticator.prove({
      nonce: remoteNonce,
      localDeviceId: this.localDeviceId(),
      peerDeviceId: peerId,
      route: 'direct',
      epoch: record.epoch,
    });
    if (this.failed) return;
    try {
      this.socket.send(JSON.stringify({
        kind: 'proof', deviceId: this.localDeviceId(), nonce: remoteNonce, signature,
        route: 'direct', epoch: record.epoch, purpose: MAC_LINK_SIGNATURE_PURPOSE,
      }));
    }
    catch { this.fail('Unable to send link proof') }
  }

  private async onProof(proof: ProofFrame): Promise<void> {
    const peerId = this.peerId;
    const nonce = this.localNonce;
    const epoch = this.remoteEpoch;
    if (!peerId || !nonce || !epoch || proof.deviceId !== peerId || proof.nonce !== nonce || proof.epoch !== epoch ||
        proof.route !== 'direct' || proof.purpose !== MAC_LINK_SIGNATURE_PURPOSE || typeof proof.signature !== 'string') {
      return this.fail('Invalid peer proof');
    }
    const tailnetLogin = this.direction === 'inbound' ? this.requestLogin : this.remoteLogin;
    if (!tailnetLogin) return this.fail('Missing peer Tailscale identity');
    const verified = await this.authenticator.verify({
      deviceId: peerId,
      localDeviceId: this.localDeviceId(),
      nonce,
      signature: proof.signature,
      route: 'direct',
      epoch,
      tailnetLogin,
    });
    if (this.failed) return;
    if (!verified || verified.deviceId !== peerId || verified.epoch !== epoch) return this.fail('Peer proof refused');
    this.remoteLogin = tailnetLogin;
    this.authenticated = true;
    this.clock.clearTimeout(this.timeout);
    this.ready(this, { peerId, epoch });
  }

  private sendHello(tailnetLogin: string, epoch: string): void {
    if (!this.localNonce) return;
    const hello: HelloFrame = {
      kind: 'hello', deviceId: this.localDeviceId(), nonce: this.localNonce, tailnetLogin,
      route: 'direct', epoch, purpose: MAC_LINK_SIGNATURE_PURPOSE,
    };
    try { this.socket.send(JSON.stringify(hello)) } catch { this.fail('Unable to send link challenge') }
  }

  private validHello(value: HelloFrame): boolean {
    return value?.kind === 'hello' && typeof value.deviceId === 'string' && value.deviceId.length > 0 &&
      typeof value.nonce === 'string' && value.nonce.length >= 16 && value.nonce.length <= 512 &&
      typeof value.tailnetLogin === 'string' && value.tailnetLogin.length > 0 &&
      value.route === 'direct' && typeof value.epoch === 'string' && value.epoch.length > 0 &&
      value.purpose === MAC_LINK_SIGNATURE_PURPOSE;
  }

  private isWireFrame(value: unknown): value is LinkWireFrame {
    if (!value || typeof value !== 'object') return false;
    const frame = value as Record<string, unknown>;
    if (frame.kind === 'env') {
      const envelope = frame.envelope as Record<string, unknown> | null;
      return !!envelope && typeof envelope === 'object' && typeof envelope.id === 'string' &&
        typeof envelope.channel === 'string' && typeof envelope.type === 'string' &&
        Number.isSafeInteger(envelope.seq) && Number(envelope.seq) > 0 &&
        typeof envelope.epoch === 'string' && envelope.epoch.length > 0 &&
        (envelope.urgent === undefined || typeof envelope.urgent === 'boolean') &&
        typeof envelope.from === 'string' && typeof envelope.to === 'string' &&
        typeof envelope.sentAt === 'number' && Object.prototype.hasOwnProperty.call(envelope, 'body');
    }
    if (frame.kind === 'ack') {
      return typeof frame.channel === 'string' && Number.isSafeInteger(frame.seq) &&
        Number(frame.seq) > 0 && typeof frame.id === 'string' && typeof frame.epoch === 'string' &&
        frame.epoch.length > 0 && (frame.urgent === undefined || typeof frame.urgent === 'boolean');
    }
    if (frame.kind === 'done') {
      return typeof frame.id === 'string' && typeof frame.channel === 'string' &&
        typeof frame.epoch === 'string' && frame.epoch.length > 0 && Number.isSafeInteger(frame.seq) &&
        Number(frame.seq) > 0 && (frame.urgent === undefined || typeof frame.urgent === 'boolean') &&
        (frame.deadLetter === undefined || typeof frame.deadLetter === 'string');
    }
    if (frame.kind === 'eph') {
      const ephemeral = frame.frame as Record<string, unknown> | null;
      const body = ephemeral?.body as Record<string, unknown> | null;
      return !!ephemeral && typeof ephemeral === 'object' && typeof ephemeral.channel === 'string' &&
        typeof ephemeral.type === 'string' && typeof ephemeral.from === 'string' &&
        typeof ephemeral.to === 'string' && typeof ephemeral.sentAt === 'number' &&
        !!body && typeof body === 'object' && typeof body.streamId === 'string' &&
        Number.isSafeInteger(body.offset) && Number(body.offset) >= 0 &&
        Object.prototype.hasOwnProperty.call(ephemeral, 'body');
    }
    if (frame.kind === 'ping' || frame.kind === 'pong') {
      return typeof frame.id === 'string' && typeof frame.sentAt === 'number';
    }
    if (frame.kind === 'resume') {
      if (!frame.stored || typeof frame.stored !== 'object' || Array.isArray(frame.stored)) return false;
      const validWatermarks = (value: unknown): value is Record<string, number> => !!value &&
        typeof value === 'object' && !Array.isArray(value) &&
        Object.values(value as Record<string, unknown>).every(item => Number.isSafeInteger(item) && Number(item) >= 0);
      const validDeadLetters = (value: unknown): boolean => !!value && typeof value === 'object' && !Array.isArray(value) &&
        Object.values(value as Record<string, unknown>).every(items => Array.isArray(items) && items.every(item => !!item &&
          typeof item === 'object' && Number.isSafeInteger((item as Record<string, unknown>).seq) &&
          Number((item as Record<string, unknown>).seq) > 0 && typeof (item as Record<string, unknown>).error === 'string'));
      return validWatermarks(frame.stored) && (frame.consumed === undefined || validWatermarks(frame.consumed)) &&
        (frame.deadLetters === undefined || validDeadLetters(frame.deadLetters));
    }
    return false;
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.authenticated = false;
    this.clock.clearTimeout(this.timeout);
    try { this.socket.close(1008, reason.slice(0, 120)) } catch { this.socket.terminate() }
  }

  private onClose(): void {
    this.clock.clearTimeout(this.timeout);
    this.failed = true;
    // A failed TCP/WebSocket connect can close before the outbound hello runs,
    // so peerId has not been authenticated/assigned yet. The expected paired
    // peer is still safe to use for retry bookkeeping (but not for trust).
    const retryPeerId = this.peerId ?? this.expectedPeer?.deviceId;
    if (retryPeerId) this.closed(retryPeerId);
  }
}
