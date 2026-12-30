// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import os from 'node:os';

import type { RemoteAccessAuth } from '../../remoteWeb/RemoteAccessAuth';
import type { RemoteAccessStatus } from '@pkg/shared/remoteAccess';
import { DEFAULT_REMOTE_HTTPS_PORT } from '../../remoteWeb/RemoteAccessAuth';
import { MacLinkRegistry } from '../MacLinkRegistry';
import type { LinkRoute, PeerDeviceId } from '../MacLinkContract';
import type { PairedPeerRecord, PeerDirectory } from '../PeerDirectory';
import { DeviceKeyPeerAuthenticator } from './DeviceKeyPeerAuthenticator';
import { TailnetMacDiscovery, type TailnetMacDiscoveryResult } from './TailnetMacDiscovery';
import type { RemoteAccessCoordinator } from '../../remoteWeb/RemoteAccessCoordinator';

export interface PeerView {
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  pairedAt: number;
  online: boolean;
  route: LinkRoute;
  lastSeenAt: number;
  rttMs?: number;
}

export type PairJoinResult =
  | { ok: true; peer: PeerView }
  | { ok: false; reason: 'bad-code' | 'expired' | 'different-login' | 'unreachable' | 'tailscale-missing' | 'already-paired' | 'error'; message: string };
type PairJoinFailureReason = Exclude<PairJoinResult, { ok: true }>['reason'];

interface LocalIdentity {
  deviceId(): Promise<string>;
}

interface PairRequest {
  code: string;
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  publicKey: string;
  dnsName: string;
  httpsPort: number;
  nonce: string;
}

interface PairResponse {
  deviceId: string;
  name: string;
  platform: 'darwin' | 'win32' | 'linux';
  publicKey: string;
  dnsName: string;
  httpsPort: number;
  tailnetLogin: string;
  epoch: string;
  signature: string;
}

