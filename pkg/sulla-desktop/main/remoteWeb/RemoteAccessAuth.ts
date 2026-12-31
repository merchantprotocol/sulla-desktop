// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { PairedDeviceSummary, RemoteAccessConfig } from '@pkg/shared/remoteAccess';

export const REMOTE_SESSION_COOKIE = 'sulla_remote_session';
export const DEFAULT_REMOTE_LOCAL_PORT = 6125;
export const DEFAULT_MAC_LINK_LOCAL_PORT = DEFAULT_REMOTE_LOCAL_PORT + 1;
export const DEFAULT_REMOTE_HTTPS_PORT = 8443;
/** A pairing code is single-use and only valid for this long after it was minted. */
export const PAIRING_TOKEN_TTL_MS = 10 * 60 * 1000;
export const MAC_PAIRING_LOCKOUT_MS = 15 * 60 * 1000;
const MAC_PAIRING_CHALLENGE_TTL_MS = 60_000;

export interface RemoteSessionRecord {
  sessionId:      string;
  secretHash:     string;
  deviceName:     string;
  tailscaleLogin: string | null;
  createdAt:      string;
  lastSeenAt:     string;
}

export interface RemoteAuthState {
  config:           RemoteAccessConfig;
  pairingToken:     string;
  /** ISO time the current pairing token was minted; tokens expire PAIRING_TOKEN_TTL_MS later. */
  pairingIssuedAt?: string | null;
  pairingKind?: 'remote' | 'mac-link';
  pairingAttempts?: number;
  sessions:         RemoteSessionRecord[];
}

export interface ActivePairing {
  token:     string;
  issuedAt:  string;
  expiresAt: string;
}

export interface HostOriginOptions {
  /** Reject the request when no Origin header is present (WS upgrades and state-changing API calls). */
  requireOrigin?: boolean;
}

export interface RemoteAuthStorage {
  load(): Promise<Partial<RemoteAuthState> | null>;
  save(state: RemoteAuthState): Promise<void>;
}

export interface AuthVerificationResult {
  ok:             boolean;
  session?:       PairedDeviceSummary;
  tailscaleLogin: string | null;
  reason?:        string;
}

const DEFAULT_CONFIG: RemoteAccessConfig = {
  enabled:               false,
  httpsPort:             DEFAULT_REMOTE_HTTPS_PORT,
  localPort:             DEFAULT_REMOTE_LOCAL_PORT,
  macLinkPort:           DEFAULT_MAC_LINK_LOCAL_PORT,
  requireTailscaleLogin: true,
  allowedLogins:         [],
  defaultAgentId:        'sulla-desktop',
};

const DEFAULT_SULLA_NETWORK_DNS_DOMAIN = 'n.sulladesktop.com';

/**
 * Owns pairing tokens, HttpOnly device sessions, Tailscale-User-Login locking,
 * and Host/Origin checks against DNS rebinding and cross-site WebSocket hijacking.
 *
 * Pairing codes are one-time and short-lived: each successful pair rotates the
 * code, and a code older than PAIRING_TOKEN_TTL_MS is rejected.
 */
export class RemoteAccessAuth {
  private state: RemoteAuthState = {
    config:          { ...DEFAULT_CONFIG },
    pairingToken:    '',
    pairingIssuedAt: null,
    pairingKind:     'remote',
    pairingAttempts: 0,
    sessions:        [],
  };
  private initialized = false;
  private readonly pairedListeners = new Set<(session: PairedDeviceSummary) => void>();
  private readonly macPairingFailures = new Map<string, { count: number; lockedUntil: number; updatedAt: number }>();
  private readonly macPairingChallenges = new Map<string, number>();
  private ownerTailscaleLogin: string | null = null;
  private allowedDnsName: string | null = null;
  private readonly networkDnsDomain: string;

