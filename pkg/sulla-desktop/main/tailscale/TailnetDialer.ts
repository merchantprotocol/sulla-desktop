// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

import { Agent as UndiciAgent } from 'undici';
import { TailscaleError } from './TailscaleError';

import type { Dispatcher } from 'undici';
import type { TailnetDialOptions } from '@pkg/shared/tailscale';
import type { Duplex } from 'node:stream';

type AgentCreateConnection = NonNullable<http.Agent['createConnection']>;
type AgentConnectionCallback = (error: Error | null, socket?: Duplex) => void;

export type TailnetDialRoute =
  | { mode: 'system' }
  | { mode: 'built-in'; socks5Port: number };

/** Routes direct system-mode or loopback SOCKS5 connections into the current tailnet. */
export class TailnetDialer {
  constructor(private readonly route: () => TailnetDialRoute | null) {}

  /** Opens a TCP socket to a peer, resolving MagicDNS names inside SOCKS5 when built-in. */
  async dial(host: string, port: number, options: TailnetDialOptions = {}): Promise<net.Socket> {
    if (!host || !Number.isInteger(port) || port < 1 || port > 65_535) {
      throw new TailscaleError('peer_unreachable', 'A valid tailnet peer host and port are required');
    }
    const route = this.route();
    if (!route) throw new TailscaleError('not_enabled', 'Tailscale is not enabled');
    const timeoutMs = Math.max(250, Math.min(options.timeoutMs ?? 10_000, 120_000));
    try {
      if (route.mode === 'system') return await this.connectDirect(host, port, timeoutMs);
      return await this.connectSocks5(route.socks5Port, host, port, timeoutMs);
    } catch (error) {
      if (error instanceof TailscaleError) throw error;
      const detail = error instanceof Error ? error.message : String(error);
      throw new TailscaleError('peer_unreachable', `Could not connect to tailnet peer ${ host }:${ port }`, { cause: new Error(detail) });
    }
  }

  /** Returns a Node HTTP(S) agent for tailnet addresses or throws instead of using normal networking. */
  agentFor(urlValue: string): http.Agent | https.Agent {
    const route = this.route();
    if (!route) throw new TailscaleError('not_enabled', 'Tailscale is not enabled');
    const url = this.parseTailnetUrl(urlValue);
    const protocol = url.protocol.toLowerCase();
    return protocol === 'https:' ? new TailnetHttpsAgent(this) : new TailnetHttpAgent(this);
  }

  /** Returns an Undici dispatcher that dials peers through this tailnet route. */
  dispatcherFor(urlValue: string): Dispatcher {
    const route = this.route();
    if (!route) throw new TailscaleError('not_enabled', 'Tailscale is not enabled');
    const url = this.parseTailnetUrl(urlValue);
    const protocol = url.protocol.toLowerCase();
    const dnsName = net.isIP(url.hostname) ? undefined : url.hostname.toLowerCase().replace(/\.$/, '');
    if (protocol === 'https:' && !dnsName) throw new TailscaleError('peer_unreachable', 'HTTPS Tailscale peers require a MagicDNS name');
    return new UndiciAgent({
      connect: (options, callback) => {
        const host = typeof options.hostname === 'string' ? options.hostname : url.hostname;
        const port = Number(options.port) || Number(url.port) || (protocol === 'https:' ? 443 : 80);
        void this.dial(host, port).then((rawSocket) => {
          if (protocol === 'http:') {
            callback(null, rawSocket);
            return;
          }
          const socket = tls.connect({
            socket: rawSocket,
            host,
            port,
            servername: dnsName,
            rejectUnauthorized: true,
          });
          let settled = false;
          const fail = (error: Error): void => {
            if (settled) return;
            settled = true;
            callback(error, null);
          };
          socket.once('error', fail);
          socket.once('secureConnect', () => {
            if (settled) return;
            settled = true;
            socket.off('error', fail);
            callback(null, socket);
          });
        }, (error) => callback(error instanceof Error ? error : new Error(String(error)), null));
      },
    });
  }