/** The mutual short-code pairing and revocation application service. */
export class MacPairingService {
  constructor(
    private readonly directory: PeerDirectory,
    private readonly authenticator: DeviceKeyPeerAuthenticator,
    private readonly discovery: TailnetMacDiscovery,
    private readonly coordinator: RemoteAccessCoordinator,
    private readonly auth: RemoteAccessAuth,
    private readonly identity: LocalIdentity,
    private readonly hostName: () => string = os.hostname,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {}

  discover(): Promise<TailnetMacDiscoveryResult> { return this.discovery.discover() }

  async startCode(): Promise<{ code: string; expiresAt: string }> {
    await this.ensureRemoteAccess();
    await this.coordinator.cancelPairing();
    const pairing = await this.auth.startMacPairing();
    return { code: pairing.token, expiresAt: pairing.expiresAt };
  }

  async cancelCode(): Promise<void> {
    await this.auth.cancelMacPairing();
    await this.coordinator.cancelPairing();
  }

  async join(dnsName: string, code: string): Promise<PairJoinResult> {
    const found = await this.discovery.discover();
    if (found.tailscale === 'not-installed') return this.failure('tailscale-missing', found.message ?? 'Install Tailscale to pair Macs.');
    if (found.tailscale !== 'ok') return this.failure('unreachable', found.message ?? 'Tailscale is not ready.');
    const target = found.macs.find(mac => this.sameDns(mac.dnsName, dnsName));
    if (!target || !target.online) return this.failure('unreachable', 'That Mac is not currently online on this tailnet.');
    if (target.paired) return this.failure('already-paired', 'That Mac is already paired. Revoke it first to pair again.');
    if (!/^[A-HJ-NP-Z2-9]{6}$/.test(code.trim().toUpperCase())) return this.failure('bad-code', 'Enter the six-character code shown on the other Mac.');

    let localStatus: RemoteAccessStatus;
    try { localStatus = await this.ensureRemoteAccess() }
    catch (error) { return this.failure('error', this.errorText(error, 'Could not enable Remote Access for pairing.')) }
    const localDeviceId = await this.identity.deviceId();
    const nonce = this.authenticator.createChallenge();
    const request: PairRequest = {
      code: code.trim().toUpperCase(),
      deviceId: localDeviceId,
      name: this.cleanName(this.hostName()),
      platform: this.currentPlatform(),
      publicKey: await this.authenticator.publicKey(),
      dnsName: localStatus.tailscale.dnsName ?? found.selfDnsName ?? '',
      httpsPort: localStatus.config.httpsPort,
      nonce,
    };
    if (!request.dnsName) return this.failure('error', 'This Mac has no MagicDNS name yet. Enable MagicDNS in Tailscale and retry.');

    let response: Response;
    try {
      response = await this.postJson(`https://${target.dnsName}:${DEFAULT_REMOTE_HTTPS_PORT}/api/remote/v1/mac-pair`, request);
    } catch (error) {
      return this.failure('unreachable', this.errorText(error, 'Could not reach the selected Mac through Tailscale.'));
    }
    let body: Record<string, unknown>;
    try { body = await response.json() as Record<string, unknown> }
    catch { return this.failure('error', 'The selected Mac returned an unreadable pairing response.') }
    if (!response.ok || body.ok !== true) {
      const reason = body.reason;
      const mapped = reason === 'bad-code' || reason === 'expired' || reason === 'different-login' || reason === 'already-paired'
        ? reason : (response.status === 429 ? 'error' : 'error');
      return this.failure(mapped, typeof body.message === 'string' ? body.message : 'The selected Mac refused pairing.');
    }
    const peer = this.readPairResponse(body);
    const signature = typeof body.signature === 'string' ? body.signature : '';
    if (!peer || !signature || peer.deviceId === localDeviceId || !this.sameDns(peer.dnsName, target.dnsName)) {
      return this.failure('error', 'The selected Mac returned invalid identity details.');
    }
    if (!found.selfLogin || !this.authenticator.sameLogin(found.selfLogin, peer.tailnetLogin)) {
      return this.failure('different-login', 'The selected Mac is signed into a different Tailscale login.');
    }
    if (!this.authenticator.verifyInitialPeerProof({
      publicKey: peer.publicKey,
      deviceId: peer.deviceId,
      localDeviceId,
      nonce,
      signature,
      tailnetLogin: peer.tailnetLogin,
      epoch: peer.epoch,
      name: peer.name,
      platform: peer.platform,
      dnsName: peer.dnsName,
      httpsPort: peer.httpsPort,
    })) return this.failure('error', 'The selected Mac could not prove possession of its device key.');

    const record = this.record(peer, peer.tailnetLogin);
    try { await this.directory.add(record) }
    catch (error) {
      const message = this.errorText(error, 'Could not save the paired Mac record.');
      return this.failure(/already paired/i.test(message) ? 'already-paired' : 'error', message);
    }
    return { ok: true, peer: this.peerView(record) };
  }

  async acceptIncomingPair(request: unknown, headers: Record<string, string | string[] | undefined>): Promise<
    | { ok: true; peer: PairResponse }
    | { ok: false; reason: 'bad-code' | 'expired' | 'different-login' | 'already-paired' | 'error'; message: string }
  > {
    const auth = this.auth;
    if (!auth.getConfig().enabled) return this.incomingFailure('error', 'Remote Access is not enabled on this Mac.');
    const ownerLogin = auth.getOwnerTailscaleLogin();
    const callerLogin = auth.getTailscaleLoginHeader(headers);
    if (!ownerLogin || !callerLogin || !this.authenticator.sameLogin(ownerLogin, callerLogin)) {
      return this.incomingFailure('different-login', 'Pairing is allowed only from a Mac signed into this Tailscale login.');
    }
    const value = this.readPairRequest(request);
    if (!value) return this.incomingFailure('error', 'The pairing request is incomplete or invalid.');
    const tailnet = await this.discovery.discover();
    if (tailnet.tailscale !== 'ok') return this.incomingFailure('error', 'Tailscale is not ready on this Mac. Re-check Tailscale and try again.');
    const sourceMac = tailnet.macs.find(mac => this.sameDns(mac.dnsName, value.dnsName));
    if (!sourceMac || !sourceMac.online) return this.incomingFailure('different-login', 'The requesting Mac is not online on this tailnet.');
    value.dnsName = sourceMac.dnsName;
    value.name = sourceMac.name;
    const localDeviceId = await this.identity.deviceId();
    if (value.deviceId === localDeviceId) return this.incomingFailure('error', 'A Mac cannot pair with itself.');
    const existing = this.directory.list().find(peer => peer.deviceId === value.deviceId);
    if (existing && existing.publicKey !== value.publicKey) {
      return this.incomingFailure('already-paired', 'That device ID is pinned to a different key. Revoke it locally before pairing a replacement device.');
    }
    const consumed = await auth.consumeMacPairingCode(value.code);
    if (consumed === 'expired') return this.incomingFailure('expired', 'The pairing code expired or was already used. Start a new code on this Mac.');
    if (consumed === 'bad-code') return this.incomingFailure('bad-code', 'The pairing code is incorrect.');

    const epoch = crypto.randomUUID();
    if (existing) await this.directory.revoke(existing.deviceId);
    const peer = this.record(value, ownerLogin, epoch);
    const ownPublicKey = await this.authenticator.publicKey();
    const name = this.cleanName(this.hostName());
    const dnsName = this.discoveryResultSelfDns(peer.dnsName);
    const httpsPort = auth.getConfig().httpsPort;
    const signature = await this.authenticator.signPairingResponse({
      nonce: value.nonce,
      localDeviceId,
      peerDeviceId: value.deviceId,
      tailnetLogin: ownerLogin,
      epoch: peer.epoch,
      publicKey: ownPublicKey,
      name,
      platform: this.currentPlatform(),
      dnsName,
      httpsPort,
    });
    try { await this.directory.add(peer) }
    catch (error) {
      const message = this.errorText(error, 'Could not save the paired Mac record.');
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
        tailnetLogin: ownerLogin,
        epoch: peer.epoch,
        signature,
      },
    };
  }

