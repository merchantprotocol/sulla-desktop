// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SessionBindProof } from '@pkg/main/cloud/device/SessionBindProof';
import { DeviceSessionProofServer } from '@pkg/main/tailscale/DeviceSessionProofServer';

let root = '';
const servers: DeviceSessionProofServer[] = [];

afterEach(async() => {
  for (const server of servers.splice(0)) await server.stop();
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function send(pathname: string, request: unknown): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ path: pathname });
    let response = '';
    socket.once('connect', () => socket.write(typeof request === 'string' ? request : `${JSON.stringify(request)}\n`));
    socket.on('data', chunk => { response += chunk.toString('utf8') });
    socket.once('end', () => resolve(response));
    socket.once('error', reject);
  });
}

describe('DeviceSessionProofServer', () => {
  it('frames the exact Cloud proof canonically and returns signed request headers', async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-proof-'));
    let signedFrame = '';
    const identity = {
      deviceId: vi.fn(async() => ({ value: 'desktop-device-9' })),
      signBytes: vi.fn(async(bytes: Uint8Array) => { signedFrame = Buffer.from(bytes).toString('utf8'); return 'test-signature' }),
    };
    const server = new DeviceSessionProofServer(root, async() => identity, undefined, () => 1_700_000_000_000);
    servers.push(server);
    await server.start();

    const body = '{"deviceName":"Test Mac"}';
    const response = JSON.parse(await send(server.socketPath, {
      method: 'POST', path: '/net/v1/devices?ignored=query', bodyBase64: Buffer.from(body).toString('base64'),
    })) as { headers: Record<string, string> };
    const expected = SessionBindProof.frame('desktop-device-9', 1_700_000_000, '/net/v1/devices', body);

    expect(signedFrame).toBe(expected.message());
    expect(signedFrame.split('\n')).toEqual([
      'sulla-session-bind-v1', 'desktop-device-9', '1700000000', '/net/v1/devices',
      crypto.createHash('sha256').update(body).digest('hex'),
    ]);
    expect(response.headers).toEqual(expected.headers('test-signature'));
    expect(identity.signBytes).toHaveBeenCalledOnce();
  });

  it('rejects an oversized proof request before consulting the signing identity', async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-proof-'));
    const identity = { deviceId: vi.fn(), signBytes: vi.fn() };
    const server = new DeviceSessionProofServer(root, async() => identity as never);
    servers.push(server);
    await server.start();

    const response = JSON.parse(await send(server.socketPath, `${JSON.stringify({ bodyBase64: 'a'.repeat(66 * 1024) })}\n`)) as { error?: string };
    expect(response.error).toContain('size limit');
    expect(identity.deviceId).not.toHaveBeenCalled();
    expect(identity.signBytes).not.toHaveBeenCalled();
  });
});
