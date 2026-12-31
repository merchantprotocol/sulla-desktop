// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import net from 'node:net';

export interface SullaNetdState {
  controlUrl?: string;
  derpUrl?: string;
  deviceId?: string;
  nodeId?: number;
  nodeLabel?: string;
  accountLabel?: string;
  assignedIp4?: string;
  approvalState?: string;
  cloudReachable?: boolean;
  revision?: number;
  eventSeq?: number;
  peerCount?: number;
  updatedAt?: string;
}

export interface SullaNetdDevice {
  deviceId: string;
  nodeId?: number;
  name: string;
  type: string;
  approvalState: string;
  ip4?: string;
}

interface ControlResponse {
  ok: boolean;
  state?: SullaNetdState;
  devices?: SullaNetdDevice[];
  error?: string;
}

/** A small Unix-socket client for sulla-netd's local control API. */
export class SullaNetdControlClient {
  constructor(
    private readonly socketPath: string,
    private readonly connectTimeoutMs = 2_000,
    private readonly responseTimeoutMs = 8_000,
    private readonly maxResponseBytes = 4 * 1024 * 1024,
    private readonly createConnection: typeof net.createConnection = net.createConnection,
  ) {}

  async status(): Promise<SullaNetdState> {
    const response = await this.request({ method: 'status' });
    if (!response.state) throw new Error('sulla-netd returned no status state');
    return response.state;
  }

  async updateAuth(accessToken: string, deviceId: string): Promise<void> {
    await this.request({ method: 'update-auth', accessToken, deviceId });
  }

  async listDevices(): Promise<SullaNetdDevice[]> {
    return (await this.request({ method: 'list-devices' })).devices ?? [];
  }

  async approveDevice(deviceId: string): Promise<void> {
    await this.request({ method: 'approve-device', deviceId });
  }

  async denyDevice(deviceId: string): Promise<void> {
    await this.request({ method: 'deny-device', deviceId });
  }

  async revokeDevice(deviceId: string): Promise<void> {
    await this.request({ method: 'revoke-device', deviceId });
  }

  async stop(): Promise<void> {
    await this.request({ method: 'stop' });
  }

  private request(request: Record<string, string>): Promise<ControlResponse> {
    return new Promise((resolve, reject) => {
      const socket = this.createConnection({ path: this.socketPath });
      let settled = false;
      let response = '';
      let timer: NodeJS.Timeout | null = null;
      let connectTimer: NodeJS.Timeout | null = null;
      const finish = (error?: Error, value?: ControlResponse): void => {
        if (settled) return;
        settled = true;
        if (connectTimer) clearTimeout(connectTimer);
        if (timer) clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        if (error) reject(error);
        else if (value) resolve(value);
        else reject(new Error('sulla-netd returned an empty control response'));
      };
      connectTimer = setTimeout(() => finish(new Error('Timed out connecting to sulla-netd control socket')), this.connectTimeoutMs);
      (connectTimer as { unref?: () => void }).unref?.();
      socket.once('connect', () => {
        clearTimeout(connectTimer);
        timer = setTimeout(() => finish(new Error('Timed out waiting for sulla-netd control response')), this.responseTimeoutMs);
        (timer as { unref?: () => void }).unref?.();
        socket.write(`${ JSON.stringify(request) }\n`);
      });
      socket.on('data', chunk => {
        response += chunk.toString('utf8');
        if (Buffer.byteLength(response) > this.maxResponseBytes) {
          finish(new Error('sulla-netd control response exceeded the size limit'));
          return;
        }
        const newline = response.indexOf('\n');
        if (newline < 0) return;
        try {
          const decoded = JSON.parse(response.slice(0, newline)) as ControlResponse;
          if (!decoded.ok) throw new Error(decoded.error || 'sulla-netd control request failed');
          finish(undefined, decoded);
        } catch (error) {
          finish(error instanceof Error ? error : new Error('Invalid sulla-netd control response'));
        }
      });
      socket.once('error', error => finish(error));
      socket.once('close', () => {
        if (!settled) finish(new Error('sulla-netd closed its control socket without a response'));
      });
    });
  }
}
