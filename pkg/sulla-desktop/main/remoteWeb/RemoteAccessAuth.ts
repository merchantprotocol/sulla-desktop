// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import type { PairedDeviceSummary, RemoteAccessConfig } from '@pkg/shared/remoteAccess';

export const REMOTE_SESSION_COOKIE = 'sulla_remote_session';
export const DEFAULT_REMOTE_LOCAL_PORT = 6125;
export const DEFAULT_REMOTE_HTTPS_PORT = 8443;

export interface RemoteSessionRecord {
  sessionId:      string;
  secretHash:     string;
  deviceName:     string;
  tailscaleLogin: string | null;
  createdAt:      string;
  lastSeenAt:     string;
}

export interface RemoteAuthState {
  config:       RemoteAccessConfig;
  pairingToken: string;
  sessions:     RemoteSessionRecord[];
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
  requireTailscaleLogin: true,
  allowedLogins:         [],
  defaultAgentId:        'sulla-desktop',
};

/**
 * Owns pairing tokens, HttpOnly device sessions, Tailscale-User-Login locking,
 * and Host/Origin checks against DNS rebinding.
 */
export class RemoteAccessAuth {
  private state: RemoteAuthState = {
    config:       { ...DEFAULT_CONFIG },
    pairingToken: '',
    sessions:     [],
  };
  private initialized = false;
  private ownerTailscaleLogin: string | null = null;
  private allowedDnsName: string | null = null;

  constructor(
    private readonly storage: RemoteAuthStorage,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async initialize(): Promise<void> {
    if (this.initialized) return;
    const loaded = await this.storage.load();
    const config: RemoteAccessConfig = {
      ...DEFAULT_CONFIG,
      ...(loaded?.config ?? {}),
      httpsPort:     this.sanitizePort(loaded?.config?.httpsPort, DEFAULT_REMOTE_HTTPS_PORT),
      localPort:     this.sanitizePort(loaded?.config?.localPort, DEFAULT_REMOTE_LOCAL_PORT),
      allowedLogins: Array.isArray(loaded?.config?.allowedLogins)
        ? loaded!.config!.allowedLogins.map(v => String(v).trim().toLowerCase()).filter(Boolean)
        : [],
    };
    const pairingToken = typeof loaded?.pairingToken === 'string' && loaded.pairingToken.length >= 16
      ? loaded.pairingToken
      : this.generateToken(24);
    const sessions = Array.isArray(loaded?.sessions) ? loaded!.sessions : [];

    this.state = { config, pairingToken, sessions };
    this.initialized = true;
    if (!loaded?.pairingToken) {
      await this.persist();
    }
  }

  setTailscaleContext(dnsName: string | null, ownerLogin: string | null): void {
    this.allowedDnsName = dnsName ? dnsName.trim().toLowerCase().replace(/\.$/, '') : null;
    this.ownerTailscaleLogin = ownerLogin ? ownerLogin.trim().toLowerCase() : null;
  }

  getConfig(): RemoteAccessConfig {
    return { ...this.state.config, allowedLogins: [...this.state.config.allowedLogins] };
  }

  getPairingToken(): string {
    return this.state.pairingToken;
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
    const next: RemoteAccessConfig = {
      ...this.state.config,
      ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
      ...(patch.httpsPort !== undefined ? { httpsPort: this.sanitizePort(patch.httpsPort, this.state.config.httpsPort) } : {}),
      ...(patch.localPort !== undefined ? { localPort: this.sanitizePort(patch.localPort, this.state.config.localPort) } : {}),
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
    this.state.pairingToken = this.generateToken(24);
    await this.persist();
    return this.state.pairingToken;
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
    if (!this.timingSafeEquals(token.trim(), this.state.pairingToken)) {
      return { ok: false, reason: 'Invalid pairing code', status: 401 };
    }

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

    return {
      ok:          true,
      cookieValue: `${ sessionId }.${ secret }`,
      session:     {
        sessionId:      record.sessionId,
        deviceName:     record.deviceName,
        tailscaleLogin: record.tailscaleLogin,
        createdAt:      record.createdAt,
        lastSeenAt:     record.lastSeenAt,
      },
    };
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

  verifyHostAndOrigin(headers: Record<string, string | string[] | undefined>): { ok: boolean; reason?: string } {
    const host = this.headerValue(headers, 'host');
    if (!host) return { ok: false, reason: 'Missing Host header' };
    const hostname = this.stripPort(host).toLowerCase();
    if (!this.isAllowedHostname(hostname)) {
      return { ok: false, reason: `Disallowed Host header: ${ hostname }` };
    }

    const origin = this.headerValue(headers, 'origin');
    if (origin) {
      try {
        const parsed = new URL(origin);
        if (!this.isAllowedHostname(parsed.hostname.toLowerCase())) {
          return { ok: false, reason: `Disallowed Origin: ${ parsed.hostname }` };
        }
      } catch {
        return { ok: false, reason: 'Malformed Origin header' };
      }
    }
    return { ok: true };
  }

  verifyTailscaleLoginHeader(headers: Record<string, string | string[] | undefined>): { ok: boolean; tailscaleLogin: string | null; reason?: string } {
    const rawLogin = this.headerValue(headers, 'tailscale-user-login');
    const login = rawLogin ? rawLogin.trim().toLowerCase() : null;
    if (!this.state.config.requireTailscaleLogin) {
      return { ok: true, tailscaleLogin: login };
    }

    // Direct loopback requests (e.g. local health check or developer testing) carry no Tailscale header.
    const host = this.stripPort(this.headerValue(headers, 'host') ?? '').toLowerCase();
    const isDirectLoopback = (host === '127.0.0.1' || host === 'localhost') && !this.headerValue(headers, 'x-forwarded-for');
    if (isDirectLoopback && !login) {
      return { ok: true, tailscaleLogin: null };
    }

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

  verifyRequest(headers: Record<string, string | string[] | undefined>): AuthVerificationResult {
    const hostCheck = this.verifyHostAndOrigin(headers);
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

  private isAllowedHostname(hostname: string): boolean {
    if (hostname === '127.0.0.1' || hostname === 'localhost') return true;
    if (this.allowedDnsName && hostname === this.allowedDnsName) return true;
    if (hostname.endsWith('.ts.net')) return true;
    return false;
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
      config:       this.getConfig(),
      pairingToken: this.state.pairingToken,
      sessions:     this.state.sessions.map(s => ({ ...s })),
    });
  }
}
