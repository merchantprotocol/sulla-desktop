// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import net from 'node:net';
import os from 'node:os';

import type { PeerDirectory, PairedPeerRecord } from '../PeerDirectory';
import type { RemoteAccessAuth } from '../../remoteWeb/RemoteAccessAuth';
import { DEFAULT_MAC_LINK_LOCAL_PORT } from '../../remoteWeb/RemoteAccessAuth';
import type { MacPairingHttpClient } from './MacPairingHttpClient';
import type { IAccountDeviceApprovals } from './AccountDeviceApprovals';
import { MacAccessProtocol, type MacAccessState } from './MacAccessProtocol';
import { PendingPeerRequests, type PendingPeerRequest } from './PendingPeerRequests';

const ACCESS_CHALLENGE_TTL_MS = 30_000;
const STATUS_POLL_INTERVAL_MS = 3_000;
const ACCESS_REQUEST_WINDOW_MS = 15 * 60_000;
const ACCESS_REQUEST_LIMIT = 5;
const ACCESS_ROUTE_LIMIT = 10;

export interface PendingPeerView {
  deviceId: string;
  displayName: string;
  keyFingerprint: string;
  sourceAddress: string;
  firstSeen: number;
  grants: Readonly<{ useThisMac: false; thisMacCanUse: false }>;
}

export type MacAccessEvent =
  | { type: 'pending-added'; peer: PendingPeerView }
  | { type: 'key-mismatch'; deviceId: string; displayName: string; sourceAddress: string; expectedFingerprint?: string; presentedFingerprint: string }
  | { type: 'access-status'; deviceId: string; state: MacAccessState | 'expired' | 'error'; message?: string };

export type MacAccessRequestResult =
  | { ok: true; hostDeviceId: string; hostPublicKey: string; hostFingerprint: string; sig: string }
  | { ok: false; reason: 'invalid' | 'rate-limited' | 'key-mismatch' | 'rejected' | 'error'; message: string };

interface LocalIdentity { deviceId(): Promise<string> }
interface ParsedAccessRequest {
  deviceId: string;
  displayName: string;
  publicKey: string;
  requesterNonce: string;
  hostNonce: string;
  sig: string;
}

/** Salt-style key acceptance, entirely before the unchanged pinned-key link handshake. */
export class MacAccessService {
  private readonly challenges = new Map<string, { sourceAddress: string; expiresAt: number }>();
  private readonly challengeRates = new Map<string, { startedAt: number; count: number }>();
  private readonly requestSourceRates = new Map<string, { startedAt: number; count: number }>();
  private readonly requestDeviceRates = new Map<string, { startedAt: number; count: number }>();
  private readonly pollTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly lastPollAt = new Map<string, number>();
  private readonly incomingDecisions = new Set<string>();
  private readonly listeners = new Set<(event: MacAccessEvent) => void>();
  private readonly unsubscribeApprovals: () => void;

  constructor(
    private readonly directory: PeerDirectory,
    private readonly pending: PendingPeerRequests,
    private readonly protocol: MacAccessProtocol,
    private readonly identity: LocalIdentity,
    private readonly http: MacPairingHttpClient,
    private readonly auth: RemoteAccessAuth,
    private readonly approvals: IAccountDeviceApprovals,
    private readonly hostName: () => string = os.hostname,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly now: () => number = Date.now,
  ) {
    this.unsubscribeApprovals = approvals.on('changed', () => { void this.syncAccountApprovals(true).catch(() => undefined) });
  }

  async initialize(): Promise<void> {
    await this.syncAccountApprovals(false);
    for (const request of this.pending.outgoing()) this.schedulePoll(request.deviceId);
  }

  close(): void {
    this.unsubscribeApprovals();
    for (const timer of this.pollTimers.values()) clearTimeout(timer);
    this.pollTimers.clear();
  }

