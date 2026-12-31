// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { getDesktopDeviceId } from '../../deviceIdentity';
import { onMacLinkCloudFrame } from '../../cloud/cloudLifecycle';
import { clientIdFromPublicKey, isRawEd25519Key } from '../../cloud/secureChannelProtocol';
import type { MacLinkClientFrame } from '../../cloud/secureChannel';
import type { LinkPeer } from '../MacLinkContract';
import type { PeerDirectory } from '../PeerDirectory';
import { ApprovedClientsPeerDirectoryAdapter } from './ApprovedClientsPeerDirectoryAdapter';
import { CloudRelayFrameCodec } from './CloudRelayFrameCodec';
import { DesktopChannelClient } from './DesktopChannelClient';

export interface CloudRouteState {
  state: 'up' | 'down';
  rttMs?: number;
  reason?: string;
}

/** Structural fallback matching the link-core LinkRoute API while its branch is unpublished. */
export type LinkWireFrame = Record<string, unknown>;
export interface LinkRoute {
  readonly kind: 'direct' | 'cloud';
  connect(peer: LinkPeer): Promise<void>;
  send(frame: LinkWireFrame): Promise<void>;
  onFrame(listener: (frame: LinkWireFrame) => void): () => void;
  onState(listener: (state: CloudRouteState) => void): () => void;
  close(): void;
}

type CloudFrameSubscription = (listener: (frame: MacLinkClientFrame) => Promise<void> | void) => () => void;
type ClientFactory = (destinationDeviceId: string) => DesktopChannelClient;

/** Lower-priority transport that moves authenticated MacLink wire frames through the destination DesktopChannel. */
export class CloudRelayLinkRoute implements LinkRoute {
  readonly kind = 'cloud' as const;
  readonly priority = 100;

  private readonly trustAdapter: ApprovedClientsPeerDirectoryAdapter;
  private readonly codec = new CloudRelayFrameCodec();
  private readonly frameListeners = new Set<(frame: LinkWireFrame) => void>();
  private readonly stateListeners = new Set<(state: CloudRouteState) => void>();
  private client: DesktopChannelClient | null = null;
  private peerDeviceId = '';
  private peerClientId = '';
  private localDeviceId = '';
  private generation = 0;
  private cloudUnsubscribe: (() => void) | null = null;
  private directoryUnsubscribe: (() => void) | null = null;
  private clientStateUnsubscribe: (() => void) | null = null;
  private clientRttUnsubscribe: (() => void) | null = null;
  private state: CloudRouteState = { state: 'down', reason: 'not_connected' };
  private sendTail: Promise<void> = Promise.resolve();

  constructor(
    private readonly directory: PeerDirectory,
    private readonly createClient: ClientFactory = deviceId => new DesktopChannelClient(deviceId),
    private readonly subscribeCloudFrames: CloudFrameSubscription = onMacLinkCloudFrame,
    private readonly getLocalDeviceId: () => Promise<string> = getDesktopDeviceId,
  ) {
    this.trustAdapter = new ApprovedClientsPeerDirectoryAdapter(directory);
  }

