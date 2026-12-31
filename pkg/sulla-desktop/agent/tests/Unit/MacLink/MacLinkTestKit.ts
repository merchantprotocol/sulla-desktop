// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Synthetic fakes for the Mac-to-Mac specs: a manual clock, an in-memory peer directory and an in-memory route pair. */
import type { PeerDeviceId } from '@pkg/main/macLink/MacLinkContract';
import type { LinkClock } from '@pkg/main/macLink/link/LinkClock';
import type { LinkRoute, LinkRouteFrameEvent, LinkRouteStateEvent, LinkWireFrame } from '@pkg/main/macLink/link/LinkRoute';
import type { PairedPeerRecord, PeerAuthenticator, PeerDirectory } from '@pkg/main/macLink/PeerDirectory';

/** Lets fsynced journal writes and queued frames finish. */
export const settle = (ms = 40): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export async function until(done: () => boolean | Promise<boolean>, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!await done()) {
    if (Date.now() > deadline) throw new Error('condition was not reached');
    await settle(2);
  }
}

export class ManualClock implements LinkClock {
  private time = 1_000_000;
  private nextId = 1;
  private readonly timers = new Map<number, { at: number; every?: number; run: () => void }>();

  now(): number { return this.time }
  random(): number { return 0.5 }
  setTimeout(run: () => void, ms: number): unknown { return this.add({ at: this.time + ms, run }) }
  setInterval(run: () => void, ms: number): unknown { return this.add({ at: this.time + ms, every: ms, run }) }
  clearTimeout(handle: unknown): void { this.timers.delete(handle as number) }
  clearInterval(handle: unknown): void { this.timers.delete(handle as number) }

  /** Moves time forward in steps, letting I/O finish between steps. */
  async advance(ms: number, step = 500): Promise<void> {
    const end = this.time + ms;
    while (this.time < end) {
      this.time = Math.min(end, this.time + step);
      for (const [id, timer] of [...this.timers]) {
        if (timer.at > this.time || !this.timers.has(id)) continue;
        if (timer.every) timer.at = this.time + timer.every;
        else this.timers.delete(id);
        timer.run();
      }
      await settle(3);
    }
  }

  private add(timer: { at: number; every?: number; run: () => void }): number {
    const id = this.nextId++;
    this.timers.set(id, timer);
    return id;
  }
}

export function peerRecord(deviceId: string, patch: Partial<PairedPeerRecord> = {}): PairedPeerRecord {
  return {
    deviceId, name: deviceId, platform: 'darwin', publicKey: Buffer.alloc(32, 1).toString('base64'),
    keyFingerprint: `fp-${ deviceId }`, tailnetLogin: 'owner@example.com', pairingRoute: 'tailnet', addresses: [], dnsName: `${ deviceId }.tail1.ts.net`,
    httpsPort: 8443, pairedAt: 1, epoch: 'epoch-1',
    trustSource: 'code', trustSources: ['code'], isOtherAccount: false,
    grants: { useThisMac: true, thisMacCanUse: true }, grantSources: { useThisMac: ['code'], thisMacCanUse: ['code'] },
    ...patch,
  } as PairedPeerRecord;
}

export class MemoryPeerDirectory implements PeerDirectory {
  private readonly listeners = new Set<(peers: PairedPeerRecord[]) => void>();
  constructor(readonly records: PairedPeerRecord[]) {}
  list(): PairedPeerRecord[] { return this.records.filter(record => record.revokedAt === undefined) }
  get(deviceId: PeerDeviceId): PairedPeerRecord | undefined { return this.records.find(record => record.deviceId === deviceId) }
  onChange(listener: (peers: PairedPeerRecord[]) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async add(record: PairedPeerRecord): Promise<void> { this.records.push(record); this.changed() }
  async revoke(deviceId: PeerDeviceId): Promise<void> { this.revokeSilently(deviceId); this.changed() }
  async markRevokedByPeer(deviceId: PeerDeviceId): Promise<void> { await this.revoke(deviceId) }
  async update(): Promise<void> {}
  /** The tombstone is on disk but no change event has reached the link yet. */
  revokeSilently(deviceId: PeerDeviceId): void {
    const record = this.get(deviceId);
    if (record) record.revokedAt = 5;
  }

  private changed(): void { for (const listener of this.listeners) listener(this.list()) }
}

export const fakeAuthenticator: PeerAuthenticator = {
  createChallenge: () => 'nonce-nonce-nonce-nonce',
  prove:           async() => 'proof',
  verify:          async() => null,
  proveTranscript:  async() => 'proof',
  verifyTranscript: async() => null,
};

/** One end of an in-memory route. Frames are JSON round-tripped and delivered asynchronously. */
export class MemoryRoute implements LinkRoute {
  other!: MemoryRoute;
  connected = false;
  /** Journal incarnation of the peer, as the link handshake would report it. */
  incarnation?: string;
  /** Return true to lose a frame in flight while the route still reports connected. */
  lose: (frame: LinkWireFrame) => boolean = () => false;
  onSend: (frame: LinkWireFrame) => void = () => undefined;
  private readonly frames = new Set<(event: LinkRouteFrameEvent) => void>();
  private readonly states = new Set<(event: LinkRouteStateEvent) => void>();

  constructor(readonly kind: 'direct' | 'cloud', readonly priority: number, private readonly localId: string, private readonly peerId: string) {}

  static pair(kind: 'direct' | 'cloud', a: string, b: string): [MemoryRoute, MemoryRoute] {
    const priority = kind === 'direct' ? 100 : 50;
    const left = new MemoryRoute(kind, priority, a, b);
    const right = new MemoryRoute(kind, priority, b, a);
    left.other = right;
    right.other = left;
    return [left, right];
  }

  static up(...ends: [MemoryRoute, MemoryRoute]): void { for (const end of ends) end.setConnected(true) }
  static down(...ends: [MemoryRoute, MemoryRoute]): void { for (const end of ends) end.setConnected(false) }

  setConnected(connected: boolean): void {
    this.connected = connected;
    for (const listener of this.states) listener({ peerId: this.peerId, connected, ...(connected && this.incarnation ? { incarnation: this.incarnation } : {}) });
  }

  async open(): Promise<void> {}
  close(): void {}

  send(_peerId: PeerDeviceId, frame: LinkWireFrame): boolean {
    if (!this.connected) return false;
    this.onSend(frame);
    if (this.lose(frame)) return true;
    const wire = JSON.stringify(frame);
    setImmediate(() => {
      if (!this.connected || !this.other.connected) return;
      for (const listener of this.other.frames) listener({ peerId: this.localId, frame: JSON.parse(wire) });
    });
    return true;
  }

  onFrame(listener: (event: LinkRouteFrameEvent) => void): () => void {
    this.frames.add(listener);
    return () => this.frames.delete(listener);
  }

  onState(listener: (event: LinkRouteStateEvent) => void): () => void {
    this.states.add(listener);
    return () => this.states.delete(listener);
  }
}