  on(listener: (event: MacAccessEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  ownFingerprint(): Promise<string> { return this.protocol.publicKey().then(key => this.protocol.fingerprint(key)) }

  pendingPeers(): PendingPeerView[] {
    return this.pending.pendingIncoming().map(request => this.toPendingView(request));
  }

  hasPendingStatusRequests(): boolean { return this.pending.incomingRecords().length > 0 }

  issueChallenge(sourceAddress: string): string | null {
    const source = this.normalizeSource(sourceAddress);
    if (!source || !this.isLanAddress(source) || !this.allowRate(this.challengeRates, source, ACCESS_ROUTE_LIMIT, 60_000)) return null;
    this.pruneChallenges();
    while (this.challenges.size >= 512) {
      const oldest = this.challenges.keys().next().value;
      if (oldest === undefined) break;
      this.challenges.delete(oldest);
    }
    const nonce = crypto.randomBytes(32).toString('base64url');
    this.challenges.set(nonce, { sourceAddress: source, expiresAt: this.now() + ACCESS_CHALLENGE_TTL_MS });
    return nonce;
  }

  async challenge(sourceAddress: string): Promise<{ nonce: string; hostDeviceId: string } | null> {
    const nonce = this.issueChallenge(sourceAddress);
    return nonce ? { nonce, hostDeviceId: await this.identity.deviceId() } : null;
  }

  async acceptRequest(input: unknown, sourceAddress: string): Promise<MacAccessRequestResult> {
    const source = this.normalizeSource(sourceAddress);
    const request = this.readRequest(input);
    if (!source || !this.isLanAddress(source) || !request) return { ok: false, reason: 'invalid', message: 'The device access request is invalid or did not arrive from the local network.' };
    const challenge = this.challenges.get(request.hostNonce);
    if (!challenge || challenge.expiresAt <= this.now() || challenge.sourceAddress !== source) {
      return { ok: false, reason: 'error', message: 'The one-time device access challenge expired or was already used.' };
    }
    if (!this.allowRate(this.requestSourceRates, source, ACCESS_REQUEST_LIMIT, ACCESS_REQUEST_WINDOW_MS) ||
        !this.allowRate(this.requestDeviceRates, request.deviceId, ACCESS_REQUEST_LIMIT, ACCESS_REQUEST_WINDOW_MS)) {
      return { ok: false, reason: 'rate-limited', message: 'Too many device access requests for this device. Try again later.' };
    }

    const hostDeviceId = await this.identity.deviceId();
    const transcriptFields = { hostNonce: request.hostNonce, requesterNonce: request.requesterNonce, deviceId: request.deviceId, publicKey: request.publicKey, hostDeviceId };
    if (!this.protocol.verify(request.publicKey, MacAccessProtocol.request(transcriptFields), request.sig)) {
      return { ok: false, reason: 'invalid', message: 'The requesting device could not prove possession of its device key.' };
    }
    // Verify before consuming the challenge, then re-check its identity to make
    // simultaneous replays single-use without letting invalid proofs burn it.
    if (this.challenges.get(request.hostNonce) !== challenge || challenge.expiresAt <= this.now() || challenge.sourceAddress !== source) {
      return { ok: false, reason: 'error', message: 'The one-time device access challenge expired or was already used.' };
    }
    this.challenges.delete(request.hostNonce);
    if (request.deviceId === hostDeviceId) return { ok: false, reason: 'invalid', message: 'A device cannot request access to itself.' };

    const existing = this.directory.get(request.deviceId);
    const storedNameMatch = this.directory.findByName?.(request.displayName);
    const nameCollision = storedNameMatch && storedNameMatch.deviceId !== request.deviceId
      ? storedNameMatch
      : this.directory.list().find(peer => this.sameName(peer.name, request.displayName) && peer.deviceId !== request.deviceId);
    const pendingCollision = this.pending.incomingRecords().find(peer => this.sameName(peer.displayName, request.displayName) && peer.deviceId !== request.deviceId);
    if ((existing && existing.publicKey !== request.publicKey) || nameCollision || pendingCollision) {
      const expectedKey = existing?.publicKey ?? nameCollision?.publicKey ?? pendingCollision?.publicKey;
      this.emit({
        type: 'key-mismatch',
        deviceId: request.deviceId,
        displayName: request.displayName,
        sourceAddress: source,
        ...(expectedKey ? { expectedFingerprint: this.protocol.fingerprint(expectedKey) } : {}),
        presentedFingerprint: this.protocol.fingerprint(request.publicKey),
      });
      return { ok: false, reason: 'key-mismatch', message: 'This device ID or name is already pinned to a different device.' };
    }

    const blocked = this.pending.incoming(request.deviceId);
    if (blocked && blocked.publicKey !== request.publicKey) {
      this.emit({ type: 'key-mismatch', deviceId: request.deviceId, displayName: request.displayName, sourceAddress: source,
        expectedFingerprint: blocked.keyFingerprint, presentedFingerprint: this.protocol.fingerprint(request.publicKey) });
      return { ok: false, reason: 'key-mismatch', message: 'This device ID is already pinned to a different device key.' };
    }
    if (blocked?.state === 'rejected') {
      return { ok: false, reason: 'rejected', message: 'This device was rejected and is blocked for 24 hours.' };
    }

    const hostPublicKey = await this.protocol.publicKey();
    const responseSignature = await this.protocol.sign(MacAccessProtocol.response(transcriptFields));
    const epoch = this.protocol.epoch(MacAccessProtocol.request(transcriptFields));
    if (existing && existing.publicKey === request.publicKey && !existing.revokedAt && existing.grants.useThisMac) {
      const grantSources = {
        useThisMac: [...new Set([...existing.grantSources.useThisMac, 'lan-accepted' as const])],
        thisMacCanUse: [...existing.grantSources.thisMacCanUse],
      };
      await this.directory.update(request.deviceId, {
        trustSources: [...new Set([...existing.trustSources, 'lan-accepted' as const])],
        grants: { useThisMac: grantSources.useThisMac.length > 0, thisMacCanUse: grantSources.thisMacCanUse.length > 0 },
        grantSources,
      });
      this.pending.acceptIncoming(request.deviceId);
      return {
        ok: true,
        hostDeviceId,
        hostPublicKey,
        hostFingerprint: this.protocol.fingerprint(hostPublicKey),
        sig: responseSignature,
      };
    }

    try {
      const queued = this.pending.queueIncoming({
        direction: 'incoming',
        deviceId: request.deviceId,
        requesterDeviceId: request.deviceId,
        hostDeviceId,
        displayName: request.displayName,
        publicKey: request.publicKey,
        hostPublicKey,
        keyFingerprint: this.protocol.fingerprint(request.publicKey),
        sourceAddress: source,
        firstSeen: this.now(),
        expiresAt: this.now() + PendingPeerRequests.PENDING_TTL_MS,
        hostNonce: request.hostNonce,
        requesterNonce: request.requesterNonce,
        epoch,
        state: 'pending',
        grants: { useThisMac: false, thisMacCanUse: false },
      });
      if (queued.request.state !== 'pending') {
        return { ok: false, reason: 'rejected', message: 'This device was rejected and is blocked for 24 hours.' };
      }
      if (queued.created) this.emit({ type: 'pending-added', peer: this.toPendingView(queued.request) });
    } catch (error) {
      return { ok: false, reason: 'error', message: error instanceof Error ? error.message : 'Could not queue the device access request.' };
    }
    return {
      ok: true,
      hostDeviceId,
      hostPublicKey,
      hostFingerprint: this.protocol.fingerprint(hostPublicKey),
      sig: responseSignature,
    };
  }

  async status(input: unknown, sourceAddress: string): Promise<{ ok: boolean; hostDeviceId?: string; deviceId?: string; nonce?: string; state?: MacAccessState; epoch?: string; sig?: string }> {
    const source = this.normalizeSource(sourceAddress);
    if (!source || !this.isLanAddress(source) || !input || typeof input !== 'object') return { ok: false };
    const row = input as Record<string, unknown>;
    if (typeof row.deviceId !== 'string' || !row.deviceId || typeof row.nonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.nonce) ||
        typeof row.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(row.sig)) return { ok: false };
    const hostDeviceId = await this.identity.deviceId();
    const pending = this.pending.incoming(row.deviceId);
    const peer = this.directory.get(row.deviceId);
    const publicKey = pending?.publicKey ?? peer?.publicKey;
    if (!publicKey || (!pending && !(peer && !peer.revokedAt && peer.grants.useThisMac))) return { ok: false };
    if (!this.protocol.verify(publicKey, MacAccessProtocol.statusRequest(row.deviceId, row.nonce, hostDeviceId), row.sig)) return { ok: false };
    const accepted = !!peer && !peer.revokedAt && peer.publicKey === publicKey && peer.grants.useThisMac;
    const state: MacAccessState = accepted ? 'accepted' : pending?.state === 'accepted' ? 'rejected' : pending?.state ?? 'pending';
    const epoch = accepted ? peer.epoch : pending?.epoch ?? peer?.epoch;
    if (!epoch) return { ok: false };
    const sig = await this.protocol.sign(MacAccessProtocol.statusResponse(row.deviceId, row.nonce, state, hostDeviceId, epoch));
    return { ok: true, hostDeviceId, deviceId: row.deviceId, nonce: row.nonce, state, epoch, sig };
  }

  async accept(deviceId: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.incomingDecisions.has(deviceId)) return { ok: false, reason: 'decision-in-progress' };
    const request = this.pending.incoming(deviceId);
    if (!request || request.state !== 'pending') return { ok: false, reason: 'pending-request-not-found' };
    this.incomingDecisions.add(deviceId);
    try {
      const existing = this.directory.get(deviceId);
      if (existing && existing.publicKey !== request.publicKey) {
        this.emit({ type: 'key-mismatch', deviceId, displayName: request.displayName, sourceAddress: request.sourceAddress,
          expectedFingerprint: this.protocol.fingerprint(existing.publicKey), presentedFingerprint: request.keyFingerprint });
        return { ok: false, reason: 'key-mismatch' };
      }
      const sameAccount = await this.isApprovedSameAccount(deviceId, request.publicKey);
      const currentRequest = this.pending.incoming(deviceId);
      if (!currentRequest || currentRequest.state !== 'pending' || currentRequest.publicKey !== request.publicKey) {
        return { ok: false, reason: 'pending-request-not-found' };
      }
      const currentPeer = this.directory.get(deviceId);
      if (currentPeer && currentPeer.publicKey !== currentRequest.publicKey) {
        this.emit({ type: 'key-mismatch', deviceId, displayName: currentRequest.displayName, sourceAddress: currentRequest.sourceAddress,
          expectedFingerprint: this.protocol.fingerprint(currentPeer.publicKey), presentedFingerprint: currentRequest.keyFingerprint });
        return { ok: false, reason: 'key-mismatch' };
      }
      const address = this.sourceEndpoint(currentRequest.sourceAddress);
      if (!address) return { ok: false, reason: 'source-address-unavailable' };
      const activeExisting = currentPeer && !currentPeer.revokedAt ? currentPeer : undefined;
      const grantSources = {
        useThisMac: [...new Set([...(activeExisting?.grantSources.useThisMac ?? []), 'lan-accepted' as const, ...(sameAccount ? ['sulla-account' as const] : [])])],
        thisMacCanUse: [...new Set([...(activeExisting?.grantSources.thisMacCanUse ?? []), ...(sameAccount ? ['sulla-account' as const] : [])])],
      };
      const record: PairedPeerRecord = {
        deviceId,
        name: currentRequest.displayName,
        platform: this.currentPlatform(),
        publicKey: currentRequest.publicKey,
        keyFingerprint: currentRequest.keyFingerprint,
        tailnetLogin: null,
        pairingRoute: 'lan',
        dnsName: currentRequest.sourceAddress.toLowerCase(),
        httpsPort: this.linkPort(),
        addresses: [address],
        pairedAt: this.now(),
        epoch: currentRequest.epoch,
        trustSource: sameAccount ? 'sulla-account' : 'lan-accepted',
        trustSources: [...new Set([...(activeExisting?.trustSources ?? []), 'lan-accepted' as const, ...(sameAccount ? ['sulla-account' as const] : [])])],
        grants: { useThisMac: grantSources.useThisMac.length > 0, thisMacCanUse: grantSources.thisMacCanUse.length > 0 },
        grantSources,
        isOtherAccount: !sameAccount,
      };
      if (activeExisting) await this.directory.update(deviceId, {
        trustSources: record.trustSources, grants: record.grants, grantSources: record.grantSources,
      });
      else await this.directory.add(record);
      this.pending.acceptIncoming(deviceId);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'could-not-pin-peer' };
    } finally {
      this.incomingDecisions.delete(deviceId);
    }
  }

  async reject(deviceId: string): Promise<{ ok: boolean }> {
    if (this.incomingDecisions.has(deviceId)) return { ok: false };
    this.incomingDecisions.add(deviceId);
    try {
      const request = this.pending.rejectIncoming(deviceId);
      return { ok: !!request };
    } finally {
      this.incomingDecisions.delete(deviceId);
    }
  }

  async requestAccess(address: string, displayName?: string): Promise<{ ok: boolean; deviceId?: string; fingerprint?: string; message?: string }> {
    const target = this.parseTarget(address);
    if (!target) return { ok: false, message: 'Choose a private LAN address for the device you want to link.' };
    const localDeviceId = await this.identity.deviceId();
    const publicKey = await this.protocol.publicKey();
    let hostNonceResponse: { status: number; body: unknown };
    try { hostNonceResponse = await this.http.request(new URL('/api/remote/v1/mac-access/challenge', target).toString(), 'GET', undefined, undefined, 8_000) }
    catch { return { ok: false, message: 'Could not reach the selected device on the local network.' } }
    const challengeBody = hostNonceResponse.body && typeof hostNonceResponse.body === 'object' ? hostNonceResponse.body as Record<string, unknown> : {};
    const hostNonce = typeof challengeBody.nonce === 'string' ? challengeBody.nonce : '';
    if (hostNonceResponse.status < 200 || hostNonceResponse.status >= 300 || !/^[A-Za-z0-9_-]{32,64}$/.test(hostNonce)) {
      return { ok: false, message: 'The selected device is not accepting local access requests.' };
    }
    const requesterNonce = crypto.randomBytes(32).toString('base64url');
    const requestFields = { hostNonce, requesterNonce, deviceId: localDeviceId, publicKey, hostDeviceId: '' };
    // The host id is unknown until its signed response. The request carries no separate host id;
    // the protocol binds it after the host issues the challenge response below.
    const challengeIdentity = challengeBody.hostDeviceId;
    if (typeof challengeIdentity !== 'string' || !challengeIdentity) return { ok: false, message: 'The selected device did not identify itself in the challenge.' };
    requestFields.hostDeviceId = challengeIdentity;
    const requestSig = await this.protocol.sign(MacAccessProtocol.request(requestFields));
    let result: { status: number; body: unknown };
    try {
      result = await this.http.request(new URL('/api/remote/v1/mac-access/request', target).toString(), 'POST', {
        deviceId: localDeviceId,
        displayName: this.cleanName(this.hostName()),
        publicKey,
        requesterNonce,
        hostNonce,
        sig: requestSig,
      }, undefined, 8_000);
    } catch { return { ok: false, message: 'Could not send the local access request to the selected device.' } }
    if (result.status < 200 || result.status >= 300 || !result.body || typeof result.body !== 'object') {
      return { ok: false, message: 'The selected device refused the local access request.' };
    }
    const response = result.body as Record<string, unknown>;
    if (typeof response.hostDeviceId !== 'string' || response.hostDeviceId !== requestFields.hostDeviceId ||
        typeof response.hostPublicKey !== 'string' || typeof response.hostFingerprint !== 'string' || typeof response.sig !== 'string' ||
        this.protocol.fingerprint(response.hostPublicKey) !== response.hostFingerprint ||
        !this.protocol.verify(response.hostPublicKey, MacAccessProtocol.response({ ...requestFields, hostDeviceId: response.hostDeviceId }), response.sig)) {
      return { ok: false, message: 'The selected device could not prove its device key.' };
    }
    const epoch = this.protocol.epoch(MacAccessProtocol.request({ ...requestFields, hostDeviceId: response.hostDeviceId }));
    try {
      this.pending.saveOutgoing({
        direction: 'outgoing',
        deviceId: response.hostDeviceId,
        requesterDeviceId: localDeviceId,
        hostDeviceId: response.hostDeviceId,
        displayName: this.cleanName(displayName ?? 'Sulla Desktop'),
        publicKey: response.hostPublicKey,
        hostPublicKey: response.hostPublicKey,
        keyFingerprint: response.hostFingerprint,
        sourceAddress: '',
        targetAddress: target.origin,
        firstSeen: this.now(),
        expiresAt: this.now() + PendingPeerRequests.PENDING_TTL_MS,
        hostNonce,
        requesterNonce,
        epoch,
        state: 'pending',
        grants: { useThisMac: false, thisMacCanUse: false },
      });
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : 'Could not save the pending device access request.' };
    }
    this.emit({ type: 'access-status', deviceId: response.hostDeviceId, state: 'pending' });
    this.schedulePoll(response.hostDeviceId);
    return { ok: true, deviceId: response.hostDeviceId, fingerprint: response.hostFingerprint };
  }

  private schedulePoll(deviceId: string): void {
    if (this.pollTimers.has(deviceId)) return;
    const timer = setTimeout(() => {
      this.pollTimers.delete(deviceId);
      void this.pollOutgoing(deviceId);
    }, STATUS_POLL_INTERVAL_MS);
    timer.unref?.();
    this.pollTimers.set(deviceId, timer);
  }

  private async pollOutgoing(deviceId: string): Promise<void> {
    const pending = this.pending.outgoing().find(request => request.deviceId === deviceId);
    if (!pending) return;
    if (pending.expiresAt <= this.now()) {
      this.pending.dropOutgoing(deviceId);
      this.emit({ type: 'access-status', deviceId, state: 'expired' });
      return;
    }
    const lastPoll = this.lastPollAt.get(deviceId) ?? 0;
    if (this.now() - lastPoll < STATUS_POLL_INTERVAL_MS) {
      this.schedulePoll(deviceId);
      return;
    }
    this.lastPollAt.set(deviceId, this.now());
    try {
      const localDeviceId = await this.identity.deviceId();
      const nonce = crypto.randomBytes(32).toString('base64url');
      const sig = await this.protocol.sign(MacAccessProtocol.statusRequest(localDeviceId, nonce, pending.hostDeviceId));
      const result = await this.http.request(new URL('/api/remote/v1/mac-access/status', pending.targetAddress!).toString(), 'POST', { deviceId: localDeviceId, nonce, sig }, undefined, 8_000);
      const row = result.body && typeof result.body === 'object' ? result.body as Record<string, unknown> : {};
      if (result.status < 200 || result.status >= 300 || row.ok !== true || row.deviceId !== localDeviceId || row.hostDeviceId !== pending.hostDeviceId ||
          row.nonce !== nonce || (row.state !== 'pending' && row.state !== 'accepted' && row.state !== 'rejected') ||
          typeof row.epoch !== 'string' || !row.epoch || typeof row.sig !== 'string' ||
          !this.protocol.verify(pending.hostPublicKey, MacAccessProtocol.statusResponse(localDeviceId, nonce, row.state, pending.hostDeviceId, row.epoch), row.sig)) {
        this.schedulePoll(deviceId);
        return;
      }
      const state = row.state as MacAccessState;
      this.emit({ type: 'access-status', deviceId, state });
      if (state === 'pending') {
        this.schedulePoll(deviceId);
        return;
      }
      if (state === 'accepted') await this.pinAcceptedHost(pending, row.epoch);
      this.pending.dropOutgoing(deviceId);
    } catch (error) {
      this.emit({ type: 'access-status', deviceId, state: 'error', message: error instanceof Error ? error.message : 'Could not check the device access request.' });
      this.schedulePoll(deviceId);
    }
  }

  private async pinAcceptedHost(request: PendingPeerRequest, hostEpoch: string): Promise<void> {
    const priorPeer = this.directory.get(request.hostDeviceId);
    if (priorPeer && priorPeer.publicKey !== request.hostPublicKey) {
      this.emit({ type: 'key-mismatch', deviceId: request.hostDeviceId, displayName: request.displayName,
        sourceAddress: request.targetAddress ?? '', expectedFingerprint: this.protocol.fingerprint(priorPeer.publicKey), presentedFingerprint: request.keyFingerprint });
      return;
    }
    const sameAccount = await this.isApprovedSameAccount(request.hostDeviceId, request.hostPublicKey);
    const existing = this.directory.get(request.hostDeviceId);
    if (existing && existing.publicKey !== request.hostPublicKey) {
      this.emit({ type: 'key-mismatch', deviceId: request.hostDeviceId, displayName: request.displayName,
        sourceAddress: request.targetAddress ?? '', expectedFingerprint: this.protocol.fingerprint(existing.publicKey), presentedFingerprint: request.keyFingerprint });
      return;
    }
    const target = this.parseTarget(request.targetAddress ?? '');
    if (!target) return;
    const activeExisting = existing && !existing.revokedAt ? existing : undefined;
    const grantSources = {
      useThisMac: [...new Set([...(activeExisting?.grantSources.useThisMac ?? []), ...(sameAccount ? ['sulla-account' as const] : [])])],
      thisMacCanUse: [...new Set([...(activeExisting?.grantSources.thisMacCanUse ?? []), 'lan-accepted' as const, ...(sameAccount ? ['sulla-account' as const] : [])])],
    };
    const record: PairedPeerRecord = {
      deviceId: request.hostDeviceId,
      name: request.displayName,
      platform: this.currentPlatform(),
      publicKey: request.hostPublicKey,
      keyFingerprint: request.keyFingerprint,
      tailnetLogin: null,
      pairingRoute: 'lan',
      dnsName: target.hostname.toLowerCase(),
      httpsPort: Number(target.port || this.linkPort()),
      addresses: [target.origin],
      pairedAt: this.now(),
      // The host signs its current epoch; adopting it keeps both sides on one epoch even if a stale active record survived.
      epoch: hostEpoch,
      trustSource: sameAccount ? 'sulla-account' : 'lan-accepted',
      trustSources: [...new Set([...(activeExisting?.trustSources ?? []), 'lan-accepted' as const, ...(sameAccount ? ['sulla-account' as const] : [])])],
      grants: { useThisMac: grantSources.useThisMac.length > 0, thisMacCanUse: grantSources.thisMacCanUse.length > 0 },
      grantSources,
      isOtherAccount: !sameAccount,
    };
    try {
      if (existing && !existing.revokedAt) await this.directory.update(request.hostDeviceId, {
        epoch: hostEpoch, trustSources: record.trustSources, grants: record.grants, grantSources: record.grantSources,
      });
      else await this.directory.add(record);
    } catch (error) {
      this.emit({ type: 'access-status', deviceId: request.hostDeviceId, state: 'error', message: error instanceof Error ? error.message : 'Could not pin the accepted device.' });
    }
  }

  private async syncAccountApprovals(revokeMissing: boolean): Promise<void> {
    let approved: Awaited<ReturnType<IAccountDeviceApprovals['approvedPeers']>>;
    try { approved = await this.approvals.approvedPeers() } catch { return }
    const approvedIds = new Set<string>();
    const localDeviceId = await this.identity.deviceId();
    const localKey = await this.protocol.publicKey();
    for (const item of approved) {
      if (!item || typeof item.deviceId !== 'string' || !item.deviceId || item.deviceId === localDeviceId ||
          typeof item.deviceName !== 'string' || typeof item.devicePublicKey !== 'string') continue;
      let keyFingerprint: string;
      try { keyFingerprint = this.protocol.fingerprint(item.devicePublicKey) } catch { continue }
      const existing = this.directory.get(item.deviceId);
      if (existing && existing.publicKey !== item.devicePublicKey) {
        this.emit({ type: 'key-mismatch', deviceId: item.deviceId, displayName: item.deviceName, sourceAddress: '',
          expectedFingerprint: this.protocol.fingerprint(existing.publicKey), presentedFingerprint: keyFingerprint });
        continue;
      }
      approvedIds.add(item.deviceId);
      if (existing && !existing.revokedAt) {
        const trustSources = [...new Set([...existing.trustSources, 'sulla-account' as const])];
        const grantSources = {
          useThisMac: [...new Set([...existing.grantSources.useThisMac, 'sulla-account' as const])],
          thisMacCanUse: [...new Set([...existing.grantSources.thisMacCanUse, 'sulla-account' as const])],
        };
        await this.directory.update(item.deviceId, { name: this.cleanName(item.deviceName), trustSource: 'sulla-account',
          trustSources, grantSources, grants: { useThisMac: true, thisMacCanUse: true }, isOtherAccount: false });
        continue;
      }
      const address = this.accountAddress(item.nodeIp4);
      const peer: PairedPeerRecord = {
        deviceId: item.deviceId,
        name: this.cleanName(item.deviceName),
        platform: this.currentPlatform(),
        publicKey: item.devicePublicKey,
        keyFingerprint,
        tailnetLogin: null,
        pairingRoute: 'tailnet',
        dnsName: item.nodeIp4?.trim().toLowerCase() || item.deviceId,
        httpsPort: this.linkPort(),
        addresses: address ? [address] : [],
        pairedAt: this.now(),
        epoch: this.sharedAccountEpoch(localDeviceId, localKey, item.deviceId, item.devicePublicKey),
        trustSource: 'sulla-account',
        trustSources: ['sulla-account'],
        grants: { useThisMac: true, thisMacCanUse: true },
        grantSources: { useThisMac: ['sulla-account'], thisMacCanUse: ['sulla-account'] },
        isOtherAccount: false,
      };
      try { await this.directory.add(peer) } catch { /* an existing active record wins */ }
    }
    if (!revokeMissing) return;
    for (const peer of this.directory.list()) {
      if (!peer.trustSources.includes('sulla-account') || approvedIds.has(peer.deviceId)) continue;
      const remaining = peer.trustSources.filter(source => source !== 'sulla-account');
      if (!remaining.length) {
        await this.directory.revoke(peer.deviceId);
        continue;
      }
      const trustSource = remaining.includes('code') ? 'code' : 'lan-accepted';
      const grantSources = {
        useThisMac: peer.grantSources.useThisMac.filter(source => source !== 'sulla-account'),
        thisMacCanUse: peer.grantSources.thisMacCanUse.filter(source => source !== 'sulla-account'),
      };
      await this.directory.update(peer.deviceId, {
        trustSources: remaining,
        trustSource,
        grantSources,
        grants: { useThisMac: grantSources.useThisMac.length > 0, thisMacCanUse: grantSources.thisMacCanUse.length > 0 },
        isOtherAccount: remaining.includes('lan-accepted'),
      });
    }
  }

  private async isApprovedSameAccount(deviceId: string, publicKey: string): Promise<boolean> {
    try { return (await this.approvals.approvedPeers()).some(peer => peer.deviceId === deviceId && peer.devicePublicKey === publicKey) }
    catch { return false }
  }

  private sharedAccountEpoch(localId: string, localKey: string, peerId: string, peerKey: string): string {
    const devices = [{ id: localId, key: localKey }, { id: peerId, key: peerKey }].sort((a, b) => a.id.localeCompare(b.id));
    return this.protocol.epoch(['mac-account-peer-epoch-v1', devices[0].id, devices[0].key, devices[1].id, devices[1].key]);
  }

  /** The dedicated Mac-link listener port (never the phone PWA's localPort). */
  private linkPort(): number {
    return this.auth.getConfig().macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT;
  }

  private accountAddress(value?: string): string | null {
    if (!value || net.isIP(value.trim()) === 0) return null;
    const host = value.trim().replace(/^\[|\]$/g, '');
    const urlHost = net.isIP(host) === 6 ? `[${host}]` : host;
    return `http://${urlHost}:${this.linkPort()}`;
  }

  private readRequest(input: unknown): ParsedAccessRequest | null {
    if (!input || typeof input !== 'object') return null;
    const row = input as Record<string, unknown>;
    const publicKey = typeof row.publicKey === 'string' ? row.publicKey : '';
    const key = Buffer.from(publicKey, 'base64');
    if (typeof row.deviceId !== 'string' || !row.deviceId.trim() || row.deviceId.length > 200 ||
        typeof row.displayName !== 'string' || !row.displayName.trim() || row.displayName.length > 120 ||
        key.length !== 32 || key.toString('base64') !== publicKey ||
        typeof row.requesterNonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.requesterNonce) ||
        typeof row.hostNonce !== 'string' || !/^[A-Za-z0-9_-]{32,64}$/.test(row.hostNonce) ||
        typeof row.sig !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(row.sig)) return null;
    return { deviceId: row.deviceId, displayName: this.cleanName(row.displayName), publicKey, requesterNonce: row.requesterNonce, hostNonce: row.hostNonce, sig: row.sig };
  }

  private parseTarget(value: string): URL | null {
    if (typeof value !== 'string' || !value.trim() || value.length > 255) return null;
    let target: URL;
    try {
      target = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? new URL(value) : new URL(`http://${value.trim()}`);
    } catch { return null }
    if (target.protocol !== 'http:' || !target.hostname || target.username || target.password ||
        (target.pathname !== '' && target.pathname !== '/') || target.search || target.hash) return null;
    const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase();
    if (!this.isLanAddress(host)) return null;
    if (!target.port) target.port = String(this.linkPort());
    return target;
  }

  private sourceEndpoint(value: string): string | null {
    const host = this.normalizeSource(value);
    if (!host || !this.isLanAddress(host)) return null;
    const urlHost = net.isIP(host) === 6 ? `[${host}]` : host;
    return `http://${urlHost}:${this.linkPort()}`;
  }

  private normalizeSource(value: string): string | null {
    const normalized = value.trim().toLowerCase().replace(/^::ffff:/, '').replace(/^\[|\]$/g, '');
    return net.isIP(normalized) ? normalized : null;
  }

  private isLanAddress(host: string): boolean {
    const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
    if (net.isIP(normalized) === 4) {
      const octets = normalized.split('.').map(Number);
      return octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168) || (octets[0] === 169 && octets[1] === 254);
    }
    if (net.isIP(normalized) === 6) {
      const tailnetAddress = normalized.startsWith('fd7a:115c:a1e0:');
      return !tailnetAddress && /^(?:fc|fd|fe8|fe9|fea|feb)/.test(normalized);
    }
    return false;
  }

  private allowRate(map: Map<string, { startedAt: number; count: number }>, key: string, limit: number, windowMs: number): boolean {
    const now = this.now();
    const existing = map.get(key);
    if (existing && now - existing.startedAt < windowMs) {
      if (existing.count >= limit) return false;
      existing.count++;
      return true;
    }
    map.delete(key);
    if (map.size >= 2048) for (const [storedKey, entry] of map) if (now - entry.startedAt >= windowMs) map.delete(storedKey);
    if (map.size >= 2048) return false;
    map.set(key, { startedAt: now, count: 1 });
    return true;
  }

  private pruneChallenges(): void {
    for (const [nonce, entry] of this.challenges) if (entry.expiresAt <= this.now()) this.challenges.delete(nonce);
  }

  private sameName(left: string, right: string): boolean { return left.trim().replace(/\s+/g, ' ').toLowerCase() === right.trim().replace(/\s+/g, ' ').toLowerCase() }
  private cleanName(value: string): string { return value.replace(/\s+/g, ' ').trim().slice(0, 60) || 'Sulla Desktop' }
  private currentPlatform(): 'darwin' | 'win32' | 'linux' { return this.platform === 'win32' || this.platform === 'linux' ? this.platform : 'darwin' }
  private toPendingView(request: PendingPeerRequest): PendingPeerView {
    return { deviceId: request.deviceId, displayName: request.displayName, keyFingerprint: request.keyFingerprint,
      sourceAddress: request.sourceAddress, firstSeen: request.firstSeen,
      grants: { useThisMac: false, thisMacCanUse: false } };
  }
  private emit(event: MacAccessEvent): void { for (const listener of this.listeners) { try { listener(event) } catch { /* observers cannot interrupt key acceptance */ } } }
}
