// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';

import { SessionBindProof } from '@pkg/main/cloud/device/SessionBindProof';

export interface DeviceProofIdentity {
  deviceId(): Promise<{ value: string }>;
  signBytes(payload: Uint8Array): Promise<string>;
}

interface ProofRequest {
  method?: unknown;
  path?: unknown;
  bodyBase64?: unknown;
}

interface ProofResponse {
  headers?: Record<string, string>;
  error?: string;
}

/** Signs netd's exact Cloud request using the Desktop device identity without exporting private key material. */
export class DeviceSessionProofServer {
  private static readonly MAX_REQUEST_BYTES = 64 * 1024;
  readonly socketPath: string;
  private server: net.Server | null = null;
  private listenPromise: Promise<void> | null = null;

  constructor(
    userDataPath: string,
    private readonly identity: () => Promise<DeviceProofIdentity>,
    private readonly fileSystem: Pick<typeof fs, 'mkdir' | 'chmod' | 'lstat' | 'unlink'> = fs,
    private readonly now: () => number = () => Date.now(),
  ) {
    this.socketPath = `${ userDataPath.replace(/[\\/]$/, '') }/tailscale/proof.sock`;
  }

  async start(): Promise<void> {
    if (this.server?.listening) return;
    if (this.listenPromise) return this.listenPromise;
    this.listenPromise = this.startServer();
    try { await this.listenPromise } finally { this.listenPromise = null }
  }

  async stop(): Promise<void> {
    const starting = this.listenPromise;
    if (starting) await starting.catch(() => undefined);
    const server = this.server;
    this.server = null;
    if (!server) return;
    await new Promise<void>(resolve => server.close(() => resolve()));
    await this.removeSocketIfOwned();
  }

  private async startServer(): Promise<void> {
    const directory = this.socketPath.slice(0, this.socketPath.lastIndexOf('/'));
    await this.fileSystem.mkdir(directory, { recursive: true, mode: 0o700 });
    await this.fileSystem.chmod(directory, 0o700);
    await this.removeSocketIfOwned();
    const server = net.createServer(socket => this.handle(socket));
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { server.off('listening', onListening); reject(error) };
      const onListening = (): void => { server.off('error', onError); resolve() };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });
    try {
      await this.fileSystem.chmod(this.socketPath, 0o600);
    } catch (error) {
      await new Promise<void>(resolve => server.close(() => resolve()));
      throw error;
    }
    this.server = server;
  }

  private handle(socket: net.Socket): void {
    socket.setTimeout(10_000, () => socket.destroy());
    let input = '';
    socket.on('data', chunk => {
      input += chunk.toString('utf8');
      if (Buffer.byteLength(input) > DeviceSessionProofServer.MAX_REQUEST_BYTES) {
        socket.removeAllListeners('data');
        this.write(socket, { error: 'proof request exceeded the size limit' });
        return;
      }
      const newline = input.indexOf('\n');
      if (newline < 0) return;
      socket.removeAllListeners('data');
      void this.sign(input.slice(0, newline)).then(
        headers => this.write(socket, { headers }),
        error => this.write(socket, { error: error instanceof Error ? error.message : 'device proof signing failed' }),
      );
    });
  }

  private async sign(input: string): Promise<Record<string, string>> {
    let request: ProofRequest;
    try { request = JSON.parse(input) as ProofRequest } catch { throw new Error('invalid proof request JSON') }
    if (typeof request.method !== 'string' || !/^[A-Z]{3,10}$/.test(request.method)) throw new Error('invalid proof request method');
    if (typeof request.path !== 'string' || !request.path.startsWith('/net/v1/') || /[\r\n]/.test(request.path)) throw new Error('invalid proof request path');
    if (typeof request.bodyBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(request.bodyBase64)) throw new Error('invalid proof request body');
    const body = Buffer.from(request.bodyBase64, 'base64');
    if (body.toString('base64') !== request.bodyBase64) throw new Error('invalid proof request body encoding');
    const identity = await this.identity();
    const deviceId = (await identity.deviceId()).value;
    const proof = SessionBindProof.frame(deviceId, Math.floor(this.now() / 1_000), request.path, body.toString('utf8'));
    return proof.headers(await identity.signBytes(proof.bytes()));
  }

  private write(socket: net.Socket, response: ProofResponse): void {
    if (socket.destroyed) return;
    socket.end(`${ JSON.stringify(response) }\n`);
  }

  private async removeSocketIfOwned(): Promise<void> {
    try {
      const info = await this.fileSystem.lstat(this.socketPath);
      if (info.isSocket()) {
        const active = await new Promise<boolean>(resolve => {
          const socket = net.createConnection({ path: this.socketPath });
          const timer = setTimeout(() => { socket.destroy(); resolve(false) }, 300);
          socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true) });
          socket.once('error', () => { clearTimeout(timer); resolve(false) });
        });
        if (active) throw new Error('The Sulla device proof socket is already active');
        await this.fileSystem.unlink(this.socketPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}
