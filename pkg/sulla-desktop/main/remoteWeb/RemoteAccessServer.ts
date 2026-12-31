// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import http from 'node:http';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import path from 'node:path';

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
  networkDnsDomain?:  string;
  onClientsChanged?:  (count: number) => void;
}

const DEFAULT_SULLA_NETWORK_DNS_DOMAIN = 'n.sulladesktop.com';

/**
 * Loopback-only HTTP + WebSocket server (127.0.0.1) serving the installable
 * mobile PWA and authenticated chat/tab APIs for Tailscale Serve.
 */
export class RemoteAccessServer {
  private readonly app: Express;
  private readonly wss = new WebSocketServer({ noServer: true });
  private readonly clients = new Set<ConnectedClient>();
  private readonly cloudDeviceInfo = new RemoteCloudDeviceInfoService();
  private server: http.Server | null = null;
  private listeningPort: number | null = null;
  private unsubTabs: (() => void) | null = null;
  private unsubChat: (() => void) | null = null;
  private activityTimer: ReturnType<typeof setInterval> | null = null;
  private lastTabsBroadcastKey = '';
  private readonly networkDnsDomain: string;

  constructor(private readonly options: RemoteAccessServerOptions) {
    this.networkDnsDomain = this.normalizeNetworkDnsDomain(
      options.networkDnsDomain ?? process.env.SULLA_NET_DNS_DOMAIN ?? DEFAULT_SULLA_NETWORK_DNS_DOMAIN,
    );
    this.app = express();
    this.setupMiddleware();
    new RemoteAccessRoutes({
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
    }).mount(this.app);
    this.setupStaticPwa();
  }

  isRunning(): boolean {
    return this.server !== null && this.listeningPort !== null;
  }

  getPort(): number | null {
    return this.listeningPort;
  }

  getConnectedClientCount(): number {
    return this.clients.size;
  }

  async start(port: number): Promise<number> {
    if (this.server && this.listeningPort === port) return port;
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
      server.listen(port, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    const resolvedPort = typeof addr === 'object' && addr ? addr.port : port;
    this.server = server;
    this.listeningPort = resolvedPort;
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
    const host = String(req.headers.host ?? '').trim().toLowerCase();
    return proto === 'https' || this.isSullaNetworkHost(host);
  }

  private normalizeNetworkDnsDomain(domain: string): string {
    return domain.trim().toLowerCase().replace(/^\.+|\.+$/g, '') || DEFAULT_SULLA_NETWORK_DNS_DOMAIN;
  }

  private isSullaNetworkHost(host: string): boolean {
    if (!host) return false;
    try {
      const parsed = new URL(`https://${ host }`);
      if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) return false;
      const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
      const suffix = `.${ this.networkDnsDomain }`;
      if (!hostname.endsWith(suffix)) return false;
      const labels = hostname.slice(0, -suffix.length).split('.');
      return labels.length === 2 && labels.every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    } catch {
      return false;
    }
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