  private connectDirect(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host, port });
      const timer = setTimeout(() => socket.destroy(new TailscaleError('timeout', 'Timed out connecting to tailnet peer')), timeoutMs);
      const onError = (error: Error): void => {
        clearTimeout(timer);
        socket.off('connect', onConnect);
        reject(error);
      };
      const onConnect = (): void => {
        clearTimeout(timer);
        socket.off('error', onError);
        resolve(socket);
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
  }

  private async connectSocks5(proxyPort: number, host: string, port: number, timeoutMs: number): Promise<net.Socket> {
    const socket = net.createConnection({ host: '127.0.0.1', port: proxyPort });
    try {
      await this.waitForConnect(socket, timeoutMs);
      socket.setTimeout(timeoutMs, () => socket.destroy(new TailscaleError('timeout', 'Timed out connecting through the Tailscale SOCKS5 proxy')));
      await this.write(socket, Buffer.from([5, 1, 0]));
      const method = await this.readExactly(socket, 2);
      if (method[0] !== 5 || method[1] !== 0) throw new TailscaleError('peer_unreachable', 'Tailscale SOCKS5 proxy rejected an unauthenticated connection');
      await this.write(socket, this.connectRequest(host, port));
      const response = await this.readExactly(socket, 4);
      if (response[0] !== 5 || response[1] !== 0) throw new TailscaleError('peer_unreachable', `Tailscale SOCKS5 proxy could not reach ${ host }:${ port }`);
      await this.readSocksAddress(socket, response[3]);
      socket.setTimeout(0);
      socket.resume();
      return socket;
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  private waitForConnect(socket: net.Socket, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new TailscaleError('timeout', 'Timed out opening the Tailscale SOCKS5 proxy')), timeoutMs);
      const onError = (error: Error): void => {
        clearTimeout(timer);
        socket.off('connect', onConnect);
        reject(error);
      };
      const onConnect = (): void => {
        clearTimeout(timer);
        socket.off('error', onError);
        resolve();
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
    });
  }

  private write(socket: net.Socket, value: Buffer): Promise<void> {
    return new Promise((resolve, reject) => {
      socket.write(value, error => error ? reject(error) : resolve());
    });
  }

  private readExactly(socket: net.Socket, size: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      let buffer = Buffer.alloc(0);
      const onReadable = (): void => {
        let chunk: Buffer | null;
        while ((chunk = socket.read(size - buffer.length) as Buffer | null) !== null) {
          buffer = Buffer.concat([buffer, chunk]);
          if (buffer.length < size) continue;
          cleanup();
          resolve(buffer);
          return;
        }
      };
      const onError = (error: Error): void => { cleanup(); reject(error) };
      const onEnd = (): void => {
        cleanup();
        reject(new TailscaleError('peer_unreachable', 'Tailscale SOCKS5 proxy closed before its reply was complete'));
      };
      const cleanup = (): void => {
        socket.off('readable', onReadable);
        socket.off('error', onError);
        socket.off('end', onEnd);
      };
      socket.pause();
      socket.on('readable', onReadable);
      socket.once('error', onError);
      socket.once('end', onEnd);
      onReadable();
    });
  }

  private connectRequest(host: string, port: number): Buffer {
    const addressType = net.isIP(host);
    let address: Buffer;
    let type: number;
    if (addressType === 4) {
      type = 1;
      address = Buffer.from(host.split('.').map(value => Number(value)));
    } else if (addressType === 6) {
      type = 4;
      address = this.ipv6Bytes(host);
    } else {
      const domain = Buffer.from(host, 'utf8');
      if (domain.length > 255) throw new TailscaleError('peer_unreachable', 'Tailnet DNS name is too long');
      type = 3;
      address = Buffer.concat([Buffer.from([domain.length]), domain]);
    }
    const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
    return Buffer.concat([Buffer.from([5, 1, 0, type]), address, portBytes]);
  }

  private ipv6Bytes(host: string): Buffer {
    const halves = host.toLowerCase().split('::');
    const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
    const right = halves[1] ? halves[1].split(':').filter(Boolean) : [];
    const expandIpv4 = (values: string[]): string[] => {
      if (!values.length || !values[values.length - 1].includes('.')) return values;
      const parts = values.pop()!.split('.').map(Number);
      return [...values, ((parts[0] << 8) | parts[1]).toString(16), ((parts[2] << 8) | parts[3]).toString(16)];
    };
    const fullLeft = expandIpv4(left);
    const fullRight = expandIpv4(right);
    const groups = halves.length === 2 ? [...fullLeft, ...Array(8 - fullLeft.length - fullRight.length).fill('0'), ...fullRight] : fullLeft;
    if (groups.length !== 8) throw new TailscaleError('peer_unreachable', 'Invalid IPv6 tailnet address');
    return Buffer.from(groups.flatMap(group => {
      const value = Number.parseInt(group || '0', 16);
      return [(value >> 8) & 0xff, value & 0xff];
    }));
  }

  private async readSocksAddress(socket: net.Socket, addressType: number): Promise<void> {
    if (addressType === 1) await this.readExactly(socket, 4 + 2);
    else if (addressType === 4) await this.readExactly(socket, 16 + 2);
    else if (addressType === 3) {
      const length = await this.readExactly(socket, 1);
      await this.readExactly(socket, length[0] + 2);
    } else throw new TailscaleError('peer_unreachable', 'Tailscale SOCKS5 proxy returned an invalid address');
  }

  private isTailnetHost(host: string): boolean {
    const normalized = host.toLowerCase().replace(/\.$/, '');
    if (normalized.endsWith('.ts.net')) return true;
    const configuredDomain = (process.env.SULLA_NET_DNS_DOMAIN || 'n.sulladesktop.com').toLowerCase().replace(/^\.+|\.+$/g, '');
    if (configuredDomain && normalized.endsWith(`.${ configuredDomain }`)) {
      const prefix = normalized.slice(0, -(configuredDomain.length + 1));
      const labels = prefix.split('.');
      if (labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return true;
    }
    if (net.isIP(normalized) !== 4) return false;
    const [first, second] = normalized.split('.').map(Number);
    return first === 100 && second >= 64 && second <= 127;
  }

  private parseTailnetUrl(urlValue: string): URL {
    let url: URL;
    try { url = new URL(urlValue) } catch (error) {
      throw new TailscaleError('peer_unreachable', 'A valid tailnet peer URL is required', { cause: error });
    }
    if (!['http:', 'https:'].includes(url.protocol.toLowerCase()) || !this.isTailnetHost(url.hostname)) {
      throw new TailscaleError('peer_unreachable', 'A tailnet peer URL is required');
    }
    return url;
  }
}