  async acceptUnpair(request: unknown, headers: Record<string, string | string[] | undefined>): Promise<boolean> {
    if (!request || typeof request !== 'object' || !this.auth.getConfig().enabled) return false;
    const value = request as Record<string, unknown>;
    const callerLogin = this.auth.getTailscaleLoginHeader(headers);
    const ownerLogin = this.auth.getOwnerTailscaleLogin();
    if (!callerLogin || !ownerLogin || !this.authenticator.sameLogin(callerLogin, ownerLogin)) return false;
    if (typeof value.deviceId !== 'string' || typeof value.nonce !== 'string' || typeof value.signature !== 'string'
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
    return true;
  }

  peers(): PeerView[] { return this.directory.list().map(peer => this.peerView(peer)) }

  async revoke(deviceId: PeerDeviceId): Promise<{ ok: boolean }> {
    const peer = this.directory.list().find(value => value.deviceId === deviceId);
    if (!peer) return { ok: false };
    await this.directory.revoke(deviceId);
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

  private async ensureRemoteAccess(): Promise<RemoteAccessStatus> {
    let status = await this.coordinator.getStatus();
    if (!status.config.enabled || !status.serverRunning || !status.tailscale.serveActive) status = await this.coordinator.enable();
    if (!status.config.enabled || !status.serverRunning || !status.tailscale.serveActive) {
      const detail = status.lastError || status.tailscale.issues.find(issue => issue.severity === 'error')?.detail;
      throw new Error(detail || 'Enable Tailscale Remote Access before pairing this Mac.');
    }
    return status;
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
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 2_500);
    try {
      await fetch(`https://${peer.dnsName}:${peer.httpsPort}/api/remote/v1/mac-unpair`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: new URL(`https://${peer.dnsName}:${peer.httpsPort}`).origin },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
    } finally { clearTimeout(timeout) }
  }

  private peerView(record: PairedPeerRecord): PeerView {
    const live = MacLinkRegistry.instance().peer(record.deviceId);
    return {
      deviceId: record.deviceId,
      name: record.name,
      platform: record.platform,
      pairedAt: record.pairedAt,
      online: live?.online ?? false,
      route: live?.route ?? 'offline',
      lastSeenAt: live?.lastSeenAt ?? 0,
      ...(live?.rttMs !== undefined ? { rttMs: live.rttMs } : {}),
    };
  }

  private record(peer: PairRequest | PairResponse, tailnetLogin: string, epoch?: string): PairedPeerRecord {
    const key = Buffer.from(peer.publicKey, 'base64');
    return {
      deviceId: peer.deviceId,
      name: this.cleanName(peer.name),
      platform: peer.platform,
      publicKey: peer.publicKey,
      keyFingerprint: crypto.createHash('sha256').update(key).digest('hex'),
      tailnetLogin: tailnetLogin.trim().toLowerCase(),
      dnsName: peer.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      httpsPort: peer.httpsPort,
      pairedAt: Date.now(),
      epoch: 'epoch' in peer ? peer.epoch : (epoch ?? crypto.randomUUID()),
    };
  }

  private readPairRequest(value: unknown): PairRequest | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Record<string, unknown>;
    if (typeof row.code !== 'string' || typeof row.deviceId !== 'string' || !row.deviceId.trim()
      || typeof row.publicKey !== 'string' || Buffer.from(row.publicKey, 'base64').length !== 32 || Buffer.from(row.publicKey, 'base64').toString('base64') !== row.publicKey
      || typeof row.dnsName !== 'string' || !row.dnsName.trim()
      || !Number.isInteger(row.httpsPort) || Number(row.httpsPort) < 1 || Number(row.httpsPort) > 65535
      || typeof row.nonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.nonce)
      || (row.platform !== 'darwin' && row.platform !== 'win32' && row.platform !== 'linux')) return null;
    return {
      code: row.code,
      deviceId: row.deviceId,
      name: typeof row.name === 'string' ? this.cleanName(row.name) : 'Sulla Desktop',
      platform: row.platform,
      publicKey: row.publicKey,
      dnsName: row.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      httpsPort: Number(row.httpsPort),
      nonce: row.nonce,
    };
  }

  private readPairResponse(value: unknown): PairResponse | null {
    if (!value || typeof value !== 'object') return null;
    const row = value as Record<string, unknown>;
    if (typeof row.deviceId !== 'string' || !row.deviceId.trim() || typeof row.name !== 'string'
      || (row.platform !== 'darwin' && row.platform !== 'win32' && row.platform !== 'linux')
      || typeof row.publicKey !== 'string' || Buffer.from(row.publicKey, 'base64').length !== 32 || Buffer.from(row.publicKey, 'base64').toString('base64') !== row.publicKey
      || typeof row.dnsName !== 'string' || !row.dnsName.trim()
      || !Number.isInteger(row.httpsPort) || Number(row.httpsPort) < 1 || Number(row.httpsPort) > 65535
      || typeof row.tailnetLogin !== 'string' || !row.tailnetLogin.trim() || typeof row.epoch !== 'string' || !row.epoch.trim()
      || typeof row.signature !== 'string') return null;
    return {
      deviceId: row.deviceId,
      name: this.cleanName(row.name),
      platform: row.platform,
      publicKey: row.publicKey,
      dnsName: row.dnsName.trim().toLowerCase().replace(/\.$/, ''),
      httpsPort: Number(row.httpsPort),
      tailnetLogin: row.tailnetLogin.trim().toLowerCase(),
      epoch: row.epoch,
      signature: row.signature,
    };
  }

  private currentPlatform(): 'darwin' | 'win32' | 'linux' {
    if (this.platform === 'win32' || this.platform === 'linux') return this.platform;
    return 'darwin';
  }

  private cleanName(name: string): string { return name.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Sulla Desktop' }
  private sameDns(left: string, right: string): boolean { return left.trim().toLowerCase().replace(/\.$/, '') === right.trim().toLowerCase().replace(/\.$/, '') }
  private errorText(error: unknown, fallback: string): string { return error instanceof Error ? error.message : fallback }
  private failure(reason: PairJoinFailureReason, message: string): PairJoinResult {
    return { ok: false, reason, message };
  }
  private incomingFailure(reason: 'bad-code' | 'expired' | 'different-login' | 'already-paired' | 'error', message: string) {
    return { ok: false as const, reason, message };
  }
  private async postJson(url: string, body: unknown): Promise<Response> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8_000);
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: new URL(url).origin },
        body: JSON.stringify(body),
        signal: controller.signal,
        redirect: 'error',
      });
    } finally { clearTimeout(timeout) }
  }

  /** B does not need a Tailscale status rescan for its own DNS name; coordinator auth context is authoritative. */
  private discoveryResultSelfDns(fallback: string): string {
    return this.coordinator.getLastTailscaleStatus().dnsName ?? fallback;
  }
}