  constructor(
    private readonly storage: RemoteAuthStorage,
    private readonly now: () => Date = () => new Date(),
    networkDnsDomain: string = process.env.SULLA_NET_DNS_DOMAIN || DEFAULT_SULLA_NETWORK_DNS_DOMAIN,
  ) {
    this.networkDnsDomain = this.normalizeNetworkDnsDomain(networkDnsDomain);
  }

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const loaded = await this.storage.load();
    const localPort = this.sanitizePort(loaded?.config?.localPort, DEFAULT_REMOTE_LOCAL_PORT);
    const config: RemoteAccessConfig = {
      ...DEFAULT_CONFIG,
      ...(loaded?.config ?? {}),
      httpsPort:     this.sanitizePort(loaded?.config?.httpsPort, DEFAULT_REMOTE_HTTPS_PORT),
      localPort,
      macLinkPort:   this.distinctMacLinkPort(this.sanitizePort(loaded?.config?.macLinkPort, DEFAULT_MAC_LINK_LOCAL_PORT), localPort),
      allowedLogins: Array.isArray(loaded?.config?.allowedLogins)
        ? loaded!.config!.allowedLogins.map(v => String(v).trim().toLowerCase()).filter(Boolean)
        : [],
    };
    const sessions = Array.isArray(loaded?.sessions) ? loaded!.sessions : [];