  async connect(peer: LinkPeer): Promise<void> {
    this.disconnectTransport();
    const generation = this.generation;
    this.setState({ state: 'down', reason: 'connecting' });
    const record = this.directory.get(peer.deviceId);
    if (!record || record.revokedAt || !isRawEd25519Key(record.publicKey)) {
      this.setState({ state: 'down', reason: 'peer_not_paired' });
      return;
    }
    try {
      this.localDeviceId = await this.getLocalDeviceId();
      if (generation !== this.generation) return;
      this.peerDeviceId = record.deviceId;
      this.peerClientId = clientIdFromPublicKey(record.publicKey);
      const pinnedKey = record.publicKey;
      this.directoryUnsubscribe = this.directory.onChange(records => {
        const current = records.find(candidate => candidate.deviceId === this.peerDeviceId && !candidate.revokedAt)
          ?? records.find(candidate => candidate.deviceId === this.peerDeviceId);
        if (!current || current.revokedAt || current.publicKey !== pinnedKey) {
          this.disconnectTransport();
          this.setState({ state: 'down', reason: 'peer_revoked_or_repaired' });
        }
      });
      this.cloudUnsubscribe = this.subscribeCloudFrames(event => this.receiveSignedFrame(event));
      const client = this.createClient(record.deviceId);
      this.client = client;
      this.clientStateUnsubscribe = client.onState(state => {
        if (generation !== this.generation) return;
        if (state === 'connected') this.setState({ state: 'up', rttMs: client.rttMs() });
        else if (state === 'down') this.setState({ state: 'down', reason: 'cloud_socket_down' });
      });
      this.clientRttUnsubscribe = client.onRtt(rttMs => {
        if (generation === this.generation && this.client === client) this.setState({ state: 'up', rttMs });
      });
      await client.connect();
      if (generation === this.generation) this.setState({ state: 'up', rttMs: client.rttMs() });
    } catch (error) {
      if (generation === this.generation) this.setState({ state: 'down', reason: this.reason(error) });
    }
  }

  send(frame: LinkWireFrame): Promise<void> {
    const generation = this.generation;
    const task = this.sendTail.then(async() => {
      if (generation !== this.generation) throw new Error('Cloud MacLink route changed before send');
      const client = this.client;
      if (!client || this.state.state !== 'up') throw new Error(this.state.reason || 'Cloud MacLink route is down');
      for (const part of this.codec.split(frame)) {
        if (generation !== this.generation) throw new Error('Cloud MacLink route changed during send');
        await client.send(part);
      }
    });
    this.sendTail = task.catch(() => undefined);
    return task;
  }

  onFrame(listener: (frame: LinkWireFrame) => void): () => void {
    this.frameListeners.add(listener);
    return () => this.frameListeners.delete(listener);
  }

  onState(listener: (state: CloudRouteState) => void): () => void {
    this.stateListeners.add(listener);
    listener(this.state);
    return () => this.stateListeners.delete(listener);
  }

  close(): void {
    this.disconnectTransport();
    this.setState({ state: 'down', reason: 'closed' });
  }

  dispose(): void {
    this.close();
    this.trustAdapter.close();
    this.codec.clear();
  }

  private receiveSignedFrame(event: MacLinkClientFrame): void {
    if (event.to !== this.localDeviceId || event.clientId !== this.peerClientId || !event.frame) return;
    const peer = this.directory.get(this.peerDeviceId);
    if (!peer || peer.revokedAt || !isRawEd25519Key(peer.publicKey) || clientIdFromPublicKey(peer.publicKey) !== event.clientId) return;
    const result = this.codec.accept(event.frame);
    if (result.status !== 'complete' || !result.frame || typeof result.frame !== 'object') return;
    for (const listener of this.frameListeners) {
      try { listener(result.frame as LinkWireFrame) } catch { /* isolate route consumers */ }
    }
  }

  private disconnectTransport(): void {
    this.generation++;
    this.cloudUnsubscribe?.();
    this.cloudUnsubscribe = null;
    this.directoryUnsubscribe?.();
    this.directoryUnsubscribe = null;
    this.clientStateUnsubscribe?.();
    this.clientStateUnsubscribe = null;
    this.clientRttUnsubscribe?.();
    this.clientRttUnsubscribe = null;
    const client = this.client;
    this.client = null;
    client?.close();
    this.peerDeviceId = '';
    this.peerClientId = '';
    this.localDeviceId = '';
    this.codec.clear();
    this.sendTail = Promise.resolve();
  }

  private setState(state: CloudRouteState): void {
    this.state = state;
    for (const listener of this.stateListeners) {
      try { listener(state) } catch { /* listener isolation */ }
    }
  }

  private reason(error: unknown): string {
    return error instanceof Error ? error.message : 'Cloud route unavailable';
  }
}