/** HTTP agent that opens each Node request through the current Tailscale route. */
class TailnetHttpAgent extends http.Agent {
  constructor(private readonly dialer: TailnetDialer) { super({ keepAlive: false }) }

  override createConnection(...args: Parameters<AgentCreateConnection>): ReturnType<AgentCreateConnection> {
    const [options, rawCallback] = args;
    const callback = rawCallback as unknown as AgentConnectionCallback | undefined;
    const host = String(options.hostname ?? options.host ?? '');
    const port = Number(options.port ?? 80);
    void this.dialer.dial(host, port).then(socket => callback?.(null, socket), error => callback?.(error instanceof Error ? error : new Error(String(error))));
    return undefined as unknown as ReturnType<AgentCreateConnection>;
  }
}

/** HTTPS agent that wraps the proxy-created TCP socket in a normal verified TLS session. */
class TailnetHttpsAgent extends https.Agent {
  constructor(private readonly dialer: TailnetDialer) { super({ keepAlive: false }) }

  override createConnection(...args: Parameters<AgentCreateConnection>): ReturnType<AgentCreateConnection> {
    const [options, rawCallback] = args;
    const callback = rawCallback as unknown as AgentConnectionCallback | undefined;
    const requestedServername = (options as { servername?: unknown }).servername;
    const host = String(options.hostname ?? options.host ?? '');
    const port = Number(options.port ?? 443);
    void this.dialer.dial(host, port).then(rawSocket => {
      const socket = tls.connect({
        host,
        port,
        servername: typeof requestedServername === 'string' ? requestedServername : host,
        rejectUnauthorized: true,
        socket: rawSocket,
      });
      const onError = (error: Error): void => {
        socket.off('secureConnect', onSecureConnect);
        callback?.(error);
      };
      const onSecureConnect = (): void => {
        socket.off('error', onError);
        callback?.(null, socket);
      };
      socket.once('secureConnect', onSecureConnect);
      socket.once('error', onError);
    }, error => callback?.(error instanceof Error ? error : new Error(String(error))));
    return undefined as unknown as ReturnType<AgentCreateConnection>;
  }
}

