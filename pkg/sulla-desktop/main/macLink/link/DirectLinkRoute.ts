// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Agent, type ClientRequestArgs, type IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket } from 'ws';

import type { PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import { SystemLinkClock, type LinkClock } from './LinkClock';
import { LinkHandshakeSession, type LinkTranscriptProofProvider, type LinkTransportKind } from './LinkHandshakeSession';
import { LinkWireFrameValidator } from './LinkWireFrameValidator';
import { MAC_LINK_SOCKET_PATH, type LinkRoute, type LinkRouteFrameEvent, type LinkRouteStateEvent, type LinkUpgradeEndpoint, type LinkWireFrame } from './LinkRoute';
import type { TailnetProviderRegistry, TailnetRouteProvider } from './TailnetAgentRegistry';

const CONNECT_TIMEOUT_MS = 5_000;
const INITIAL_RETRY_MS = 2_000;
const MAX_RETRY_MS = 30_000;
const MAX_FRAME_BYTES = 600 * 1024;
type Direction = 'inbound' | 'outbound';
interface SessionReady { peerId: PeerDeviceId; epoch: string; remoteIncarnation: string }
interface PeerWithAddresses extends PairedPeerRecord { addresses?: string[] }

interface DirectEndpoint {
  url: string;
  tailnet: boolean;
  host: string;
  port: number;
}

interface TailnetIdentityResolution { status: 'confirmed' | 'unavailable' | 'tagged'; login: string | null }

/** Makes ws use the injected Tailscale dialer for the dedicated plain-HTTP listener. */
class TailnetSocketAgent extends Agent {
  constructor(
    private readonly provider: TailnetRouteProvider,
    private readonly host: string,
    private readonly port: number,
  ) {
    super({ keepAlive: false, maxSockets: 1 });
  }

  createConnection(_options: ClientRequestArgs, callback?: (error: Error | null, socket?: Duplex) => void): Duplex | undefined {
    if (!callback) throw new Error('Tailscale socket callback is required.');
    void this.provider.dial(this.host, this.port, { timeoutMs: CONNECT_TIMEOUT_MS }).then(
      socket => callback(null, socket),
      error => callback(error instanceof Error ? error : new Error('Tailscale direct dial failed.')),
    );
    return undefined;
  }
}

export interface LinkReconnectSignals {
  onReconnect(listener: () => void): () => void;
}

/**
 * Direct authenticated WebSocket route. Tailnet endpoints use the injected
 * provider's userspace agent; manually paired LAN endpoints use ordinary OS
 * networking. Every address still completes the same device-key handshake.
 */
export class DirectLinkRoute implements LinkRoute, LinkUpgradeEndpoint {
  readonly kind = 'direct' as const;
  readonly priority = 100;
  private readonly desiredPeers = new Map<PeerDeviceId, PairedPeerRecord>();
  private readonly sessions = new Map<PeerDeviceId, LinkSocketSession>();
  private readonly reconnectTimers = new Map<PeerDeviceId, unknown>();
  private readonly attempts = new Map<PeerDeviceId, number>();
  private readonly frames = new Set<(event: LinkRouteFrameEvent) => void>();
  private readonly states = new Set<(event: LinkRouteStateEvent) => void>();
  private readonly unsubscribeReconnect?: () => void;
  private readonly unsubscribeTailnet?: () => void;

  constructor(
    private readonly directory: PeerDirectory,
    private readonly localDeviceId: () => PeerDeviceId,
    private readonly localIncarnation: () => string,
    private readonly proofProvider: LinkTranscriptProofProvider,
    private readonly clock: LinkClock = new SystemLinkClock(),
    reconnectSignals?: LinkReconnectSignals,
    private readonly tailnetProviders?: TailnetProviderRegistry,
  ) {
    this.unsubscribeReconnect = reconnectSignals?.onReconnect(() => this.reconnectNow());
    this.unsubscribeTailnet = tailnetProviders?.onChange?.(() => this.reconnectNow());
  }

  async open(peer: PairedPeerRecord): Promise<void> {
    const previous = this.desiredPeers.get(peer.deviceId);
    this.desiredPeers.set(peer.deviceId, peer);
    const endpointChanged = previous && (previous.dnsName !== peer.dnsName || previous.httpsPort !== peer.httpsPort ||
      previous.epoch !== peer.epoch || JSON.stringify((previous as PeerWithAddresses).addresses) !== JSON.stringify((peer as PeerWithAddresses).addresses));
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

  /** Retire a silent socket but keep the peer desired and honor the capped dial backoff. */
  markUnhealthy(peerId: PeerDeviceId): void {
    const peer = this.desiredPeers.get(peerId);
    if (!peer) return;
    const retry = this.reconnectTimers.get(peerId);
    if (retry !== undefined) this.clock.clearTimeout(retry);
    this.reconnectTimers.delete(peerId);
    const session = this.sessions.get(peerId);
    if (session) {
      this.sessions.delete(peerId);
      this.emitState({ peerId, connected: false });
      session.close();
    }
    this.scheduleDial(peer, false);
  }

  send(peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    return this.sessions.get(peerId)?.send(frame) ?? false;
  }

  async sendWithAck(peerId: PeerDeviceId, frame: LinkWireFrame): Promise<boolean> { return this.send(peerId, frame) }

  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onState(listener: (event: LinkRouteStateEvent) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }

  /** Called only by the dedicated Mac LAN/tailnet listener after Host and browser-header checks. */
  handleConnection(request: IncomingMessage, socket: WebSocket): void {
    const sourceAddress = request.socket.remoteAddress ?? '';
    const login = this.isLoopbackAddress(sourceAddress) ? this.header(request.headers['tailscale-user-login']) : null;
    const tailnet = !!login || this.isTailnetIp(sourceAddress);
    const transport: LinkTransportKind = tailnet ? 'serve' : 'lan';
    new LinkSocketSession(
      socket,
      'inbound',
      undefined,
      login,
      transport,
      sourceAddress,
      this.localDeviceId,
      this.localIncarnation,
      this.directory,
      this.proofProvider,
      this.clock,
      (session, ready) => this.installSession(session, 'inbound', ready),
      (peerId, frame) => this.emitFrame(peerId, frame, sourceAddress),
      peerId => this.sessionClosed(socket, peerId, 'inbound'),
      tailnet && !login ? () => this.tailnetIdentityForAddress(sourceAddress) : undefined,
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
    this.unsubscribeTailnet?.();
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
    if (!immediate) this.attempts.set(peer.deviceId, attempt + 1);
  }

  private dial(peer: PairedPeerRecord): void {
    if (!this.desiredPeers.has(peer.deviceId) || this.localDeviceId() >= peer.deviceId) return;
    if (this.sessions.get(peer.deviceId)?.isActive()) return;
    void this.dialCandidate(peer, this.endpoints(peer), 0);
  }

  private async dialCandidate(peer: PairedPeerRecord, endpoints: DirectEndpoint[], index: number): Promise<void> {
    if (!this.desiredPeers.has(peer.deviceId) || this.localDeviceId() >= peer.deviceId) return;
    const endpoint = endpoints[index];
    if (!endpoint) {
      this.scheduleDial(peer, false);
      return;
    }
    let socket: WebSocket;
    const transport: LinkTransportKind = endpoint.tailnet ? 'serve' : 'lan';
    let tailnetIdentity: TailnetIdentityResolution | undefined;
    try {
      const tailnetTransport = endpoint.tailnet ? await this.tailnetTransport(peer, endpoint) : undefined;
      if (endpoint.tailnet && !tailnetTransport) return this.dialCandidate(peer, endpoints, index + 1);
      const agent = tailnetTransport?.agent;
      tailnetIdentity = tailnetTransport?.identity;
      if (!this.desiredPeers.has(peer.deviceId) || this.localDeviceId() >= peer.deviceId) return;
      const url = new URL(endpoint.url);
      socket = new WebSocket(url.toString(), {
        handshakeTimeout: CONNECT_TIMEOUT_MS,
        maxPayload: MAX_FRAME_BYTES,
        ...(agent ? { agent } : {}),
      });
    } catch {
      await this.dialCandidate(peer, endpoints, index + 1);
      return;
    }
    const session = new LinkSocketSession(
      socket,
      'outbound',
      peer,
      null,
      transport,
      endpoint.host,
      this.localDeviceId,
      this.localIncarnation,
      this.directory,
      this.proofProvider,
      this.clock,
      (session, ready) => this.installSession(session, 'outbound', ready),
      (peerId, frame) => this.emitFrame(peerId, frame, endpoint.host),
      peerId => this.sessionClosed(socket, peerId, 'outbound', peer, endpoints, index),
      tailnetIdentity ? async() => tailnetIdentity! : undefined,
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
    if (!currentPeer || currentPeer.revokedAt || currentPeer.epoch !== ready.epoch) {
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
    this.emitState({ peerId, connected: true, lastSeenAt: this.clock.now(), incarnation: ready.remoteIncarnation });
  }

  private sessionClosed(
    socket: WebSocket,
    peerId: PeerDeviceId,
    direction: Direction,
    dialPeer?: PairedPeerRecord,
    endpoints: DirectEndpoint[] = [],
    endpointIndex = 0,
  ): void {
    const current = this.sessions.get(peerId);
    const wasCurrent = current?.socket === socket;
    if (wasCurrent) {
      this.sessions.delete(peerId);
      this.emitState({ peerId, connected: false });
    }
    if (!wasCurrent || direction !== 'outbound' || !this.desiredPeers.has(peerId) || this.localDeviceId() >= peerId) return;
    if (dialPeer && endpointIndex + 1 < endpoints.length) {
      void this.dialCandidate(dialPeer, endpoints, endpointIndex + 1);
      return;
    }
    const record = this.directory.get(peerId);
    if (record) this.scheduleDial(record, false);
  }

  private emitFrame(peerId: PeerDeviceId, frame: LinkWireFrame, sourceAddress?: string): void {
    for (const listener of this.frames) {
      try { listener({ peerId, frame, ...(sourceAddress ? { sourceAddress } : {}) }) } catch { /* A consumer cannot interrupt the transport. */ }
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

  private endpoints(peer: PairedPeerRecord): DirectEndpoint[] {
    const addressed = peer as PeerWithAddresses;
    const values = Array.isArray(addressed.addresses) ? addressed.addresses : [];
    const results: DirectEndpoint[] = [];
    for (const candidate of values) {
      try {
        const trimmed = candidate.trim();
        const source = trimmed.includes('://') ? trimmed : `http://${ trimmed }`;
        const parsed = new URL(source);
        if (parsed.protocol !== 'http:' || !parsed.hostname || parsed.username || parsed.password ||
            (parsed.pathname !== '/' && parsed.pathname !== '') || parsed.search || parsed.hash) continue;
        const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        const port = Number(parsed.port);
        if (!Number.isInteger(port) || port < 1 || port > 65_535 || port === peer.httpsPort) continue;
        const tailnet = this.isTailnetHost(host);
        if ((peer.pairingRoute === 'tailnet' && !tailnet) || (peer.pairingRoute === 'lan' && tailnet)) continue;
        parsed.protocol = 'ws:';
        parsed.port = String(port);
        parsed.pathname = MAC_LINK_SOCKET_PATH;
        results.push({ url: parsed.toString(), tailnet, host, port });
      } catch { /* Ignore malformed or unsafe peer addresses and try the next paired address. */ }
    }
    return results;
  }

  /** Resolve the built-in/system dialer and owner identity on every tailnet connection. */
  private async tailnetTransport(
    peer: PairedPeerRecord,
    endpoint: DirectEndpoint,
  ): Promise<{ agent: Agent; identity: TailnetIdentityResolution } | null> {
    const provider = this.tailnetProviders?.current();
    if (!provider) return null;
    try {
      const status = await provider.status();
      if (status.state !== 'ok' || status.mode === 'off') return null;
      const identity = await this.tailnetIdentity(provider, endpoint.host);
      if (identity.status === 'tagged') return null;
      if (identity.status === 'confirmed' &&
          (peer.pairingRoute !== 'tailnet' || peer.tailnetLogin === null || identity.login === null ||
           !this.sameLogin(peer.tailnetLogin, identity.login))) return null;
      return { agent: new TailnetSocketAgent(provider, endpoint.host, endpoint.port), identity };
    }
    catch { return null }
  }

  private async tailnetIdentityForAddress(address: string): Promise<TailnetIdentityResolution> {
    const provider = this.tailnetProviders?.current();
    if (!provider) return { status: 'unavailable', login: null };
    return this.tailnetIdentity(provider, address);
  }

  private async tailnetIdentity(provider: TailnetRouteProvider, address: string): Promise<TailnetIdentityResolution> {
    try {
      const peers = await provider.peers?.();
      if (!peers) return { status: 'unavailable', login: null };
      const host = this.normalizeHost(address);
      const peer = peers.find(candidate => candidate.addresses.some(value => this.normalizeHost(value) === host));
      if (!peer) return { status: 'unavailable', login: null };
      const login = peer.userLogin?.trim().toLowerCase() ?? '';
      return login ? { status: 'confirmed', login } : { status: 'tagged', login: null };
    } catch { return { status: 'unavailable', login: null } }
  }

  private sameLogin(left: string, right: string): boolean {
    return left.trim().toLowerCase() === right.trim().toLowerCase();
  }

  private normalizeHost(address: string): string {
    return address.trim().toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
  }

  private isTailnetHost(host: string): boolean {
    return host.endsWith('.ts.net') || this.isTailnetIp(host);
  }

  private isTailnetIp(host: string): boolean {
    const normalized = this.normalizeHost(host);
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const parts = normalized.split('.').map(Number);
    return parts.length === 4 && parts.every(part => Number.isInteger(part) && part >= 0 && part <= 255) &&
      parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  }

  private isLoopbackAddress(address: string): boolean {
    const normalized = this.normalizeHost(address);
    return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
  }
}

/** One WebSocket handshake and authenticated frame parser. */
class LinkSocketSession {
  private failed = false;
  private processing: Promise<void> = Promise.resolve();
  private readonly handshake: LinkHandshakeSession;
  private readonly frameValidator = new LinkWireFrameValidator();

  constructor(
    readonly socket: WebSocket,
    private readonly direction: Direction,
    private readonly expectedPeer: PairedPeerRecord | undefined,
    requestLogin: string | null,
    transport: LinkTransportKind,
    sourceAddress: string,
    localDeviceId: () => PeerDeviceId,
    localIncarnation: () => string,
    directory: PeerDirectory,
    proofProvider: LinkTranscriptProofProvider,
    clock: LinkClock,
    private readonly ready: (linkSession: LinkSocketSession, session: SessionReady) => void,
    private readonly frame: (peerId: PeerDeviceId, frame: LinkWireFrame) => void,
    private readonly closed: (peerId: PeerDeviceId) => void,
    resolveTailnetIdentity?: () => Promise<TailnetIdentityResolution>,
  ) {
    this.handshake = new LinkHandshakeSession({
      route: 'direct',
      direction,
      expectedPeer,
      requestTailnetLogin: requestLogin,
      resolveTailnetIdentity,
      transport,
      sourceAddress,
      localDeviceId,
      localIncarnation,
      directory,
      proofProvider,
      clock,
      timeoutMs: CONNECT_TIMEOUT_MS,
      send: value => this.socket.send(JSON.stringify(value)),
      ready: (peerId, epoch, remoteIncarnation) => this.ready(this, { peerId, epoch, remoteIncarnation }),
      failed: reason => this.fail(reason),
    });
    if (socket.readyState === WebSocket.OPEN) this.handshake.beginInbound();
    else socket.once('open', () => { if (this.direction === 'inbound') this.handshake.beginInbound() });
    socket.on('message', raw => {
      this.processing = this.processing.then(() => this.receive(raw)).catch(() => this.fail('Invalid link frame'));
    });
    socket.once('close', () => this.onClose());
  }

  isOpen(): boolean { return this.handshake.isAuthenticated && this.socket.readyState === WebSocket.OPEN }
  isActive(): boolean { return !this.failed && this.socket.readyState < WebSocket.CLOSING }

  beginOutbound(): void {
    if (this.failed) return;
    this.handshake.beginOutbound();
  }

  send(frame: LinkWireFrame): boolean {
    if (!this.isOpen()) return false;
    try { this.socket.send(JSON.stringify(frame)); return true } catch { return false }
  }

  close(): void {
    if (this.failed) return;
    this.failed = true;
    this.handshake.close();
    try { this.socket.close(1000, 'Link closed') } catch { this.socket.terminate() }
  }

  private async receive(raw: unknown): Promise<void> {
    if (this.failed) return;
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    if (Buffer.byteLength(text) > MAX_FRAME_BYTES) return this.fail('Link frame too large');
    let parsed: unknown;
    try { parsed = JSON.parse(text) } catch { return this.fail('Malformed link frame') }
    const control = await this.handshake.receive(parsed);
    if (control || this.failed) return;
    const peerId = this.handshake.remoteDeviceId;
    if (!this.handshake.isAuthenticated || !peerId) return this.fail('Application frame before authentication');
    if (this.frameValidator.isValid(parsed)) this.frame(peerId, parsed);
  }

  private fail(reason: string): void {
    if (this.failed) return;
    this.failed = true;
    this.handshake.close();
    try { this.socket.close(1008, reason.slice(0, 120)) } catch { this.socket.terminate() }
  }

  private onClose(): void {
    this.handshake.close();
    this.failed = true;
    // A failed TCP/WebSocket connect can close before the outbound hello runs,
    // so peerId has not been authenticated/assigned yet. The expected paired
    // peer is still safe to use for retry bookkeeping (but not for trust).
    const retryPeerId = this.handshake.remoteDeviceId ?? this.expectedPeer?.deviceId;
    if (retryPeerId) this.closed(retryPeerId);
  }
}
