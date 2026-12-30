// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'crypto';

import { getDesktopDeviceId } from '../../deviceIdentity';
import { cloudRequest, isCloudSignedIn } from '../../cloud/cloudFetch';
import { getCloudPreferences } from '../../cloud/cloudSettings';
import { clientIdFromPublicKey } from '../../cloud/secureChannelProtocol';
import { desktopDeviceIdentity } from '../../cloud/device/DesktopDeviceIdentity';
import { getDevicePublicKey } from '../../cloud/deviceKey';
import { getCurrentUserId } from '../../sullaCloudAuth';

const MAX_SIGNED_FRAME_BYTES = 256 * 1024;
const OPEN_TIMEOUT_MS = 15_000;
const HEARTBEAT_MS = 20_000;
const STALE_SOCKET_MS = 50_000;

export interface CloudChannelSocket {
  readonly readyState: number;
  addEventListener(type: string, listener: (event: any) => void): void;
  send(data: string): void;
  close(): void;
}

export interface CloudChannelTicketIssuer {
  issue(destinationDeviceId: string, clientId: string): Promise<string>;
}

export interface DesktopChannelClientIdentity {
  localDeviceId(): Promise<string>;
  publicKey(): Promise<string>;
  sign(message: string): Promise<string>;
}

export type DesktopChannelState = 'connecting' | 'connected' | 'down';

/** Requests one-time Cloud tickets for a destination DesktopChannel; credentials stay in the main-process Cloud client. */
export class CloudDesktopChannelTicketIssuer implements CloudChannelTicketIssuer {
  async issue(destinationDeviceId: string, clientId: string): Promise<string> {
    if (!await isCloudSignedIn() || !await getCurrentUserId()) throw new Error('Not signed in to Sulla Cloud');
    if (!(await getCloudPreferences()).remoteAccess) throw new Error('Sulla Cloud Remote Access is disabled');
    const response = await cloudRequest('POST', '/desktop-channel/tickets', {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: destinationDeviceId, role: 'client', clientId }),
    });
    const body = await response.json().catch(() => ({})) as { url?: unknown; error?: unknown };
    if (!response.ok || typeof body.url !== 'string' || body.url.length > 4096) {
      throw new Error(typeof body.error === 'string' ? body.error : `Cloud client ticket request failed (${ response.status })`);
    }
    return body.url;
  }
}

/** Uses this Desktop's stable device key as the paired Cloud client identity. */
export class DesktopDeviceChannelIdentity implements DesktopChannelClientIdentity {
  localDeviceId(): Promise<string> { return getDesktopDeviceId() }
  publicKey(): Promise<string> { return getDevicePublicKey() }
  sign(message: string): Promise<string> { return desktopDeviceIdentity().signBytes(Buffer.from(message, 'utf8')) }
}

/** Single-use client socket for one destination Mac, signing every MacLink frame with this Desktop's pinned device key. */
export class DesktopChannelClient {
  private socket: CloudChannelSocket | null = null;
  private connecting: Promise<void> | null = null;
  private clientId = '';
  private localDeviceId = '';
  private generation = 0;
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private state: DesktopChannelState = 'down';
  private lastPingAt = 0;
  private lastPongAt = 0;
  private rtt: number | undefined;
  private readonly frameListeners = new Set<(frame: unknown) => void>();
  private readonly stateListeners = new Set<(state: DesktopChannelState) => void>();
  private readonly rttListeners = new Set<(rttMs: number) => void>();

  constructor(
    private readonly destinationDeviceId: string,
    private readonly tickets: CloudChannelTicketIssuer = new CloudDesktopChannelTicketIssuer(),
    private readonly identity: DesktopChannelClientIdentity = new DesktopDeviceChannelIdentity(),
    private readonly openSocket: (url: string) => CloudChannelSocket = url => new WebSocket(url),
  ) {}

  rttMs(): number | undefined { return this.rtt }

