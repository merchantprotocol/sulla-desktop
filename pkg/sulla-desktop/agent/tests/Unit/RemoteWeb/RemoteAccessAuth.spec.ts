// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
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
    auth.setTailscaleContext('seths-mac.tail1234.ts.net', 'seth@example.com');

    const token = auth.getPairingToken();
    expect(token.length).toBeGreaterThanOrEqual(24);

    // Wrong token fails
    const badToken = await auth.pairDevice('wrong', 'Phone', {
      host:                   'seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'seth@example.com',
    });
    expect(badToken.ok).toBe(false);

    // Unauthorized tailnet user fails
    const otherUser = await auth.pairDevice(token, 'Other Phone', {
      host:                   'seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'intruder@example.com',
    });
    expect(otherUser.ok).toBe(false);
    if (!otherUser.ok) expect(otherUser.status).toBe(403);

    // Owner succeeds
    const paired = await auth.pairDevice(token, 'Seth iPhone', {
      host:                   'seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'seth@example.com',
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;

    const cookieHeader = `${ REMOTE_SESSION_COOKIE }=${ encodeURIComponent(paired.cookieValue) }`;

    // Valid request passes
    const valid = auth.verifyRequest({
      host:                   'seths-mac.tail1234.ts.net:8443',
      origin:                 'https://seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'seth@example.com',
      cookie:                 cookieHeader,
    });
    expect(valid.ok).toBe(true);
    expect(valid.session?.deviceName).toBe('Seth iPhone');

    // DNS rebinding Host or Origin is rejected
    const rebindHost = auth.verifyRequest({
      host:                   'evil.attacker.com',
      'tailscale-user-login': 'seth@example.com',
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
      host:                   'seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'seth@example.com',
      cookie:                 cookieHeader,
    }).ok).toBe(true);

    // Revoking session immediately invalidates cookie
    expect(await auth.revokeSession(paired.session.sessionId)).toBe(true);
    expect(auth.verifyRequest({
      host:                   'seths-mac.tail1234.ts.net:8443',
      'tailscale-user-login': 'seth@example.com',
      cookie:                 cookieHeader,
    }).ok).toBe(false);
  });

  it('encodes pairing URLs into crisp local SVG QR codes', () => {
    const encoder = new QrSvgEncoder();
    const url = 'https://seths-mac.tail1234.ts.net:8443/#pair=abcdefghijklmnopqrstuvwx123456';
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
