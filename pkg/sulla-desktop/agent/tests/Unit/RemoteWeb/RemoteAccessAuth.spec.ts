// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { QrSvgEncoder } from '@pkg/main/remoteWeb/QrSvgEncoder';
import { REMOTE_SESSION_COOKIE, RemoteAccessAuth, type RemoteAuthState, type RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';

class MemoryAuthStorage implements RemoteAuthStorage {
  saved: RemoteAuthState | null = null;
  async load(): Promise<Partial<RemoteAuthState> | null> { return this.saved; }
  async save(state: RemoteAuthState): Promise<void> { this.saved = state; }
}

describe('RemoteAccessAuth & QrSvgEncoder', () => {
  it('pairs a device, enforces Tailscale-User-Login, rejects DNS rebinding, and revokes sessions', async() => {
    const storage = new MemoryAuthStorage();
    const auth = new RemoteAccessAuth(storage);
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');

    const token = auth.getPairingToken();
    expect(token.length).toBeGreaterThanOrEqual(24);

    // Wrong token fails
    const badToken = await auth.pairDevice('wrong', 'Phone', {
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
    });
    expect(badToken.ok).toBe(false);

    // Unauthorized tailnet user fails
    const otherUser = await auth.pairDevice(token, 'Other Phone', {
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-foreign@sulla',
    });
    expect(otherUser.ok).toBe(false);
    if (!otherUser.ok) expect(otherUser.status).toBe(403);

    // Owner succeeds
    const paired = await auth.pairDevice(token, 'Seth iPhone', {
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    const cookieHeader = `${ REMOTE_SESSION_COOKIE }=${ encodeURIComponent(paired.cookieValue) }`;

    // Valid request passes
    const valid = auth.verifyRequest({
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      origin:                 'https://seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
      cookie:                 cookieHeader,
    });
    expect(valid.ok).toBe(true);
    expect(valid.session?.deviceName).toBe('Seth iPhone');

    // DNS rebinding Host or Origin is rejected
    const rebindHost = auth.verifyRequest({
      host:                   'evil.attacker.com',
      'tailscale-user-login': 'acct-test@sulla',
      cookie:                 cookieHeader,
    });
    expect(rebindHost.ok).toBe(false);

    const rebindOrigin = auth.verifyRequest({
      host:                   '127.0.0.1:6125',
      origin:                 'https://evil.attacker.com',
      cookie:                 cookieHeader,
    });
    expect(rebindOrigin.ok).toBe(false);

    // Rotating token keeps existing paired sessions working
    const rotated = await auth.rotatePairingToken();
    expect(rotated).not.toBe(token);
    expect(auth.verifyRequest({
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
      cookie:                 cookieHeader,
    }).ok).toBe(true);

    // Revoking session immediately invalidates cookie
    expect(await auth.revokeSession(paired.session.sessionId)).toBe(true);
    expect(auth.verifyRequest({
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
      cookie:                 cookieHeader,
    }).ok).toBe(false);
  });

  // risk: permissions — cross-site WebSocket hijacking / CSRF from another *.n.sulladesktop.com origin
  it('accepts only the exact serve Host/Origin and fails closed when the DNS name is unknown', async() => {
    const auth = new RemoteAccessAuth(new MemoryAuthStorage());
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');
    const ok = (headers: Record<string, string>, requireOrigin = false) => auth.verifyHostAndOrigin(headers, { requireOrigin }).ok;

    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'https://seths-mac.acct-test.n.sulladesktop.com:8443' }, true)).toBe(true);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com' })).toBe(true);
    expect(ok({ host: '127.0.0.1:6125' })).toBe(true);

    // Same tailnet, different node: rejected as Host and as Origin
    expect(ok({ host: 'other.acct-test.n.sulladesktop.com:8443' })).toBe(false);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'https://other.acct-test.n.sulladesktop.com' })).toBe(false);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'https://other.acct-test.n.sulladesktop.com:8443' })).toBe(false);
    // Full origin must match: scheme and port too
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'http://seths-mac.acct-test.n.sulladesktop.com:8443' })).toBe(false);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'https://seths-mac.acct-test.n.sulladesktop.com:9443' })).toBe(false);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:9443' })).toBe(false);
    // Loopback is allowed for Host only, never as an Origin
    expect(ok({ host: '127.0.0.1:6125', origin: 'http://127.0.0.1:6125' })).toBe(false);
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443', origin: 'null' })).toBe(false);
    // Origin is mandatory where required
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443' }, true)).toBe(false);

    // Unknown DNS name: fail closed for the tailnet host and every origin
    auth.setTailscaleContext(null, 'acct-test@sulla');
    expect(ok({ host: 'seths-mac.acct-test.n.sulladesktop.com:8443' })).toBe(false);
    expect(ok({ host: '127.0.0.1:6125', origin: 'https://seths-mac.acct-test.n.sulladesktop.com:8443' })).toBe(false);
  });

  it('uses an explicitly configured Sulla network DNS domain instead of accepting the default suffix', async() => {
    const auth = new RemoteAccessAuth(new MemoryAuthStorage(), undefined, 'devices.example.test');
    await auth.initialize();
    auth.setTailscaleContext('mac.acct-test.devices.example.test', 'acct-test@sulla');

    expect(auth.verifyHostAndOrigin({
      host: 'mac.acct-test.devices.example.test:8443',
      origin: 'https://mac.acct-test.devices.example.test:8443',
    }, { requireOrigin: true }).ok).toBe(true);
    expect(auth.verifyHostAndOrigin({
      host: 'mac.acct-test.n.sulladesktop.com:8443',
      origin: 'https://mac.acct-test.n.sulladesktop.com:8443',
    }, { requireOrigin: true }).ok).toBe(false);
  });

  // risk: permissions — legacy Tailscale-operated DNS must not bypass the Sulla-owned origin allowlist.
  it('rejects legacy *.ts.net hosts and origins after Sulla network DNS is configured', async() => {
    const auth = new RemoteAccessAuth(new MemoryAuthStorage());
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');

    expect(auth.verifyHostAndOrigin({
      host: 'seths-mac.tail1234.ts.net:8443',
      origin: 'https://seths-mac.tail1234.ts.net:8443',
    }, { requireOrigin: true }).ok).toBe(false);
    expect(auth.verifyHostAndOrigin({
      host: 'seths-mac.acct-test.n.sulladesktop.com:8443',
      origin: 'https://seths-mac.tail1234.ts.net:8443',
    }, { requireOrigin: true }).ok).toBe(false);
  });

  // risk: permissions — a leaked pairing code must not grant lasting access
  it('makes pairing codes single-use and rejects them after 10 minutes', async() => {
    let nowMs = Date.parse('2026-12-16T12:00:00.000Z');
    const auth = new RemoteAccessAuth(new MemoryAuthStorage(), () => new Date(nowMs));
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');
    const headers = { host: 'seths-mac.acct-test.n.sulladesktop.com:8443', 'tailscale-user-login': 'acct-test@sulla' };

    const first = await auth.startPairing();
    expect(first.expiresAt).toBe('2026-12-16T12:10:00.000Z');
    expect((await auth.pairDevice(first.token, 'Phone A', headers)).ok).toBe(true);

    // Same code again: rejected, and the session count does not grow
    const replay = await auth.pairDevice(first.token, 'Phone B', headers);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.status).toBe(401);
    expect(auth.listSessions()).toHaveLength(1);

    // Concurrent use of one code: exactly one wins
    const second = await auth.startPairing();
    const results = await Promise.all([
      auth.pairDevice(second.token, 'Race 1', headers),
      auth.pairDevice(second.token, 'Race 2', headers),
    ]);
    expect(results.filter(r => r.ok)).toHaveLength(1);

    // Expired code: rejected with 401
    const third = await auth.startPairing();
    nowMs += 10 * 60 * 1000 + 1;
    expect(auth.getActivePairing()).toBeNull();
    const expired = await auth.pairDevice(third.token, 'Late Phone', headers);
    expect(expired.ok).toBe(false);
    if (!expired.ok) expect(expired.status).toBe(401);

    // Still valid just inside the window
    const fourth = await auth.startPairing();
    nowMs += 10 * 60 * 1000 - 1;
    expect((await auth.pairDevice(fourth.token, 'Phone C', headers)).ok).toBe(true);
  });

  // risk: permissions — a persisted permanent code from an older build must stop working
  it('discards a persisted pairing code on startup', async() => {
    const storage = new MemoryAuthStorage();
    storage.saved = {
      config:       { enabled: false, httpsPort: 8443, localPort: 6125, requireTailscaleLogin: true, allowedLogins: [], defaultAgentId: 'sulla-desktop' },
      pairingToken: 'old-permanent-token-0123456789',
      sessions:     [],
    };
    const auth = new RemoteAccessAuth(storage);
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');
    const res = await auth.pairDevice('old-permanent-token-0123456789', 'Phone', {
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.status).toBe(401);
  });

  // risk: permissions — Host is client-controlled and must not bypass the Tailscale identity lock
  it('requires Tailscale-User-Login even when Host claims loopback', async() => {
    const auth = new RemoteAccessAuth(new MemoryAuthStorage());
    await auth.initialize();
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'acct-test@sulla');
    const paired = await auth.pairDevice(auth.getPairingToken(), 'Phone', {
      host:                   'seths-mac.acct-test.n.sulladesktop.com:8443',
      'tailscale-user-login': 'acct-test@sulla',
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    const loopbackPair = await auth.pairDevice(auth.getPairingToken(), 'Sneaky', { host: '127.0.0.1:6125' });
    expect(loopbackPair.ok).toBe(false);
    if (!loopbackPair.ok) expect(loopbackPair.status).toBe(403);

    const cookie = `${ REMOTE_SESSION_COOKIE }=${ encodeURIComponent(paired.cookieValue) }`;
    expect(auth.verifyRequest({ host: 'localhost', cookie }).ok).toBe(false);
    expect(auth.verifyRequest({ host: 'localhost', cookie, 'tailscale-user-login': 'acct-test@sulla' }).ok).toBe(true);
  });

  it('encodes pairing URLs into crisp local SVG QR codes', () => {
    const encoder = new QrSvgEncoder();
    const url = 'https://seths-mac.acct-test.n.sulladesktop.com:8443/#pair=abcdefghijklmnopqrstuvwx123456';
    const matrix = encoder.encodeMatrix(url);
    expect(matrix.length).toBeGreaterThanOrEqual(29);
    expect(matrix.length).toBe(matrix[0].length);
    // Top-left finder pattern center is dark
    expect(matrix[3][3]).toBe(true);
    expect(matrix[0][0]).toBe(true);

    const svg = encoder.toSvg(url);
    expect(svg.startsWith('<svg ')).toBe(true);
    expect(svg).toContain('viewBox=');
    expect(svg).toContain('<path d="M');
  });
});