  onFrame(listener: (frame: unknown) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onState(listener: (state: DesktopChannelState) => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  onRtt(listener: (rttMs: number) => void): () => void {
    this.rttListeners.add(listener);
    return () => this.rttListeners.delete(listener);
  }

  async connect(): Promise<void> {
    if (this.socket?.readyState === 1) return;
    if (this.connecting) return this.connecting;
    const generation = ++this.generation;
    this.setState('connecting');
    const task = this.open(generation).finally(() => { if (this.connecting === task) this.connecting = null });
    this.connecting = task;
    return task;
  }

  async send(frame: unknown): Promise<void> {
    const socket = this.socket;
    if (!socket || socket.readyState !== 1) throw new Error('Cloud client socket is down');
    const publicKey = await this.identity.publicKey();
    const clientId = clientIdFromPublicKey(publicKey);
    if (this.clientId && this.clientId !== clientId) throw new Error('Cloud client identity changed; reconnect required');
    const body = { type: 'mac_link', to: this.destinationDeviceId, frame };
    const signed = JSON.stringify({
      v: 1,
      deviceId: this.destinationDeviceId,
      clientId,
      ts: Date.now(),
      nonce: crypto.randomBytes(18).toString('base64url'),
      body,
    });
    if (Buffer.byteLength(signed, 'utf8') > MAX_SIGNED_FRAME_BYTES) throw new RangeError('Cloud signed frame exceeds 256 KiB');
    const sig = await this.identity.sign(signed);
    if (socket !== this.socket || socket.readyState !== 1) throw new Error('Cloud client socket closed before send');
    socket.send(JSON.stringify({ type: 'client_frame', kind: 'signed', from: { clientId, surface: 'desktop' }, signed, sig }));
  }

  close(): void {
    this.generation++;
    this.stopSocket();
    this.setState('down');
  }

  private async open(generation: number): Promise<void> {
    try {
      const [deviceId, publicKey] = await Promise.all([this.identity.localDeviceId(), this.identity.publicKey()]);
      if (generation !== this.generation) return;
      if (!deviceId || !this.destinationDeviceId || deviceId === this.destinationDeviceId) throw new Error('Invalid MacLink Cloud destination');
      const clientId = clientIdFromPublicKey(publicKey);
      const url = await this.tickets.issue(this.destinationDeviceId, clientId);
      if (generation !== this.generation) return;
      const socket = this.openSocket(url);
      this.socket = socket;
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const timeout = setTimeout(() => finish(new Error('Cloud DesktopChannel open timed out')), OPEN_TIMEOUT_MS);
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          error ? reject(error) : resolve();
        };
        socket.addEventListener('open', () => {
          if (generation !== this.generation) { finish(new Error('Cloud connection was cancelled')); return }
          this.clientId = clientId;
          this.localDeviceId = deviceId;
          this.lastPongAt = Date.now();
          this.lastPingAt = this.lastPongAt;
          this.setState('connected');
          try { socket.send('{"type":"ping"}') } catch { this.failSocket(socket) }
          this.heartbeat = setInterval(() => {
            if (socket !== this.socket || socket.readyState !== 1) return;
            if (Date.now() - this.lastPongAt > STALE_SOCKET_MS) { this.failSocket(socket); return }
            this.lastPingAt = Date.now();
            try { socket.send('{"type":"ping"}') } catch { this.failSocket(socket) }
          }, HEARTBEAT_MS);
          finish();
        });
        socket.addEventListener('message', event => this.receive(socket, event?.data));
        socket.addEventListener('close', () => {
          if (socket === this.socket) this.failSocket(socket);
          finish(new Error('Cloud DesktopChannel closed during connect'));
        });
        socket.addEventListener('error', () => {
          if (socket === this.socket) this.failSocket(socket);
          finish(new Error('Cloud DesktopChannel socket error'));
        });
      });
    } catch (error) {
      if (generation === this.generation) this.stopSocket();
      this.setState('down');
      throw error;
    }
  }

  private receive(socket: CloudChannelSocket, data: unknown): void {
    if (socket !== this.socket || typeof data !== 'string') return;
    let value: any;
    try { value = JSON.parse(data) } catch { return }
    if (!value || typeof value !== 'object') return;
    if (value.type === 'pong') {
      this.lastPongAt = Date.now();
      if (this.lastPingAt) {
        this.rtt = Math.max(0, this.lastPongAt - this.lastPingAt);
        for (const listener of this.rttListeners) {
          try { listener(this.rtt) } catch { /* listener isolation */ }
        }
      }
      return;
    }
    if (value.type === 'connected') { this.lastPongAt = Date.now(); return }
    const frame = value.type === 'deliver' || value.type === 'server_frame' ? value.frame : value;
    if (!frame || typeof frame !== 'object' || frame.type !== 'mac_link' || frame.to !== this.localDeviceId
        || !frame.frame || typeof frame.frame !== 'object') return;
    for (const listener of this.frameListeners) {
      try { listener(frame.frame) } catch { /* a route listener cannot poison the socket */ }
    }
  }

  private failSocket(socket: CloudChannelSocket): void {
    if (socket !== this.socket) return;
    this.stopSocket();
    this.setState('down');
  }

  private stopSocket(): void {
    if (this.heartbeat) { clearInterval(this.heartbeat); this.heartbeat = null }
    const socket = this.socket;
    this.socket = null;
    this.clientId = '';
    this.localDeviceId = '';
    this.lastPingAt = this.lastPongAt = 0;
    this.rtt = undefined;
    try { socket?.close() } catch { /* already closed */ }
  }

  private setState(state: DesktopChannelState): void {
    if (this.state === state) return;
    this.state = state;
    for (const listener of this.stateListeners) {
      try { listener(state) } catch { /* listener isolation */ }
    }
  }
}