    // Never carry a pairing code across restarts: older builds stored a permanent,
    // reusable code. Mint a fresh, never-displayed one; it expires on its own.
    this.state = {
      config,
      pairingToken:    this.generateToken(24),
      pairingIssuedAt: this.now().toISOString(),
      pairingKind:     'remote',
      pairingAttempts: 0,
      sessions,
    };
    this.initialized = true;
    await this.persist();
  }

  setTailscaleContext(dnsName: string | null, ownerLogin: string | null): void {
    const normalizedDnsName = dnsName ? dnsName.trim().toLowerCase().replace(/\.$/, '') : '';
    this.allowedDnsName = this.isSullaNetworkDnsName(normalizedDnsName) ? normalizedDnsName : null;
    this.ownerTailscaleLogin = ownerLogin ? ownerLogin.trim().toLowerCase() : null;
  }

  getConfig(): RemoteAccessConfig {
    return { ...this.state.config, allowedLogins: [...this.state.config.allowedLogins] };
  }

  getPairingToken(): string {
    return this.state.pairingToken;
  }

  /** The current pairing code and its expiry, or null when it has expired. */
  getActivePairing(): ActivePairing | null {
    const issuedAt = this.state.pairingIssuedAt;
    if (!this.state.pairingToken || !issuedAt) return null;
    const issuedMs = Date.parse(issuedAt);
    if (!Number.isFinite(issuedMs)) return null;
    const expiresMs = issuedMs + PAIRING_TOKEN_TTL_MS;
    if (this.now().getTime() >= expiresMs) return null;
    return { token: this.state.pairingToken, issuedAt, expiresAt: new Date(expiresMs).toISOString() };
  }

  hasActiveMacPairing(): boolean {
    return this.state.pairingKind === 'mac-link' && this.getActivePairing() !== null;
  }

  /** Subscribe to successful pairings (used to surface a desktop notification). */
  onDevicePaired(listener: (session: PairedDeviceSummary) => void): () => void {
    this.pairedListeners.add(listener);
    return () => { this.pairedListeners.delete(listener); };
  }

  listSessions(): PairedDeviceSummary[] {
    return this.state.sessions.map(({ sessionId, deviceName, tailscaleLogin, createdAt, lastSeenAt }) => ({
      sessionId,
      deviceName,
      tailscaleLogin,
      createdAt,
      lastSeenAt,
    }));
  }

  async updateConfig(patch: Partial<RemoteAccessConfig>): Promise<RemoteAccessConfig> {
    const localPort = patch.localPort !== undefined ? this.sanitizePort(patch.localPort, this.state.config.localPort) : this.state.config.localPort;
    const macLinkPort = patch.macLinkPort !== undefined
      ? this.sanitizePort(patch.macLinkPort, this.state.config.macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT)
      : this.state.config.macLinkPort ?? DEFAULT_MAC_LINK_LOCAL_PORT;
    const next: RemoteAccessConfig = {
      ...this.state.config,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.httpsPort !== undefined ? { httpsPort: this.sanitizePort(patch.httpsPort, this.state.config.httpsPort) } : {}),
      localPort,
      macLinkPort: this.distinctMacLinkPort(macLinkPort, localPort),
      ...(typeof patch.requireTailscaleLogin === 'boolean' ? { requireTailscaleLogin: patch.requireTailscaleLogin } : {}),
      ...(Array.isArray(patch.allowedLogins)
        ? { allowedLogins: [...new Set(patch.allowedLogins.map(v => String(v).trim().toLowerCase()).filter(Boolean))] }
        : {}),
      ...(typeof patch.defaultAgentId === 'string' && patch.defaultAgentId.trim()
        ? { defaultAgentId: patch.defaultAgentId.trim().slice(0, 100) }
        : {}),
    };
    this.state.config = next;
    await this.persist();
    return this.getConfig();
  }

  async rotatePairingToken(): Promise<string> {
    this.mintPairingToken();
    await this.persist();
    return this.state.pairingToken;
  }

  /** Mint a fresh pairing code for an explicit 'Pair a device' action. */
  async startPairing(): Promise<ActivePairing> {
    await this.rotatePairingToken();
    return this.getActivePairing()!;
  }

  /** Mint an eight-character Crockford base32 Mac-to-Mac code using this one-time pairing state. */
  async startMacPairing(): Promise<ActivePairing> {
    this.macPairingChallenges.clear();
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    this.state.pairingToken = Array.from({ length: 8 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
    this.state.pairingIssuedAt = this.now().toISOString();
    this.state.pairingKind = 'mac-link';
    this.state.pairingAttempts = 0;
    await this.persist();
    return this.getActivePairing()!;
  }

  /** Cancels the currently displayed Mac code without retaining a usable token. */
  async cancelMacPairing(): Promise<void> {
    this.macPairingChallenges.clear();
    if (this.state.pairingKind !== 'mac-link') return;
    this.clearPairingToken();
    await this.persist();
  }

  /** Normalize the displayed Crockford code, accepting its common ambiguous glyphs. */
  normalizeMacPairingCode(value: string): string | null {
    const input = value.trim().toUpperCase();
    if (!/^(?:[0-9A-Z]{8}|[0-9A-Z]{4}-[0-9A-Z]{4})$/.test(input)) return null;
    const code = input.replace('-', '').replace(/O/g, '0').replace(/[IL]/g, '1');
    return /^[0-9A-HJKMNP-TV-Z]{8}$/.test(code) ? code : null;
  }

  /** Issue a one-use host challenge so request proofs cannot be replayed on the LAN. */
  issueMacPairingChallenge(): string | null {
    if (this.state.pairingKind !== 'mac-link' || !this.getActivePairing()) return null;
    const now = this.now().getTime();
    for (const [nonce, expiresAt] of this.macPairingChallenges) {
      if (expiresAt <= now) this.macPairingChallenges.delete(nonce);
    }
    while (this.macPairingChallenges.size >= 512) {
      const oldest = this.macPairingChallenges.keys().next().value;
      if (oldest === undefined) break;
      this.macPairingChallenges.delete(oldest);
    }
    const nonce = crypto.randomBytes(32).toString('base64url');
    this.macPairingChallenges.set(nonce, now + MAC_PAIRING_CHALLENGE_TTL_MS);
    return nonce;
  }

  /** Create a request proof; the normalized short code is never sent over the network. */
  createMacPairingCodeProof(code: string, deviceId: string, publicKey: string, initiatorNonce: string, hostNonce: string): string | null {
    const normalized = this.normalizeMacPairingCode(code);
    if (!normalized || !deviceId || !publicKey || !initiatorNonce || !hostNonce) return null;
    return this.macPairingRequestProof(normalized, deviceId, publicKey, initiatorNonce, hostNonce);
  }

  /** B's code-keyed HMAC is checked by A before A pins B's device key. */
  createMacPairingResponseProof(code: string, input: {
    joinerDeviceId: string;
    hostDeviceId: string;
    joinerPublicKey: string;
    hostPublicKey: string;
    initiatorNonce: string;
    hostNonce: string;
    epoch: string;
  }): string | null {
    const normalized = this.normalizeMacPairingCode(code);
    if (!normalized) return null;
    return this.macPairingResponseProof(normalized, input);
  }

  verifyMacPairingResponseProof(code: string, proof: string, input: {
    joinerDeviceId: string;
    hostDeviceId: string;
    joinerPublicKey: string;
    hostPublicKey: string;
    initiatorNonce: string;
    hostNonce: string;
    epoch: string;
  }): boolean {
    const expected = this.createMacPairingResponseProof(code, input);
    const candidate = /^[A-Za-z0-9_-]{43}$/.test(proof) ? proof : '0'.repeat(43);
    return !!expected && this.timingSafeEquals(candidate, expected) && /^[A-Za-z0-9_-]{43}$/.test(proof);
  }

  /** Verify and consume the one-use host nonce plus HMAC proof received over a pairing route. */
  async consumeMacPairingCodeProof(proof: string, initiatorNonce: string, hostNonce: string, deviceId: string, publicKey: string, sourceKey = 'unknown'): Promise<'accepted' | 'bad-code' | 'expired' | 'locked'> {
    const challengeExpiresAt = this.macPairingChallenges.get(hostNonce);
    this.macPairingChallenges.delete(hostNonce);
    if (typeof challengeExpiresAt !== 'number' || challengeExpiresAt <= this.now().getTime()) return 'expired';
    const active = this.getActivePairing();
    if (this.state.pairingKind !== 'mac-link' || !active) return 'expired';
    const validFormat = /^[A-Za-z0-9_-]{43}$/.test(proof);
    const candidate = validFormat ? proof : '0'.repeat(43);
    const expected = this.macPairingRequestProof(active.token, deviceId, publicKey, initiatorNonce, hostNonce);
    const matches = this.timingSafeEquals(candidate, expected);
    return this.consumeMacPairingAttempt(sourceKey, validFormat && matches);
  }

  getTailscaleLoginHeader(headers: Record<string, string | string[] | undefined>): string | null {
    const raw = this.headerValue(headers, 'tailscale-user-login');
    const login = raw?.trim().toLowerCase();
    return login || null;
  }

  getOwnerTailscaleLogin(): string | null {
    return this.ownerTailscaleLogin;
  }

  async pairDevice(
    token: string,
    deviceName: string,
    headers: Record<string, string | string[] | undefined>,
  ): Promise<{ ok: true; cookieValue: string; session: PairedDeviceSummary } | { ok: false; reason: string; status: number }> {
    const loginCheck = this.verifyTailscaleLoginHeader(headers);
    if (!loginCheck.ok) {
      return { ok: false, reason: loginCheck.reason ?? 'Tailscale user not permitted', status: 403 };
    }
    const active = this.getActivePairing();
    if (this.state.pairingKind === 'mac-link' || !active || !this.timingSafeEquals(token.trim(), active.token)) {
      return { ok: false, reason: active ? 'Invalid pairing code' : 'Pairing code expired', status: 401 };
    }
    // Single use: rotate synchronously, before any await, so a concurrent request
    // presenting the same code is rejected.
    this.mintPairingToken();

    const sessionId = `rs_${ this.generateToken(12) }`;
    const secret = this.generateToken(24);
    const nowIso = this.now().toISOString();
    const cleanName = (deviceName || 'Mobile Device').replace(/\s+/g, ' ').trim().slice(0, 60) || 'Mobile Device';
    const record: RemoteSessionRecord = {
      sessionId,
      secretHash:     this.hashSecret(secret),
      deviceName:     cleanName,
      tailscaleLogin: loginCheck.tailscaleLogin,
      createdAt:      nowIso,
      lastSeenAt:     nowIso,
    };

    // Cap stored sessions to prevent unbounded growth.
    this.state.sessions = [record, ...this.state.sessions].slice(0, 25);
    await this.persist();

    const session: PairedDeviceSummary = {
      sessionId:      record.sessionId,
      deviceName:     record.deviceName,
      tailscaleLogin: record.tailscaleLogin,
      createdAt:      record.createdAt,
      lastSeenAt:     record.lastSeenAt,
    };
    for (const listener of [...this.pairedListeners]) {
      try { listener(session); } catch { /* listeners must not break pairing */ }
    }
    return { ok: true, cookieValue: `${ sessionId }.${ secret }`, session };
  }

  async renameSession(sessionId: string, deviceName: string): Promise<PairedDeviceSummary | null> {
    const record = this.state.sessions.find(s => s.sessionId === sessionId);
    if (!record) return null;
    record.deviceName = deviceName.replace(/\s+/g, ' ').trim().slice(0, 60) || record.deviceName;
    record.lastSeenAt = this.now().toISOString();
    await this.persist();
    return {
      sessionId:      record.sessionId,
      deviceName:     record.deviceName,
      tailscaleLogin: record.tailscaleLogin,
      createdAt:      record.createdAt,
      lastSeenAt:     record.lastSeenAt,
    };
  }

  async revokeSession(sessionId: string): Promise<boolean> {
    const before = this.state.sessions.length;
    this.state.sessions = this.state.sessions.filter(s => s.sessionId !== sessionId);
    if (this.state.sessions.length === before) return false;
    await this.persist();
    return true;
  }

  async revokeAllSessions(): Promise<void> {
    this.state.sessions = [];
    await this.persist();
  }

  /**
   * Exact-match Host/Origin allowlist. Host may be this node's Tailscale DNS name
   * (optionally with the configured HTTPS port) or loopback. Origin must equal the
   * full serve origin (https + DNS name + port); loopback origins are never trusted.
   * Fails closed while the DNS name is unknown.
   */
  verifyHostAndOrigin(
    headers: Record<string, string | string[] | undefined>,
    options: HostOriginOptions = {},
  ): { ok: boolean; reason?: string } {
    const host = this.headerValue(headers, 'host');
    if (!host) return { ok: false, reason: 'Missing Host header' };
    if (!this.isAllowedHost(host.trim().toLowerCase())) {
      return { ok: false, reason: `Disallowed Host header: ${ this.stripPort(host).toLowerCase() }` };
    }

    const origin = this.headerValue(headers, 'origin');
    if (!origin) {
      return options.requireOrigin ? { ok: false, reason: 'Missing Origin header' } : { ok: true };
    }
    let parsedOrigin: string;
    try {
      parsedOrigin = new URL(origin).origin.toLowerCase();
    } catch {
      return { ok: false, reason: 'Malformed Origin header' };
    }
    const expected = this.expectedOrigin();
    if (!expected || parsedOrigin !== expected) {
      return { ok: false, reason: `Disallowed Origin: ${ parsedOrigin }` };
    }
    return { ok: true };
  }

  verifyTailscaleLoginHeader(headers: Record<string, string | string[] | undefined>): { ok: boolean; tailscaleLogin: string | null; reason?: string } {
    const rawLogin = this.headerValue(headers, 'tailscale-user-login');
    const login = rawLogin ? rawLogin.trim().toLowerCase() : null;
    if (!this.state.config.requireTailscaleLogin) {
      return { ok: true, tailscaleLogin: login };
    }

    // No Host-based exemption: Host is client-controlled and never decides trust.
    // The desktop's own reachability probe uses the unauthenticated health route.

    if (!login) {
      return { ok: false, tailscaleLogin: null, reason: 'Missing Tailscale-User-Login header' };
    }

    const permitted = new Set<string>(this.state.config.allowedLogins);
    if (this.ownerTailscaleLogin) permitted.add(this.ownerTailscaleLogin);
    if (permitted.size > 0 && !permitted.has(login)) {
      return { ok: false, tailscaleLogin: login, reason: `Tailscale user "${ login }" is not in the allowed list` };
    }

    return { ok: true, tailscaleLogin: login };
  }

  verifyRequest(
    headers: Record<string, string | string[] | undefined>,
    options: HostOriginOptions = {},
  ): AuthVerificationResult {
    const hostCheck = this.verifyHostAndOrigin(headers, options);
    if (!hostCheck.ok) {
      return { ok: false, tailscaleLogin: null, reason: hostCheck.reason };
    }
    const loginCheck = this.verifyTailscaleLoginHeader(headers);
    if (!loginCheck.ok) {
      return { ok: false, tailscaleLogin: loginCheck.tailscaleLogin, reason: loginCheck.reason };
    }

    const cookieVal = this.readSessionCookie(headers);
    if (!cookieVal) {
      return { ok: false, tailscaleLogin: loginCheck.tailscaleLogin, reason: 'Not paired' };
    }
    const dot = cookieVal.indexOf('.');
    if (dot <= 0) {
      return { ok: false, tailscaleLogin: loginCheck.tailscaleLogin, reason: 'Malformed session cookie' };
    }
    const sessionId = cookieVal.slice(0, dot);
    const secret = cookieVal.slice(dot + 1);
    const record = this.state.sessions.find(s => s.sessionId === sessionId);
    if (!record || !this.timingSafeEquals(this.hashSecret(secret), record.secretHash)) {
      return { ok: false, tailscaleLogin: loginCheck.tailscaleLogin, reason: 'Invalid or revoked session' };
    }

    record.lastSeenAt = this.now().toISOString();
    if (loginCheck.tailscaleLogin) record.tailscaleLogin = loginCheck.tailscaleLogin;
    return {
      ok:             true,
      tailscaleLogin: loginCheck.tailscaleLogin,
      session:        {
        sessionId:      record.sessionId,
        deviceName:     record.deviceName,
        tailscaleLogin: record.tailscaleLogin,
        createdAt:      record.createdAt,
        lastSeenAt:     record.lastSeenAt,
      },
    };
  }

  buildSetCookieHeader(cookieValue: string, secure: boolean): string {
    const parts = [
      `${ REMOTE_SESSION_COOKIE }=${ encodeURIComponent(cookieValue) }`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      `Max-Age=${ 60 * 60 * 24 * 90 }`,
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  buildClearCookieHeader(secure: boolean): string {
    const parts = [
      `${ REMOTE_SESSION_COOKIE }=`,
      'Path=/',
      'HttpOnly',
      'SameSite=Strict',
      'Max-Age=0',
    ];
    if (secure) parts.push('Secure');
    return parts.join('; ');
  }

  private readSessionCookie(headers: Record<string, string | string[] | undefined>): string | null {
    const cookieHeader = this.headerValue(headers, 'cookie');
    if (!cookieHeader) return null;
    for (const part of cookieHeader.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) continue;
      const key = part.slice(0, eq).trim();
      if (key === REMOTE_SESSION_COOKIE) {
        try { return decodeURIComponent(part.slice(eq + 1).trim()); } catch { return null; }
      }
    }
    return null;
  }

  private isAllowedHost(host: string): boolean {
    const hostname = this.stripPort(host);
    if (hostname === '127.0.0.1' || hostname === 'localhost') return true;
    if (!this.allowedDnsName || hostname !== this.allowedDnsName) return false;
    const port = this.portOf(host);
    return port === null || port === this.state.config.httpsPort;
  }

  private normalizeNetworkDnsDomain(domain: string): string {
    return domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '') || DEFAULT_SULLA_NETWORK_DNS_DOMAIN;
  }

  private isSullaNetworkDnsName(hostname: string): boolean {
    const suffix = `.${ this.networkDnsDomain }`;
    if (!hostname.endsWith(suffix)) return false;
    const labels = hostname.slice(0, -suffix.length).split('.');
    return labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  }

  private expectedOrigin(): string | null {
    if (!this.allowedDnsName) return null;
    const port = this.state.config.httpsPort;
    return port === 443 ? `https://${ this.allowedDnsName }` : `https://${ this.allowedDnsName }:${ port }`;
  }

  private portOf(host: string): number | null {
    const rest = host.startsWith('[') ? host.slice(host.indexOf(']') + 1) : host;
    const colon = rest.lastIndexOf(':');
    if (colon < 0) return null;
    const n = Number(rest.slice(colon + 1));
    return Number.isInteger(n) ? n : -1;
  }

  private mintPairingToken(): void {
    this.state.pairingToken = this.generateToken(24);
    this.state.pairingIssuedAt = this.now().toISOString();
    this.state.pairingKind = 'remote';
    this.state.pairingAttempts = 0;
  }

  private clearPairingToken(): void {
    this.state.pairingToken = '';
    this.state.pairingIssuedAt = null;
    this.state.pairingKind = 'remote';
    this.state.pairingAttempts = 0;
  }

  private async consumeMacPairingAttempt(sourceKey: string, matches: boolean): Promise<'accepted' | 'bad-code' | 'expired' | 'locked'> {
    const now = this.now().getTime();
    const source = sourceKey.trim().slice(0, 200) || 'unknown';
    for (const [key, entry] of this.macPairingFailures) {
      const expired = entry.lockedUntil > 0 ? entry.lockedUntil <= now : now - entry.updatedAt > PAIRING_TOKEN_TTL_MS;
      if (expired) this.macPairingFailures.delete(key);
    }
    let prior = this.macPairingFailures.get(source);
    if (prior && prior.lockedUntil > now) return 'locked';
    if (prior && prior.lockedUntil > 0 && prior.lockedUntil <= now) {
      this.macPairingFailures.delete(source);
      prior = undefined;
    }

    const active = this.getActivePairing();
    if (this.state.pairingKind !== 'mac-link' || !active) return 'expired';
    if (!matches) {
      const sourceAttempts = (prior?.count ?? 0) + 1;
      const totalAttempts = (this.state.pairingAttempts ?? 0) + 1;
      const sourceLocked = sourceAttempts >= 5;
      this.state.pairingAttempts = totalAttempts;
      this.macPairingFailures.set(source, {
        count: sourceAttempts,
        lockedUntil: sourceLocked ? now + MAC_PAIRING_LOCKOUT_MS : 0,
        updatedAt: now,
      });
      if (totalAttempts >= 5) this.clearPairingToken();
      await this.persist();
      if (sourceLocked) return 'locked';
      return totalAttempts >= 5 ? 'expired' : 'bad-code';
    }

    this.macPairingFailures.delete(source);
    this.clearPairingToken();
    await this.persist();
    return 'accepted';
  }

  private macPairingRequestProof(code: string, deviceId: string, publicKey: string, initiatorNonce: string, hostNonce: string): string {
    const message = ['mac-pair-req-v1', deviceId, publicKey, initiatorNonce, hostNonce].join('\n');
    return crypto.createHmac('sha256', code).update(message, 'utf8').digest('base64url');
  }

  private macPairingResponseProof(code: string, input: {
    joinerDeviceId: string;
    hostDeviceId: string;
    joinerPublicKey: string;
    hostPublicKey: string;
    initiatorNonce: string;
    hostNonce: string;
    epoch: string;
  }): string {
    const message = [
      'mac-pair-resp-v1', input.joinerDeviceId, input.hostDeviceId,
      input.joinerPublicKey, input.hostPublicKey, input.initiatorNonce,
      input.hostNonce, input.epoch,
    ].join('\n');
    return crypto.createHmac('sha256', code).update(message, 'utf8').digest('base64url');
  }

  private stripPort(host: string): string {
    if (host.startsWith('[')) {
      const end = host.indexOf(']');
      return end > 0 ? host.slice(1, end) : host;
    }
    return host.split(':')[0] ?? host;
  }

  private headerValue(headers: Record<string, string | string[] | undefined>, name: string): string | undefined {
    const direct = headers[name] ?? headers[name.toLowerCase()];
    if (Array.isArray(direct)) return direct[0];
    return typeof direct === 'string' ? direct : undefined;
  }

  private sanitizePort(value: unknown, fallback: number): number {
    const n = Number(value);
    return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
  }

  private distinctMacLinkPort(port: number, remoteAccessPort: number): number {
    if (port !== remoteAccessPort) return port;
    return remoteAccessPort < 65535 ? remoteAccessPort + 1 : remoteAccessPort - 1;
  }

  private generateToken(bytes: number): string {
    return crypto.randomBytes(bytes).toString('base64url');
  }

  private hashSecret(secret: string): string {
    return crypto.createHash('sha256').update(secret).digest('hex');
  }

  private timingSafeEquals(left: string, right: string): boolean {
    const a = Buffer.from(left, 'utf8');
    const b = Buffer.from(right, 'utf8');
    if (a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  private async persist(): Promise<void> {
    await this.storage.save({
      config:          this.getConfig(),
      pairingToken:    this.state.pairingToken,
      pairingIssuedAt: this.state.pairingIssuedAt ?? null,
      pairingKind:     this.state.pairingKind ?? 'remote',
      pairingAttempts: this.state.pairingAttempts ?? 0,
      sessions:        this.state.sessions.map(s => ({ ...s })),
    });
  }
}
