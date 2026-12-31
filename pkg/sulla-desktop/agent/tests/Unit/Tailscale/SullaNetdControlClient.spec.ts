// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { SullaNetdControlClient } from '@pkg/main/tailscale/SullaNetdControlClient';

let root = '';
const servers: net.Server[] = [];

afterEach(async() => {
  for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  if (root) await fs.rm(root, { recursive: true, force: true });
});

async function controlServer(onRequest: (request: Record<string, string>) => object, socketPath: string): Promise<net.Server> {
  const server = net.createServer(socket => {
    let input = '';
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      socket.end(`${JSON.stringify(onRequest(JSON.parse(input.slice(0, newline)) as Record<string, string>))}\n`);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, () => { server.off('error', reject); resolve() });
  });
  servers.push(server);
  return server;
}

describe('SullaNetdControlClient', () => {
  it('sends device and credential actions over the private newline-delimited socket', async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-netd-client-'));
    const socketPath = path.join(root, 'netd.sock');
    const requests: Record<string, string>[] = [];
    await controlServer(request => {
      requests.push(request);
      if (request.method === 'status') return { ok: true, state: { controlUrl: 'http://127.0.0.1:40001/' } };
      if (request.method === 'list-devices') return { ok: true, devices: [{ deviceId: 'device-2', name: 'iMac', type: 'mac', approvalState: 'pending' }] };
      return { ok: true };
    }, socketPath);
    const client = new SullaNetdControlClient(socketPath);

    await expect(client.status()).resolves.toEqual({ controlUrl: 'http://127.0.0.1:40001/' });
    await expect(client.listDevices()).resolves.toEqual([
      { deviceId: 'device-2', name: 'iMac', type: 'mac', approvalState: 'pending' },
    ]);
    await client.updateAuth('ephemeral-net-token', 'current-device');
    await client.approveDevice('device-2');
    await client.denyDevice('device-3');
    await client.revokeDevice('device-4');
    await client.stop();

    expect(requests).toEqual([
      { method: 'status' },
      { method: 'list-devices' },
      { method: 'update-auth', accessToken: 'ephemeral-net-token', deviceId: 'current-device' },
      { method: 'approve-device', deviceId: 'device-2' },
      { method: 'deny-device', deviceId: 'device-3' },
      { method: 'revoke-device', deviceId: 'device-4' },
      { method: 'stop' },
    ]);
  });

  it('fails closed on netd errors and oversized responses', async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-netd-client-'));
    const failureSocket = path.join(root, 'failure.sock');
    await controlServer(() => ({ ok: false, error: 'not approved' }), failureSocket);
    await expect(new SullaNetdControlClient(failureSocket).approveDevice('device-2')).rejects.toThrow('not approved');

    const oversizedSocket = path.join(root, 'oversized.sock');
    await controlServer(() => ({ ok: true, state: { detail: 'x'.repeat(500) } }), oversizedSocket);
    await expect(new SullaNetdControlClient(oversizedSocket, 200, 500, 128).status()).rejects.toThrow('exceeded the size limit');
  });
});
