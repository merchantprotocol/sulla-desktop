// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import net from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';
import os from 'node:os';

import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import { WebSocket, WebSocketServer } from 'ws';

import type { TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

import type { RemoteAccessAuth } from './RemoteAccessAuth';
import { RemoteAccessRoutes } from './RemoteAccessRoutes';
import type { RemoteHeartbeatController } from './RemoteHeartbeatAdapter';
import type { RemoteChatBridge } from './RemoteChatBridge';
import type { RemoteTabRegistry } from './RemoteTabRegistry';
import { RemoteCloudDeviceInfoService } from './RemoteCloudDeviceInfoService';

/**
 * Strict CSP for the PWA. Scripts load only from this origin (no inline script);
 * 'unsafe-inline' is allowed for styles only, because the views use style="" attributes.
 */
export const REMOTE_PWA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self' wss:",
  "object-src 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join('; ');

interface ConnectedClient {
  socket:    WebSocket;
  sessionId: string;
}

export interface RemoteAccessServerOptions {
  auth:               RemoteAccessAuth;
  tabs:               RemoteTabRegistry;
  chat:               RemoteChatBridge;
  heartbeat?:         RemoteHeartbeatController;
  staticDir:          string;
  getTailscaleStatus: () => TailscaleStatusSnapshot;
  getAppVersion:      () => string;
  onClientsChanged?:  (count: number) => void;
}

export type RemoteAccessMacLinkUpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void;

/**
 * HTTP + WebSocket server for the loopback PWA. Mac pairing uses a separate,
 * restricted LAN listener so it never widens this server's bind address.
 */
export class RemoteAccessServer {
  private readonly app: Express;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<ConnectedClient>();
  private readonly cloudDeviceInfo = new RemoteCloudDeviceInfoService();
  private server: http.Server | null = null;
  private macPairingServer: http.Server | null = null;
  private readonly macPairingServers: http.Server[] = [];
  private macPairingBoundHosts: string[] = [];
  private macPairingApp: Express | null = null;
  private readonly macPairingUpgradeSockets = new Map<http.Server, Set<Duplex>>();
  private macPairingPort: number | null = null;
  private macPairingIncludesTailnetInterfaces: boolean | null = null;
  private readonly routes: RemoteAccessRoutes;
  /** Upgrade handler installed only on macPairingServers, never the PWA server. */
  private macPairingLinkUpgradeHandler: RemoteAccessMacLinkUpgradeHandler | null = null;
  private listeningPort: number | null = null;
  private listeningHost: string | null = null;
  private unsubTabs: (() => void) | null = null;
  private unsubChat: (() => void) | null = null;
  private activityTimer: ReturnType<typeof setInterval> | null = null;
  private lastTabsBroadcastKey = '';

  constructor(private readonly options: RemoteAccessServerOptions) {
    this.app = express();
    this.setupMiddleware();
    this.routes = new RemoteAccessRoutes({
      auth:               options.auth,
      tabs:               options.tabs,
      chat:               options.chat,
      heartbeat:          options.heartbeat,
      getTailscaleStatus: options.getTailscaleStatus,
      getAppVersion:      options.getAppVersion,
      isSecureRequest:    req => this.isSecureRequest(req),
      disconnectSession:  sessionId => this.disconnectSession(sessionId),
      notifyTabsChanged:  () => { void this.broadcastTabs(); },
      getCloudDeviceInfo: () => this.cloudDeviceInfo.get(),
    });
    this.routes.mount(this.app);
    this.setupStaticPwa();
  }

  isRunning(): boolean {
    return this.server !== null && this.listeningPort !== null;
  }

  getPort(): number | null {
    return this.listeningPort;
  }

  async startMacPairingListener(port: number, includeTailnetInterfaces = true): Promise<number> {
    if (this.macPairingServer && this.macPairingPort !== null && this.macPairingIncludesTailnetInterfaces === includeTailnetInterfaces) return this.macPairingPort;
    if (this.macPairingServer) await this.stopMacPairingListener();
    const tailnetHosts = this.selectTailnetHosts(includeTailnetInterfaces);
    const app = express();
    app.disable('x-powered-by');
    app.use((req: Request, res: Response, next: NextFunction) => {
      if (!this.isAllowedLanHost(req.headers.host, port)) {
        res.status(403).json({ ok: false, error: 'Invalid LAN Host header.' });
        return;
      }
      next();
    });
    app.use(express.json({ limit: '256kb' }));
    this.routes.mountMacPairingRoutes(app);
    app.use((_req: Request, res: Response) => { res.status(404).json({ ok: false, error: 'Not found' }); });
    this.macPairingApp = app;

    const hosts = ['127.0.0.1', ...tailnetHosts];
    const listening: http.Server[] = [];
    const boundHosts: string[] = [];
    for (const host of hosts) {
      const listener = this.createMacPairingHostListener(app, port);
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject);
          listener.listen(port, host, () => {
            listener.removeListener('error', reject);
            resolve();
          });
        });
        listening.push(listener);
        boundHosts.push(host);
      } catch {
        this.macPairingUpgradeSockets.delete(listener);
        await new Promise<void>(resolve => listener.close(() => resolve()));
      }
    }
    if (listening.length === 0) throw new Error('Could not bind the Mac pairing listener to a LAN or Tailscale interface.');
    const address = listening[0].address();
    this.macPairingServers.push(...listening);
    this.macPairingServer = listening[0];
    this.macPairingBoundHosts = boundHosts;
    this.macPairingPort = typeof address === 'object' && address ? address.port : port;
    this.macPairingIncludesTailnetInterfaces = includeTailnetInterfaces;
    return this.macPairingPort;
  }

  getMacPairingAddresses(): string[] {
    if (this.macPairingPort === null) return [];
    return this.macPairingBoundHosts
      .filter(host => this.isPrivateLanAddress(host))
      .map(host => `http://${net.isIP(host) === 6 ? `[${host}]` : host}:${this.macPairingPort}`);
  }

  /** Bind LAN-only sockets while retaining loopback for the embedded-node forward. */
  async startMacPairingLanInterfaces(port: number, includeTailnetInterfaces = false): Promise<void> {
    if (!this.macPairingApp || this.macPairingPort === null) {
      await this.startMacPairingListener(port, includeTailnetInterfaces);
    }
    if (this.macPairingPort !== port || this.macPairingIncludesTailnetInterfaces !== includeTailnetInterfaces) {
      await this.stopMacPairingListener();
      await this.startMacPairingListener(port, includeTailnetInterfaces);
    }
    const active = new Set(this.macPairingBoundHosts);
    for (const host of this.selectLanHosts()) {
      if (active.has(host)) continue;
      const listener = this.createMacPairingHostListener(this.macPairingApp, port);
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject);
          listener.listen(port, host, () => { listener.removeListener('error', reject); resolve() });
        });
        this.macPairingServers.push(listener);
        this.macPairingBoundHosts.push(host);
      } catch {
        this.macPairingUpgradeSockets.delete(listener);
        await new Promise<void>(resolve => listener.close(() => resolve()));
      }
    }
  }

  /** Close LAN sockets only; loopback and tailnet listeners stay available. */
  async stopMacPairingLanInterfaces(): Promise<void> {
    const closing: http.Server[] = [];
    for (let index = this.macPairingBoundHosts.length - 1; index >= 0; index--) {
      if (!this.isPrivateLanAddress(this.macPairingBoundHosts[index])) continue;
      const [server] = this.macPairingServers.splice(index, 1);
      this.macPairingBoundHosts.splice(index, 1);
      if (server) closing.push(server);
    }
    this.macPairingServer = this.macPairingServers[0] ?? null;
    await Promise.all(closing.map(server => this.closeMacPairingHostListener(server)));
  }

  async stopMacPairingListener(): Promise<void> {
    const servers = this.macPairingServers.splice(0);
    this.macPairingServer = null;
    this.macPairingPort = null;
    this.macPairingBoundHosts = [];
    this.macPairingApp = null;
    this.macPairingIncludesTailnetInterfaces = null;
    if (!servers.length) return;
    await Promise.all(servers.map(server => this.closeMacPairingHostListener(server)));
  }

  getConnectedClientCount(): number {
    return this.clients.size;
  }

  setMacLinkUpgradeHandler(handler: RemoteAccessMacLinkUpgradeHandler | null): void {
    this.macPairingLinkUpgradeHandler = handler;
  }

  async start(port: number, host = '127.0.0.1'): Promise<number> {
    if (this.server && this.listeningPort === port && this.listeningHost === host) return port;
    if (this.server) await this.stop();

    this.options.chat.ensureStarted();
    this.unsubTabs = this.options.tabs.onChange(() => { void this.broadcastTabs(); });
    this.unsubChat = this.options.chat.onEvent((event) => {
      this.broadcast(event);
      if (event.type === 'chat.done' || event.type === 'chat.error' || event.type === 'chat.message' || event.type === 'decision.pending' || event.type === 'decision.resolved') {
        void this.broadcastTabs();
      }
    });
    this.activityTimer = setInterval(() => {
      if (this.clients.size > 0) void this.broadcastTabs();
    }, 3_000);
    this.activityTimer.unref?.();

    const server = http.createServer(this.app);
    server.on('upgrade', (req, socket, head) => this.handleUpgrade(req, socket, head));

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
    this.server = server;
    this.listeningPort = resolvedPort;
    this.listeningHost = host;
    return resolvedPort;
  }

  async stop(): Promise<void> {
    this.unsubTabs?.();
    this.unsubTabs = null;
    this.unsubChat?.();
    this.unsubChat = null;
    if (this.activityTimer) {
      clearInterval(this.activityTimer);
      this.activityTimer = null;
    }
    this.lastTabsBroadcastKey = '';

    for (const client of [...this.clients]) {
      try { client.socket.close(1001, 'Server stopping'); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.options.onClientsChanged?.(0);

    const server = this.server;
    this.server = null;
    this.listeningPort = null;
    this.listeningHost = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    });
  }

  disconnectSession(sessionId: string): void {
    let changed = false;
    for (const client of [...this.clients]) {
      if (client.sessionId !== sessionId) continue;
      changed = true;
      this.clients.delete(client);
      try { client.socket.close(4001, 'Session revoked'); } catch { /* ignore */ }
    }
    if (changed) this.options.onClientsChanged?.(this.clients.size);
  }

  disconnectAllSessions(): void {
    if (!this.clients.size) return;
    for (const client of [...this.clients]) {
      try { client.socket.close(4001, 'All sessions revoked'); } catch { /* ignore */ }
    }
    this.clients.clear();
    this.options.onClientsChanged?.(0);
  }

  private setupMiddleware(): void {
    this.app.disable('x-powered-by');
    this.app.use((req: Request, res: Response, next: NextFunction) => {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('Content-Security-Policy', REMOTE_PWA_CSP);
      res.setHeader('X-Frame-Options', 'DENY');
      const isApi = req.path.startsWith('/api/');
      if (isApi) res.setHeader('Cache-Control', 'no-store');
      const isMacPairingRequest = (req.method === 'GET' && req.path === '/api/remote/v1/mac-pair/challenge')
        || (req.method === 'POST' && (req.path === '/api/remote/v1/mac-pair' || req.path === '/api/remote/v1/mac-unpair'))
        || (req.method === 'GET' && req.path === '/api/remote/v1/mac-access/challenge')
        || (req.method === 'POST' && (req.path === '/api/remote/v1/mac-access/request' || req.path === '/api/remote/v1/mac-access/status'));
      // The separate LAN listener performs its own exact Host check; these machine routes on this
      // loopback listener are code/nonce-gated or device-key-signed and have no PWA session.
      if (isMacPairingRequest) { next(); return }
      // State-changing API calls must prove they come from the PWA's own origin.
      const method = req.method.toUpperCase();
      const hostCheck = this.options.auth.verifyHostAndOrigin(req.headers, {
        requireOrigin: isApi && method !== 'GET' && method !== 'HEAD',
      });
      if (!hostCheck.ok) {
        res.status(403).json({ ok: false, error: hostCheck.reason ?? 'Forbidden host' });
        return;
      }
      next();
    });
    // Parse bodies only after the Host/Origin gate has accepted the request.
    this.app.use(express.json({ limit: '2mb' }));
  }

  private isSecureRequest(req: Request | IncomingMessage): boolean {
    const proto = String(req.headers['x-forwarded-proto'] ?? '').toLowerCase();
    const host = String(req.headers.host ?? '').toLowerCase();
    return proto === 'https' || host.includes('.ts.net');
  }

  private setupStaticPwa(): void {
    this.app.use(express.static(this.options.staticDir, {
      index:      'index.html',
      etag:       true,
      maxAge:     0,
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('sw.js') || filePath.endsWith('index.html') || filePath.endsWith('.js') || filePath.endsWith('.css')) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      },
    }));
    this.app.get(/^(?!\/api\/|\/ws\/).*/, (_req: Request, res: Response) => {
      res.sendFile(path.join(this.options.staticDir, 'index.html'));
    });
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const pathname = (req.url ?? '').split('?')[0];
    if (pathname === '/api/remote/v1/link') {
      // This listener is loopback-only and is never a MacLink endpoint.
      socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    if (pathname !== '/ws/remote/v1') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }

    // Browsers always send Origin on WebSocket upgrades; WebSockets skip CORS, so
    // an exact Origin match is what stops cross-site WebSocket hijacking.
    const originCheck = this.options.auth.verifyHostAndOrigin(req.headers, { requireOrigin: true });
    if (!originCheck.ok) {
      socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
      socket.destroy();
      return;
    }

    const verification = this.options.auth.verifyRequest(req.headers, { requireOrigin: true });
    if (!verification.ok || !verification.session) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    const sessionId = verification.session.sessionId;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const client: ConnectedClient = { socket: ws, sessionId };
      this.clients.add(client);
      this.options.onClientsChanged?.(this.clients.size);

      void Promise.all([
        this.options.chat.enrichTabs(this.options.tabs.listTabs(this.options.chat.getRunningThreadIds())),
        this.options.chat.listPendingDecisions(),
      ]).then(([tabs, decisions]) => {
        this.sendTo(ws, {
          type:        'hello',
          activeTabId: this.options.tabs.getActiveTabId(),
          tabs,
          decisions,
          serverTime:  Date.now(),
        });
      }).catch(() => undefined);

      ws.on('message', (raw) => {
        try {
          const parsed = JSON.parse(String(raw));
          if (parsed?.type === 'ping') {
            this.sendTo(ws, { type: 'pong', id: parsed.id ?? null, serverTime: Date.now() });
          }
        } catch { /* ignore malformed frames */ }
      });

      ws.on('close', () => {
        this.clients.delete(client);
        this.options.onClientsChanged?.(this.clients.size);
      });
    });
  }

  private createMacPairingHostListener(app: Express, port: number): http.Server {
    const listener = http.createServer(app);
    const upgradedSockets = new Set<Duplex>();
    this.macPairingUpgradeSockets.set(listener, upgradedSockets);
    listener.on('upgrade', (req, socket, head) => {
      if (!this.isAllowedLanHost(req.headers.host, port)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
        socket.destroy();
        return;
      }
      const pathname = (req.url ?? '').split('?')[0];
      if (pathname !== '/api/remote/v1/link') {
        socket.write('HTTP/1.1 404 Not Found\r\n');
        socket.destroy();
        return;
      }
      const handler = this.macPairingLinkUpgradeHandler;
      if (!handler) {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      upgradedSockets.add(socket);
      socket.once('close', () => upgradedSockets.delete(socket));
      handler(req, socket, head);
    });
    return listener;
  }

  private closeMacPairingHostListener(server: http.Server): Promise<void> {
    const sockets = this.macPairingUpgradeSockets.get(server);
    this.macPairingUpgradeSockets.delete(server);
    for (const socket of sockets ?? []) socket.destroy();
    return new Promise<void>(resolve => {
      server.close(() => resolve());
      (server as any).closeAllConnections?.();
    });
  }

  private selectLanHosts(): string[] {
    const addresses = new Set<string>();
    for (const values of Object.values(os.networkInterfaces())) {
      for (const value of values ?? []) {
        if (value.internal) continue;
        if (value.family === 'IPv6' || value.family === 6) {
          const address = value.address.toLowerCase();
          if (/^(?:fc|fd)/.test(address) && !address.startsWith('fd7a:115c:a1e0:')) addresses.add(address);
          continue;
        }
        if (value.family !== 'IPv4' && value.family !== 4) continue;
        const octets = value.address.split('.').map(Number);
        const privateAddress = octets.length === 4 && (octets[0] === 10
          || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31)
          || (octets[0] === 192 && octets[1] === 168));
        if (privateAddress) addresses.add(value.address);
      }
    }
    return [...addresses].sort();
  }

  private selectTailnetHosts(includeTailnetInterfaces: boolean): string[] {
    if (!includeTailnetInterfaces) return [];
    const addresses = new Set<string>();
    for (const values of Object.values(os.networkInterfaces())) {
      for (const value of values ?? []) {
        if (value.internal) continue;
        if ((value.family === 'IPv6' || value.family === 6) && value.address.toLowerCase().startsWith('fd7a:115c:a1e0:')) {
          addresses.add(value.address);
          continue;
        }
        if (value.family !== 'IPv4' && value.family !== 4) continue;
        const octets = value.address.split('.').map(Number);
        if (octets.length === 4 && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) addresses.add(value.address);
      }
    }
    return [...addresses].sort();
  }

  private isPrivateLanAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
    if (net.isIP(normalized) === 6) return /^(?:fc|fd)/.test(normalized) && !normalized.startsWith('fd7a:115c:a1e0:');
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) &&
      (octets[0] === 10 || (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) || (octets[0] === 192 && octets[1] === 168));
  }

  private isTailnetAddress(address: string): boolean {
    const normalized = address.trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/, '');
    if (normalized.startsWith('fd7a:115c:a1e0:')) return true;
    const octets = normalized.split('.').map(Number);
    return octets.length === 4 && octets.every(value => Number.isInteger(value) && value >= 0 && value <= 255) &&
      octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127;
  }

  private isAllowedLanHost(header: string | undefined, port: number): boolean {
    if (!header || header.includes('@') || /[\s/\\]/.test(header)) return false;
    let host: string;
    let hostPort: number | null = null;
    try {
      const parsed = new URL(`http://${header}`);
      host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
      hostPort = parsed.port ? Number(parsed.port) : null;
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
    } catch { return false }
    if (hostPort !== null && hostPort !== port) return false;
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
    if (this.isTailnetAddress(host)) return true;
    const localName = os.hostname().trim().toLowerCase().replace(/\.$/, '');
    if (host === localName || host === `${localName}.local`) return true;
    return this.selectLanHosts().includes(host);
  }

  private async broadcastTabs(): Promise<void> {
    if (this.clients.size === 0) return;
    const activeTabId = this.options.tabs.getActiveTabId();
    const tabs = await this.options.chat.enrichTabs(this.options.tabs.listTabs(this.options.chat.getRunningThreadIds()));
    const key = JSON.stringify({ activeTabId, tabs });
    if (key === this.lastTabsBroadcastKey) return;
    this.lastTabsBroadcastKey = key;
    this.broadcast({ type: 'tabs.updated', activeTabId, tabs });
  }

  private broadcast(payload: unknown): void {
    const text = JSON.stringify(payload);
    for (const client of this.clients) {
      if (client.socket.readyState === WebSocket.OPEN) {
        try { client.socket.send(text); } catch { /* ignore */ }
      }
    }
  }

  private sendTo(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try { ws.send(JSON.stringify(payload)); } catch { /* ignore */ }
  }
}
