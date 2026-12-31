// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';

import type { RemoteAccessAuth } from '../../remoteWeb/RemoteAccessAuth';
import { DEFAULT_MAC_LINK_LOCAL_PORT, DEFAULT_REMOTE_LOCAL_PORT } from '../../remoteWeb/RemoteAccessAuth';
import { MacLinkRegistry } from '../MacLinkRegistry';
import type { LinkRoute, PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import { DeviceKeyPeerAuthenticator } from './DeviceKeyPeerAuthenticator';
import { TailnetMacDiscovery, type TailnetMacDiscoveryResult, type TailnetMacSummary } from './TailnetMacDiscovery';
import type { RemoteAccessCoordinator } from '../../remoteWeb/RemoteAccessCoordinator';
import { MacPairingHttpClient } from './MacPairingHttpClient';
import type { TailnetProvider } from './TailnetProvider';
import type { TailnetProviderStatus } from './TailnetProvider';
import { MacLinkTailnetForward } from './MacLinkTailnetForward';
import { TailnetSocketAgent } from '../link/TailnetSocketAgent';
import { PeerKeyFingerprint } from './PeerKeyFingerprint';
import type { ILanLinkSurface } from '../network/NetworkTrustGate';
import type { LanBonjourAdvertiser } from './LanBonjourAdvertiser';
import type { LanBonjourPeerProvider } from './LanBonjourPeerProvider';

export interface PeerView {
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  pairedAt: number;
  trustSource: PairedPeerRecord['trustSource'];
  grants: PairedPeerRecord['grants'];
  isOtherAccount: boolean;
  online: boolean;
  route: LinkRoute;
  lastSeenAt: number;
  rttMs?: number;
}

export type PairJoinResult =
  | { ok: true; peer: PeerView }
  | { ok: false; reason: 'bad-code' | 'expired' | 'locked' | 'different-login' | 'unreachable' | 'tailscale-missing' | 'already-paired' | 'error'; message: string };
type PairJoinFailureReason = Exclude<PairJoinResult, { ok: true }>['reason'];

interface LocalIdentity {
  deviceId(): Promise<string>;
}

interface PairRequest {
  codeProof: string;
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  publicKey: string;
  dnsName: string;
  httpsPort: number;
  addresses: string[];
  transport: 'tailnet' | 'lan';
  hostNonce: string;
  nonce: string;
  signature: string;
}

interface PairResponse {
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  publicKey: string;
  dnsName: string;
  httpsPort: number;
  addresses: string[];
  transport: 'tailnet' | 'lan';
  tailnetLogin: string | null;
  epoch: string;
  signature: string;
  responseProof: string;
}

interface ParsedPeerAddress {
  url: URL;
  transport: 'tailnet' | 'lan';
  usesTailnetNetwork: boolean;
}

/** The mutual short-code pairing and revocation application service. */
export class MacPairingService implements ILanLinkSurface {
  private pairingListenerExpiry: ReturnType<typeof setTimeout> | null = null;
  private readonly tailnetForward: MacLinkTailnetForward;
  private macLinkListenerPort: number | undefined;
  private lanLinkRunning = false;
  private networkTrusted = false;

  constructor(
    private readonly directory: PeerDirectory,
    private readonly authenticator: DeviceKeyPeerAuthenticator,
    private readonly discovery: TailnetMacDiscovery,
    private readonly tailnet: TailnetProvider,
    private readonly http: MacPairingHttpClient,
    private readonly coordinator: RemoteAccessCoordinator,
    private readonly auth: RemoteAccessAuth,
    private readonly identity: LocalIdentity,
    private readonly hostName: () => string = os.hostname,
    private readonly platform: NodeJS.Platform = process.platform,
    tailnetForward?: MacLinkTailnetForward,
    private readonly lanBonjourAdvertiser?: LanBonjourAdvertiser,
    private readonly lanBonjourPeerProvider?: LanBonjourPeerProvider,
    private readonly fingerprints: PeerKeyFingerprint = new PeerKeyFingerprint(),
    private hasPendingAccessRequests: () => boolean = () => false,
  ) {
    this.tailnetForward = tailnetForward ?? new MacLinkTailnetForward(tailnet);
  }

  async initialize(): Promise<void> {
    await this.auth.initialize();
    await this.migrateLegacyPairingAddresses();
    await this.reconcileMacLinkListener();
  }

  setPendingAccessRequestsProvider(provider: () => boolean): void { this.hasPendingAccessRequests = provider }

  async discover(): Promise<TailnetMacDiscoveryResult> {
    const discovered = await this.discovery.discover();
    const macs = new Map<string, TailnetMacSummary>(discovered.macs.map(mac => [mac.deviceId ?? `${mac.dnsName}:${mac.name}`, mac] as const));
    for (const peer of this.lanBonjourPeerProvider?.discoveredPeers() ?? []) {
      const addresses = peer.addresses.map(host => `http://${host.includes(':') ? `[${host}]` : host}:${peer.port}`);
      const existing = macs.get(peer.deviceId);
      macs.set(peer.deviceId, {
        name: peer.name,
        dnsName: existing?.dnsName ?? peer.addresses[0],
        os: existing?.os ?? 'macOS',
        online: true,
        paired: true,
        addresses: [...new Set([...addresses, ...(existing?.addresses ?? [])])],
        deviceId: peer.deviceId,
      });
    }
    return { ...discovered, macs: [...macs.values()].sort((left, right) => left.name.localeCompare(right.name)) };
  }

  /** Bonjour stays silent unless the real link is running as well as LAN trust being granted. */
  setLinkRunning(running: boolean): void {
    this.lanLinkRunning = running;
    this.syncLanDiscovery(this.macLinkListenerPort !== undefined);
  }

  /** NetworkTrustGate owns this surface; untrusted networks keep only the tailnet/loopback listener. */
  async start(): Promise<void> {
    this.networkTrusted = true;
    await this.reconcileMacLinkListener();
  }

  async stop(): Promise<void> {
    this.networkTrusted = false;
    this.syncLanDiscovery(false);
    await this.reconcileMacLinkListener();
  }

  async startCode(): Promise<{ code: string; expiresAt: number }> {
    if (this.pairingListenerExpiry) clearTimeout(this.pairingListenerExpiry);
    await this.auth.cancelMacPairing();
    const pairing = await this.auth.startMacPairing();
    try { await this.ensureMacLinkListener() }
    catch (error) {
      await this.auth.cancelMacPairing();
      throw error;
    }
    const expiresAt = Date.parse(pairing.expiresAt);
    this.pairingListenerExpiry = setTimeout(() => {
      this.pairingListenerExpiry = null;
      void this.reconcileMacLinkListener();
    }, Math.max(0, expiresAt - Date.now()) + 250);
    this.pairingListenerExpiry.unref?.();
    return { code: `${pairing.token.slice(0, 4)}-${pairing.token.slice(4)}`, expiresAt };
  }

  async cancelCode(): Promise<void> {
    if (this.pairingListenerExpiry) clearTimeout(this.pairingListenerExpiry);
    this.pairingListenerExpiry = null;
    await this.auth.cancelMacPairing();
    await this.reconcileMacLinkListener();
  }

  createPairingChallenge(): string | null { return this.auth.issueMacPairingChallenge() }

  async stopPairingListenerIfInactive(): Promise<void> {
    await this.reconcileMacLinkListener();
  }

  async stopTailnetForwarding(): Promise<void> {
    await this.tailnetForward.stop();
  }

  /** Reconciles Serve and listener state after the selected tailnet changes. */
  refreshTailnetState(): Promise<void> {
    return this.reconcileMacLinkListener();
  }

  private async reconcileMacLinkListener(): Promise<void> {
    const hasActivePairing = this.auth.hasActiveMacPairing();
    const hasPairedPeer = this.directory.list().some(peer => peer.revokedAt === undefined) || this.hasPendingAccessRequests();
    if (!hasActivePairing && this.pairingListenerExpiry) {
      clearTimeout(this.pairingListenerExpiry);
      this.pairingListenerExpiry = null;
    }
    if (hasActivePairing || hasPairedPeer || this.networkTrusted) {
      await this.ensureMacLinkListener();
      return;
    }
    const status = await this.tailnet.status();
    const config = this.auth.getConfig();
    await this.tailnetForward.reconcile(false, config.macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT, status, config.localPort);
    this.macLinkListenerPort = undefined;
    this.syncLanDiscovery(false);
    await this.coordinator.stopMacLinkListener();
  }

  private async migrateLegacyPairingAddresses(): Promise<void> {
    // Earlier Mac-Link builds stored direct endpoints on the PWA's default 6125 port.
    const linkPort = DEFAULT_MAC_LINK_LOCAL_PORT;
    for (const peer of this.directory.list()) {
      let changed = false;
      const addresses = peer.addresses.map(address => {
        try {
          const parsed = new URL(address);
          if (parsed.port !== String(DEFAULT_REMOTE_LOCAL_PORT)) return address;
          parsed.port = String(linkPort);
          changed = true;
          return parsed.origin;
        } catch { return address }
      });
      if (changed) await this.directory.update(peer.deviceId, { addresses });
    }
  }

  private async ensureMacLinkListener(): Promise<{ port: number; status: TailnetProviderStatus }> {
    const status = await this.tailnet.status();
    const includeTailnetInterfaces = status.mode === 'system';
    const port = await this.coordinator.ensureMacLinkListener(includeTailnetInterfaces, this.networkTrusted);
    const active = this.auth.hasActiveMacPairing() || this.directory.list().some(peer => peer.revokedAt === undefined);
    await this.tailnetForward.reconcile(active, port, status, this.auth.getConfig().localPort);
    this.macLinkListenerPort = port;
    this.syncLanDiscovery(true);
    return { port, status };
  }

  private syncLanDiscovery(enabled: boolean): void {
    const active = enabled && this.networkTrusted && this.macLinkListenerPort !== undefined;
    this.lanBonjourPeerProvider?.setLinkRunning(this.lanLinkRunning);
    this.lanBonjourPeerProvider?.setLanEnabled(active);
    this.lanBonjourAdvertiser?.setLinkRunning(this.lanLinkRunning);
    this.lanBonjourAdvertiser?.setLanEnabled(active, active ? this.macLinkListenerPort : undefined);
  }

  async join(address: string, code: string): Promise<PairJoinResult> {
    const addressHint = this.parseAddress(address);
    if (!addressHint) return this.failure('error', 'Enter a device hostname or IP address, with an optional port.');
    let found: TailnetMacDiscoveryResult = { tailscale: 'not-running', selfAddresses: [], macs: [] };
    if (addressHint.usesTailnetNetwork) {
      try {
        const status = await this.tailnet.status();
        found = {
          tailscale: status.state,
          ...(status.selfLogin ? { selfLogin: status.selfLogin } : {}),
          ...(status.selfDnsName ? { selfDnsName: status.selfDnsName } : {}),
          selfAddresses: status.selfAddresses,
          macs: [],
          ...(status.message ? { message: status.message } : {}),
        };
      }
      catch (error) {
        found.message = this.errorText(error, 'Tailscale discovery is unavailable.');
      }
    }
    const parsedAddress = addressHint;
    if (parsedAddress.usesTailnetNetwork && found.tailscale !== 'ok') {
      return this.failure(found.tailscale === 'not-installed' ? 'tailscale-missing' : 'unreachable', found.message ?? 'Tailscale is not ready for this tailnet address.');
    }
    if (parsedAddress.usesTailnetNetwork) {
      const identity = await this.tailnetIdentityForAddress(parsedAddress.url.hostname);
      if (identity.status === 'tagged' || (identity.status === 'confirmed' && found.selfLogin && identity.login &&
          !this.authenticator.sameLogin(found.selfLogin, identity.login))) {
        return this.failure('different-login', identity.status === 'tagged'
          ? 'Tagged Tailscale nodes cannot pair. Use a user-owned node or pair over the home LAN.'
          : 'The selected Tailscale node belongs to a different owner.');
      }
    }
    const normalizedCode = this.auth.normalizeMacPairingCode(code);
    if (!normalizedCode) return this.failure('bad-code', 'Enter the eight-character code shown on the other device.');

    let localListener: { port: number; status: TailnetProviderStatus };
    try { localListener = await this.ensureMacLinkListener() }
    catch (error) { return this.failure('error', this.errorText(error, 'Could not enable the local device pairing endpoint.')) }
    try {
      const localDeviceId = await this.identity.deviceId();
      const nonce = this.authenticator.createChallenge();
      const localPublicKey = await this.authenticator.publicKey();
      const endpoint = new URL('/api/remote/v1/mac-pair/challenge', parsedAddress.url.origin).toString();
      let challengeResult: { status: number; body: unknown };
      try { challengeResult = await this.http.request(endpoint, 'GET', undefined, await this.tailnetSocketAgentForAddress(endpoint), 8_000) }
      catch (error) { return this.failure('unreachable', this.errorText(error, 'Could not reach the selected device for a pairing challenge.')) }
      const challengeBody = challengeResult.body && typeof challengeResult.body === 'object' ? challengeResult.body as Record<string, unknown> : {};
      const hostNonce = typeof challengeBody.nonce === 'string' ? challengeBody.nonce : '';
      if (challengeResult.status < 200 || challengeResult.status >= 300 || challengeBody.ok !== true || !/^[A-Za-z0-9_-]{32,64}$/.test(hostNonce)) {
        return this.failure('expired', 'The selected device is not accepting pairing right now. Start a new code there and retry.');
      }
      const selfDnsName = `${this.hostName()}.local`;
      const addresses = this.addressesForTransport(parsedAddress.transport, localListener.status, localListener.port);
      if (addresses.length === 0) return this.failure('error', 'The dedicated device listener has no advertisable address for this route.');
      const codeProof = this.auth.createMacPairingCodeProof(normalizedCode, localDeviceId, localPublicKey, nonce, hostNonce);
      if (!codeProof) return this.failure('bad-code', 'Enter the eight-character code shown on the other device.');
      const request: PairRequest = {
        codeProof,
        deviceId: localDeviceId,
        name: this.cleanName(this.hostName()),
        platform: this.currentPlatform(),
        publicKey: localPublicKey,
        dnsName: selfDnsName,
        httpsPort: this.auth.getConfig().httpsPort,
        addresses,
        transport: parsedAddress.transport,
        hostNonce,
        nonce,
        signature: '',
      };
      request.signature = await this.authenticator.signPairingRequest(request);
      const pairEndpoint = new URL('/api/remote/v1/mac-pair', parsedAddress.url.origin).toString();

      let result: { status: number; body: unknown };
      try { result = await this.http.request(pairEndpoint, 'POST', request, await this.tailnetSocketAgentForAddress(pairEndpoint), 8_000) }
      catch (error) { return this.failure('unreachable', this.errorText(error, 'Could not reach the selected device.')) }
      if (!result.body || typeof result.body !== 'object') return this.failure('error', 'The selected device returned an unreadable pairing response.');
      const body = result.body as Record<string, unknown>;
      if (result.status < 200 || result.status >= 300 || body.ok !== true) {
        const reason = body.reason;
        const mapped = reason === 'bad-code' || reason === 'expired' || reason === 'locked' || reason === 'different-login' || reason === 'already-paired'
          ? reason : 'error';
        return this.failure(mapped, typeof body.message === 'string' ? body.message : 'The selected device refused pairing.');
      }
      const peer = this.readPairResponse(body);
      const signature = typeof body.signature === 'string' ? body.signature : '';
      if (!peer || !signature || peer.deviceId === localDeviceId || peer.transport !== parsedAddress.transport) return this.failure('error', 'The selected device returned invalid identity details.');
      if (!this.auth.verifyMacPairingResponseProof(normalizedCode, peer.responseProof, {
        joinerDeviceId: localDeviceId,
        hostDeviceId: peer.deviceId,
        joinerPublicKey: localPublicKey,
        hostPublicKey: peer.publicKey,
        initiatorNonce: nonce,
        hostNonce,
        epoch: peer.epoch,
      })) return this.failure('error', 'The selected device could not prove knowledge of the one-time pairing code.');
      if (parsedAddress.transport === 'tailnet' && found.selfLogin && peer.tailnetLogin &&
          !this.authenticator.sameLogin(found.selfLogin, peer.tailnetLogin)) {
        return this.failure('different-login', 'The selected device belongs to a different tailnet owner.');
      }
      if (!this.authenticator.verifyInitialPeerProof({
        publicKey: peer.publicKey,
        deviceId: peer.deviceId,
        localDeviceId,
        nonce,
        hostNonce,
        transport: peer.transport,
        signature,
        tailnetLogin: peer.tailnetLogin,
        epoch: peer.epoch,
        addresses: peer.addresses,
        name: peer.name,
        platform: peer.platform,
        dnsName: peer.dnsName,
        httpsPort: peer.httpsPort,
      })) return this.failure('error', 'The selected device could not prove possession of its device key.');

      const record = this.record(peer, peer.tailnetLogin, undefined, peer.addresses, peer.transport);
      try { await this.directory.add(record) }
      catch (error) {
        const message = this.errorText(error, 'Could not save the paired device record.');
        return this.failure(/already paired/i.test(message) ? 'already-paired' : 'error', message);
      }
      return { ok: true, peer: this.peerView(record) };
    } finally {
      await this.reconcileMacLinkListener();
    }
  }

  async acceptIncomingPair(request: unknown, _headers: Record<string, string | string[] | undefined>, sourceKey = 'unknown', sourceAddress = 'unknown'): Promise<
    | { ok: true; peer: PairResponse }
    | { ok: false; reason: 'bad-code' | 'expired' | 'locked' | 'different-login' | 'already-paired' | 'error'; message: string }
  > {
    const auth = this.auth;
    const tailnetStatus = await this.tailnet.status();
    const ownerLogin = tailnetStatus.selfLogin ?? auth.getOwnerTailscaleLogin();
    const value = this.readPairRequest(request);
    if (!value) return this.incomingFailure('error', 'The pairing request is incomplete or invalid.');
    const loopback = this.isLoopbackAddress(sourceAddress);
    const sourceIsTailnet = this.isTailscaleIp(sourceAddress);
    let callerLogin: string | null = null;
    if (sourceIsTailnet) {
      const identity = await this.tailnetIdentityForAddress(sourceAddress);
      if (value.transport !== 'tailnet') return this.incomingFailure('different-login', 'A Tailscale connection must use the tailnet pairing route.');
      if (identity.status === 'tagged' || (identity.status === 'confirmed' && ownerLogin && identity.login &&
          !this.authenticator.sameLogin(ownerLogin, identity.login))) {
        return this.incomingFailure('different-login', identity.status === 'tagged'
          ? 'Tagged Tailscale nodes cannot pair. Use a user-owned node or pair over the home LAN.'
          : 'This device could confirm that the tailnet node belongs to a different owner.');
      }
      if (identity.status === 'confirmed') callerLogin = identity.login;
    } else if (loopback) {
      // A TCP Serve forward terminates at loopback and carries no trustworthy caller identity.
      if (value.transport !== 'tailnet') return this.incomingFailure('different-login', 'A loopback-forwarded pairing request must use the tailnet route.');
    } else if (value.transport !== 'lan' || !this.isPrivateLanAddress(sourceAddress)) {
      return this.incomingFailure('different-login', 'Pairing without a verified tailnet owner is allowed only from the home LAN.');
    }
    if (!this.authenticator.verifyPairingRequest(value)) {
      return this.incomingFailure('error', 'The requesting device could not prove possession of its device key.');
    }
    const activeCode = auth.getActivePairing()?.token;
    const consumed = await auth.consumeMacPairingCodeProof(value.codeProof, value.nonce, value.hostNonce, value.deviceId, value.publicKey, sourceKey);
    if (consumed === 'expired') return this.incomingFailure('expired', 'The pairing code or its one-time challenge expired or was already used. Start a new code on this device.');
    if (consumed === 'locked') return this.incomingFailure('locked', 'Too many incorrect codes from this source. Try again after the 15-minute lockout.');
    if (consumed === 'bad-code') return this.incomingFailure('bad-code', 'The pairing code is incorrect.');

    const pairedLogin = callerLogin && ownerLogin ? ownerLogin : null;
    const localDeviceId = await this.identity.deviceId();
    if (value.deviceId === localDeviceId) return this.incomingFailure('error', 'A device cannot pair with itself.');
    const existing = this.directory.list().find(peer => peer.deviceId === value.deviceId);
    if (existing) {
      const message = existing.publicKey === value.publicKey
        ? 'That device is already paired. Revoke it first to pair again.'
        : 'That device ID is pinned to a different key. Revoke it locally before pairing a replacement device.';
      return this.incomingFailure('already-paired', message);
    }
    const epoch = crypto.randomUUID();
    const peer = this.record(value, pairedLogin, epoch, value.addresses, value.transport);
    const ownPublicKey = await this.authenticator.publicKey();
    const name = this.cleanName(this.hostName());
    const localListener = await this.ensureMacLinkListener();
    const addresses = this.addressesForTransport(value.transport, localListener.status, localListener.port);
    if (addresses.length === 0) return this.incomingFailure('error', 'The dedicated device listener has no advertisable address for this route.');
    const dnsName = `${this.hostName()}.local`;
    const httpsPort = auth.getConfig().httpsPort;
    const signature = await this.authenticator.signPairingResponse({
      nonce: value.nonce,
      hostNonce: value.hostNonce,
      transport: value.transport,
      localDeviceId,
      peerDeviceId: value.deviceId,
      tailnetLogin: pairedLogin,
      epoch: peer.epoch,
      addresses,
      publicKey: ownPublicKey,
      name,
      platform: this.currentPlatform(),
      dnsName,
      httpsPort,
    });
    const responseProof = auth.createMacPairingResponseProof(activeCode ?? '', {
      joinerDeviceId: value.deviceId,
      hostDeviceId: localDeviceId,
      joinerPublicKey: value.publicKey,
      hostPublicKey: ownPublicKey,
      initiatorNonce: value.nonce,
      hostNonce: value.hostNonce,
      epoch: peer.epoch,
    });
    if (!responseProof) return this.incomingFailure('error', 'The one-time pairing code expired before the response could be signed.');
    try { await this.directory.add(peer) }
    catch (error) {
      const message = this.errorText(error, 'Could not save the paired device record.');
      return this.incomingFailure(/already paired/i.test(message) ? 'already-paired' : 'error', message);
    }
    return {
      ok: true,
      peer: {
        deviceId: localDeviceId,
        name,
        platform: this.currentPlatform(),
        publicKey: ownPublicKey,
        dnsName,
        httpsPort,
        addresses,
        transport: value.transport,
        tailnetLogin: pairedLogin,
        epoch: peer.epoch,
        signature,
        responseProof,
      },
    };
  }

  async acceptUnpair(request: unknown, _headers: Record<string, string | string[] | undefined>, sourceAddress = 'unknown'): Promise<boolean> {
    if (!request || typeof request !== 'object') return false;
    const value = request as Record<string, unknown>;
    if (typeof value.deviceId !== 'string') return false;
    const peer = this.directory.get(value.deviceId);
    if (!peer || peer.revokedAt !== undefined) return false;
    const loopback = this.isLoopbackAddress(sourceAddress);
    const sourceIsTailnet = this.isTailscaleIp(sourceAddress);
    let callerLogin: string | null = null;
    if (sourceIsTailnet) {
      const ownerLogin = (await this.tailnet.status()).selfLogin ?? this.auth.getOwnerTailscaleLogin();
      const identity = await this.tailnetIdentityForAddress(sourceAddress);
      if (identity.status === 'tagged') return false;
      if (identity.status === 'confirmed') {
        if (ownerLogin && identity.login && !this.authenticator.sameLogin(ownerLogin, identity.login)) return false;
        if (peer.tailnetLogin !== null && (!identity.login || !this.authenticator.sameLogin(identity.login, peer.tailnetLogin))) return false;
        callerLogin = identity.login;
      } else if (peer.pairingRoute !== 'tailnet') return false;
    } else if (loopback) {
      if (peer.pairingRoute !== 'tailnet') return false;
    } else if (peer.pairingRoute !== 'lan' || peer.tailnetLogin !== null || !this.isPrivateLanAddress(sourceAddress)) return false;
    if (typeof value.nonce !== 'string' || typeof value.signature !== 'string'
      || typeof value.epoch !== 'string' || typeof value.issuedAt !== 'number') return false;
    const localDeviceId = await this.identity.deviceId();
    const verified = await this.authenticator.verifyUnpair({
      deviceId: value.deviceId,
      localDeviceId,
      epoch: value.epoch,
      issuedAt: value.issuedAt,
      nonce: value.nonce,
      signature: value.signature,
      tailnetLogin: callerLogin,
    });
    if (!verified) return false;
    await this.directory.markRevokedByPeer(value.deviceId);
    await this.reconcileMacLinkListener();
    return true;
  }

  peers(): PeerView[] { return this.directory.list().map(peer => this.peerView(peer)) }

  async revoke(deviceId: PeerDeviceId): Promise<{ ok: boolean }> {
    const peer = this.directory.list().find(value => value.deviceId === deviceId);
    if (!peer) return { ok: false };
    await this.directory.revoke(deviceId);
    await this.reconcileMacLinkListener();
    try {
      const localDeviceId = await this.identity.deviceId();
      void this.notifyPeerOfRevocation(peer, localDeviceId).catch(() => undefined);
    } catch { /* local revocation is authoritative even if the best-effort peer notification cannot be signed */ }
    return { ok: true };
  }

  async rename(deviceId: PeerDeviceId, name: string): Promise<{ ok: boolean }> {
    if (typeof name !== 'string' || !name.trim()) return { ok: false };
    const exists = this.directory.list().some(peer => peer.deviceId === deviceId);
    if (!exists) return { ok: false };
    await this.directory.update(deviceId, { name: this.cleanName(name) });
    return { ok: true };
  }

  private async notifyPeerOfRevocation(peer: PairedPeerRecord, localDeviceId: string): Promise<void> {
    const nonce = crypto.randomBytes(32).toString('base64url');
    const issuedAt = Date.now();
    const body = {
      deviceId: localDeviceId,
      epoch: peer.epoch,
      nonce,
      issuedAt,
      signature: await this.authenticator.signUnpair(localDeviceId, peer.deviceId, peer.epoch, issuedAt, nonce),
    };
    for (const address of peer.addresses) {
      try {
        const endpoint = new URL('/api/remote/v1/mac-unpair', address).toString();
        const result = await this.http.request(endpoint, 'POST', body, await this.tailnetSocketAgentForAddress(endpoint), 2_500);
        if (result.status >= 200 && result.status < 300) return;
      } catch { /* try the peer's next known LAN/tailnet address */ }
    }
  }

  private peerView(record: PairedPeerRecord): PeerView {
    const live = MacLinkRegistry.instance().peer(record.deviceId);
    return {
      deviceId: record.deviceId,
      name: record.name,
      platform: record.platform,
      pairedAt: record.pairedAt,
      trustSource: record.trustSource,
      grants: { ...record.grants },
      isOtherAccount: record.isOtherAccount,
      online: live?.online ?? false,
      route: live?.route ?? 'offline',
      lastSeenAt: live?.lastSeenAt ?? 0,
      ...(live?.rttMs !== undefined ? { rttMs: live.rttMs } : {}),
    };
  }

  private record(peer: PairRequest | PairResponse, tailnetLogin: string | null, epoch?: string, addresses?: string[], pairingRoute: 'tailnet' | 'lan' = 'lan'): PairedPeerRecord {
    return {
      deviceId: peer.deviceId,
      name: this.cleanName(peer.name),
      platform: peer.platform,
      publicKey: peer.publicKey,
      keyFingerprint: this.fingerprints.compute(peer.publicKey),
      tailnetLogin: tailnetLogin?.trim().toLowerCase() ?? null,
      pairingRoute,
      dnsName: peer.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      trustSource: 'code',
      grants: { useThisMac: true, thisMacCanUse: true },
      grantSources: { useThisMac: ['code'], thisMacCanUse: ['code'] },
      isOtherAccount: false,
      httpsPort: peer.httpsPort,
      addresses: this.normalizeAddresses(addresses ?? peer.addresses),
      pairedAt: Date.now(),
      epoch: 'epoch' in peer ? peer.epoch : (epoch ?? crypto.randomUUID()),
      trustSources: ['code'],
    };
  }

  private readPairRequest(value: unknown): PairRequest | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Record<string, unknown>;
    const addresses = this.readAddresses(row.addresses);
    if (typeof row.codeProof !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.codeProof)
      || typeof row.deviceId !== 'string' || !row.deviceId.trim()
      || typeof row.publicKey !== 'string' || Buffer.from(row.publicKey, 'base64').length !== 32 || Buffer.from(row.publicKey, 'base64').toString('base64') !== row.publicKey
      || typeof row.dnsName !== 'string' || !row.dnsName.trim()
      || !Number.isInteger(row.httpsPort) || Number(row.httpsPort) < 1 || Number(row.httpsPort) > 65535
      || typeof row.nonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.nonce)
      || !addresses
      || (row.transport !== 'tailnet' && row.transport !== 'lan')
      || !this.addressesMatchTransport(addresses, row.transport)
      || typeof row.hostNonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.hostNonce)
      || typeof row.signature !== 'string' || !row.signature
      || (row.platform !== 'darwin' && row.platform !== 'win32' && row.platform !== 'linux')) return null;
    return {
      codeProof: row.codeProof,
      deviceId: row.deviceId,
      name: typeof row.name === 'string' ? this.cleanName(row.name) : 'Sulla Desktop',
      platform: row.platform,
      publicKey: row.publicKey,
      dnsName: row.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      httpsPort: Number(row.httpsPort),
      addresses,
      transport: row.transport,
      hostNonce: row.hostNonce,
      nonce: row.nonce,
      signature: row.signature,
    };
  }

  private readPairResponse(value: unknown): PairResponse | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Record<string, unknown>;
    const addresses = this.readAddresses(row.addresses);
    if (typeof row.deviceId !== 'string' || !row.deviceId.trim() || typeof row.name !== 'string'
      || (row.platform !== 'darwin' && row.platform !== 'win32' && row.platform !== 'linux')
      || typeof row.publicKey !== 'string' || Buffer.from(row.publicKey, 'base64').length !== 32 || Buffer.from(row.publicKey, 'base64').toString('base64') !== row.publicKey
      || typeof row.dnsName !== 'string' || !row.dnsName.trim()
      || !Number.isInteger(row.httpsPort) || Number(row.httpsPort) < 1 || Number(row.httpsPort) > 65535
      || (row.tailnetLogin !== null && (typeof row.tailnetLogin !== 'string' || !row.tailnetLogin.trim())) || !addresses
      || (row.transport !== 'tailnet' && row.transport !== 'lan')
      || !this.addressesMatchTransport(addresses, row.transport)
      || (row.transport === 'lan' && row.tailnetLogin !== null)
      || typeof row.epoch !== 'string' || !row.epoch.trim()
      || typeof row.signature !== 'string' || typeof row.responseProof !== 'string') return null;
    return {
      deviceId: row.deviceId,
      name: this.cleanName(row.name),
      platform: row.platform,
      publicKey: row.publicKey,
      dnsName: row.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      httpsPort: Number(row.httpsPort),
      addresses,
      transport: row.transport,
      tailnetLogin: typeof row.tailnetLogin === 'string' ? row.tailnetLogin.trim().toLowerCase() : null,
      epoch: row.epoch,
      signature: row.signature,
      responseProof: row.responseProof,
    };
  }

  private currentPlatform(): 'darwin' | 'win32' | 'linux' {
    if (this.platform === 'win32' || this.platform === 'linux') return this.platform;
    return 'darwin';
  }

  private parseAddress(value: string): ParsedPeerAddress | null {
    const raw = value.trim();
    if (!raw || raw.length > 255 || /[\\/?#@]/.test(raw)) return null;

    let host = '';
    let portText: string | null = null;
    if (raw.startsWith('[')) {
      const closingBracket = raw.indexOf(']');
      if (closingBracket <= 1) return null;
      host = raw.slice(1, closingBracket);
      const suffix = raw.slice(closingBracket + 1);
      if (suffix) {
        if (!suffix.startsWith(':') || suffix.length === 1) return null;
        portText = suffix.slice(1);
      }
      if (net.isIP(host) !== 6) return null;
    } else if (net.isIP(raw) === 6) {
      host = raw;
    } else {
      const colon = raw.lastIndexOf(':');
      if (colon >= 0) {
        if (raw.indexOf(':') !== colon) return null;
        host = raw.slice(0, colon);
        portText = raw.slice(colon + 1);
      } else {
        host = raw;
      }
    }

    host = host.trim().toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    const family = net.isIP(host);
    if (family === 0) {
      if (host.length > 253 || host.split('.').some(label => label.length > 63
        || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
    }
    if (host.endsWith('.ts.net')) return null;
    const tailnet = this.isTailscaleIp(host);
    if (portText !== null && !/^\d{1,5}$/.test(portText)) return null;
    const port = portText === null ? (this.auth.getConfig().macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT) : Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    const urlHost = family === 6 ? `[${host}]` : host;
    let url: URL;
    try { url = new URL(`http://${urlHost}:${port}`) }
    catch { return null }
    return { url, transport: tailnet ? 'tailnet' : 'lan', usesTailnetNetwork: tailnet };
  }

  private readAddresses(value: unknown): string[] | null {
    if (!Array.isArray(value) || value.length < 1 || value.length > 16) return null;
    const addresses: string[] = [];
    for (const raw of value) {
      if (typeof raw !== 'string' || !raw.trim()) return null;
      try {
        const url = new URL(raw);
        if (url.protocol !== 'http:' || !url.hostname || url.hostname.endsWith('.ts.net') || url.username || url.password
          || (url.pathname !== '' && url.pathname !== '/') || url.search || url.hash) return null;
        addresses.push(url.origin);
      } catch { return null }
    }
    return [...new Set(addresses)];
  }

  private normalizeAddresses(addresses: string[]): string[] {
    const normalized = this.readAddresses(addresses);
    if (!normalized?.length) throw new Error('A paired device must have at least one valid direct address.');
    return normalized;
  }

  private addressesMatchTransport(addresses: string[], transport: unknown): boolean {
    if (transport !== 'tailnet' && transport !== 'lan') return false;
    return addresses.every(address => {
      try {
        const isTailnet = this.isTailscaleIp(new URL(address).hostname);
        return transport === 'tailnet' ? isTailnet : !isTailnet;
      } catch { return false }
    });
  }

  private isTailscaleIp(host: string): boolean {
    const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)
      && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }

  private isLoopbackAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    return normalized === '::1' || normalized === '127.0.0.1' || normalized.startsWith('127.');
  }

  private isPrivateLanAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '');
    const octets = normalized.split('.').map(Number);
    if (octets.length !== 4 || !octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255)) return false;
    return octets[0] === 10 ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 192 && octets[1] === 168);
  }

  private async tailnetIdentityForAddress(address: string): Promise<{ status: 'confirmed' | 'unavailable' | 'tagged'; login: string | null }> {
    try {
      const normalized = address.trim().toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '');
      const peer = (await this.tailnet.peers()).find(candidate => candidate.addresses.some(value =>
        value.trim().toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '') === normalized));
      if (!peer) return { status: 'unavailable', login: null };
      const login = peer.userLogin?.trim().toLowerCase() ?? '';
      const ownerStatus = peer.ownerStatus ?? (login ? 'confirmed' : 'unavailable');
      if (ownerStatus === 'tagged') return { status: 'tagged', login: null };
      return ownerStatus === 'confirmed' && login ? { status: 'confirmed', login } : { status: 'unavailable', login: null };
    } catch { return { status: 'unavailable', login: null } }
  }

  private async tailnetSocketAgentForAddress(url: string): Promise<import('node:http').Agent | undefined> {
    const target = new URL(url);
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (!this.isTailscaleIp(host)) return undefined;
    const socket = await this.tailnet.dial(host, Number(target.port || '80'), { timeoutMs: 8_000 });
    return new TailnetSocketAgent(socket);
  }

  private addressesForTransport(transport: 'tailnet' | 'lan', status: TailnetProviderStatus, port: number): string[] {
    if (transport === 'lan') return this.coordinator.getMacLinkListenerAddresses();
    if (status.state !== 'ok') return [];
    return [...new Set(status.selfAddresses.flatMap(address => {
      const host = address.trim().toLowerCase().replace(/^\[|\]$/g, '');
      if (!this.isTailscaleIp(host)) return [];
      const urlHost = net.isIP(host) === 6 ? `[${host}]` : host;
      return [`http://${urlHost}:${port}`];
    }))];
  }

  private cleanName(name: string): string { return name.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Sulla Desktop' }
  private errorText(error: unknown, fallback: string): string { return error instanceof Error ? error.message : fallback }
  private failure(reason: PairJoinFailureReason, message: string): PairJoinResult {
    return { ok: false, reason, message };
  }
  private incomingFailure(reason: 'bad-code' | 'expired' | 'locked' | 'different-login' | 'already-paired' | 'error', message: string) {
    return { ok: false as const, reason, message };
  }
}
