// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { SullaNetdProcess, type SullaNetdConfig } from '@pkg/main/tailscale/SullaNetdProcess';

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = vi.fn((signal: NodeJS.Signals) => {
    this.signalCode = signal;
    this.emit('exit', null, signal);
    return true;
  });
}

let root = '';
let runningServer: net.Server | null = null;
let processUnderTest: SullaNetdProcess | null = null;

afterEach(async() => {
  await processUnderTest?.stop().catch(() => undefined);
  processUnderTest = null;
  if (runningServer) await new Promise<void>(resolve => runningServer!.close(() => resolve()));
  runningServer = null;
  if (root) await fs.rm(root, { recursive: true, force: true });
});

function config(netd: SullaNetdProcess): SullaNetdConfig {
  return {
    stateDir: netd.stateDirectory,
    cloudURL: 'https://cloud.sulladesktop.com',
    deviceName: 'Test Mac',
    deviceType: 'mac',
    deviceId: 'device-current',
    socketPath: netd.socketPath,
    proofSocketPath: netd.proofSocketPath,
  };
}

describe('SullaNetdProcess', () => {
  it('writes only secret-free configuration with mode 0600 and sends credentials through control IPC', async() => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-netd-process-'));
    let child: FakeChild;
    const requests: Record<string, string>[] = [];
    let netd: SullaNetdProcess;
    netd = new SullaNetdProcess('/bundled/sulla-netd', root, {
      spawn: () => {
        child = new FakeChild();
        runningServer = net.createServer(socket => {
          let input = '';
          socket.on('data', chunk => {
            input += chunk.toString('utf8');
            const newline = input.indexOf('\n');
            if (newline < 0) return;
            const request = JSON.parse(input.slice(0, newline)) as Record<string, string>;
            requests.push(request);
            if (request.method === 'stop') child.exitCode = 0;
            socket.end(`${JSON.stringify(request.method === 'status'
              ? { ok: true, state: { controlUrl: 'http://127.0.0.1:45678/' } }
              : { ok: true })}\n`);
            if (request.method === 'stop') child.emit('exit', 0, null);
          });
        });
        runningServer.listen(netd.socketPath);
        return child as never;
      },
      delay: async() => undefined,
    });
    processUnderTest = netd;

    await netd.start(config(netd));
    const serialized = await fs.readFile(netd.configPath, 'utf8');
    const mode = (await fs.stat(netd.configPath)).mode & 0o777;
    await netd.control.updateAuth('ephemeral-container-token', 'device-current');

    expect(mode).toBe(0o600);
    expect(serialized).not.toContain('ephemeral-container-token');
    expect(JSON.parse(serialized)).toEqual(config(netd));
    expect(requests).toContainEqual({ method: 'update-auth', accessToken: 'ephemeral-container-token', deviceId: 'device-current' });
    await netd.stop();
  });

  it.each([
    ['non-loopback hostname', 'http://localhost:1234/'],
    ['remote host', 'http://192.0.2.10:1234/'],
    ['TLS on local control', 'https://127.0.0.1:1234/'],
    ['non-root path', 'http://127.0.0.1:1234/control'],
  ])('rejects %s control URLs', async(_label, controlUrl) => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-netd-process-'));
    const netd = new SullaNetdProcess('/unused', root);
    processUnderTest = netd;
    (netd as unknown as { client: { status: () => Promise<unknown> } }).client = {
      status: async() => ({ controlUrl }),
    };

    await expect(netd.status()).rejects.toThrow('must use its loopback listener');
  });
});
