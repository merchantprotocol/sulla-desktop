// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'node:os';

import type { Express, NextFunction, Request, Response } from 'express';

import type { RemoteCloudDeviceInfo, RemoteDiagnosticsReport, TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

import type { AuthVerificationResult, RemoteAccessAuth } from './RemoteAccessAuth';
import type { RemoteHeartbeatController } from './RemoteHeartbeatAdapter';
import type { RemoteChatBridge } from './RemoteChatBridge';
import type { RemoteTabRegistry } from './RemoteTabRegistry';
import { MacLinkServices } from '../macLink/pairing/MacLinkServices';
import { RemoteIdempotencyStore } from './RemoteIdempotencyStore';

interface RemoteHttpResult {
  status: number;
  body:   unknown;
}

export type AuthenticatedRequest = Request & { remoteAuth?: AuthVerificationResult };

export interface RemoteAccessRoutesDeps {
  auth:               RemoteAccessAuth;
  tabs:               RemoteTabRegistry;
  chat:               RemoteChatBridge;
  heartbeat?:         RemoteHeartbeatController;
  getTailscaleStatus: () => TailscaleStatusSnapshot;
  getAppVersion:      () => string;
  isSecureRequest:    (req: Request) => boolean;
  disconnectSession:  (sessionId: string) => void;
  notifyTabsChanged?: () => void;
  getCloudDeviceInfo: () => Promise<RemoteCloudDeviceInfo>;
}

/**
 * Mounts REST endpoints for `/api/remote/v1/*`: public health/auth status,
 * pairing, 4-point Tailscale diagnostics, open chat tabs, messages, and approvals.
 */
export class RemoteAccessRoutes {
  private readonly macPairRateBuckets = new Map<string, { startedAt: number; count: number }>();
  private readonly macAccessRateBuckets = new Map<string, { startedAt: number; count: number }>();

  constructor(
    private readonly deps: RemoteAccessRoutesDeps,
    private readonly idempotency = new RemoteIdempotencyStore(),
  ) {}

  mount(app: Express): void {
    this.mountMacPairingRoutes(app);
    const requireAuth = (req: AuthenticatedRequest, res: Response, next: NextFunction): void => {
      const verification = this.deps.auth.verifyRequest(req.headers);
      if (!verification.ok) {
        res.status(401).json({ ok: false, error: verification.reason ?? 'Unauthorized' });
        return;
      }
      req.remoteAuth = verification;
      next();
    };

    app.get('/api/remote/v1/health', (req: Request, res: Response) => {
      res.json({
        ok:          true,
        service:     'sulla-remote-web',
        desktopHost: os.hostname(),
        appVersion:  this.deps.getAppVersion(),
        tailscale:   this.tailscaleSummary(req),
      });
    });

    app.get('/api/remote/v1/auth/status', (req: Request, res: Response) => {
      const verification = this.deps.auth.verifyRequest(req.headers);
      res.json({
        authenticated: verification.ok,
        session:       verification.session ?? null,
        reason:        verification.ok ? null : verification.reason ?? null,
        desktopHost:   os.hostname(),
        appVersion:    this.deps.getAppVersion(),
        tailscale:     this.tailscaleSummary(req),
      });
    });

    app.post('/api/remote/v1/auth/pair', async(req: Request, res: Response) => {
      const token = typeof req.body?.token === 'string' ? req.body.token : '';
      const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : 'Mobile Device';
      const result = await this.deps.auth.pairDevice(token, deviceName, req.headers);
      if (!result.ok) {
        res.status(result.status).json({ ok: false, error: result.reason });
        return;
      }
      res.setHeader('Set-Cookie', this.deps.auth.buildSetCookieHeader(result.cookieValue, this.deps.isSecureRequest(req)));
      res.json({ ok: true, session: result.session });
    });

    /* Mac pairing routes are mounted above for both the loopback PWA listener and the restricted LAN listener. */
    app.post('/api/remote/v1/auth/logout', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const sessionId = req.remoteAuth?.session?.sessionId;
      if (sessionId) {
        await this.deps.auth.revokeSession(sessionId);
        this.deps.disconnectSession(sessionId);
      }
      res.setHeader('Set-Cookie', this.deps.auth.buildClearCookieHeader(this.deps.isSecureRequest(req)));
      res.json({ ok: true });
    });

    app.patch('/api/remote/v1/auth/device', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const sessionId = req.remoteAuth?.session?.sessionId;
      const deviceName = typeof req.body?.deviceName === 'string' ? req.body.deviceName : '';
      if (!sessionId || !deviceName.trim()) {
        res.status(400).json({ ok: false, error: 'deviceName is required' });
        return;
      }
      const updated = await this.deps.auth.renameSession(sessionId, deviceName);
      res.json({ ok: true, session: updated });
    });

    app.get('/api/remote/v1/diagnostics', requireAuth, (req: AuthenticatedRequest, res: Response) => {
      const cfg = this.deps.auth.getConfig();
      const report: RemoteDiagnosticsReport = {
        ok:          true,
        checkedAt:   new Date().toISOString(),
        desktopHost: os.hostname(),
        appVersion:  this.deps.getAppVersion(),
        tailscale:   this.tailscaleSummary(req),
        session:     {
          authenticated: Boolean(req.remoteAuth?.ok),
          sessionId:     req.remoteAuth?.session?.sessionId ?? null,
          deviceName:    req.remoteAuth?.session?.deviceName ?? null,
        },
        runtime: {
          postgresReady:  this.deps.chat.isPostgresReady(),
          wsHubConnected: this.deps.chat.isWsHubConnected(),
          openChatTabs:   this.deps.tabs.listTabs().length,
          activeRuns:     this.deps.chat.getRunningThreadIds().size,
        },
        config: {
          requireTailscaleLogin: cfg.requireTailscaleLogin,
          defaultAgentId:        cfg.defaultAgentId,
        },
      };
      res.json(report);
    });

    app.get('/api/remote/v1/device', requireAuth, async(_req: AuthenticatedRequest, res: Response) => {
      res.json(await this.deps.getCloudDeviceInfo());
    });

    app.get('/api/remote/v1/config', requireAuth, (req: AuthenticatedRequest, res: Response) => {
      const cfg = this.deps.auth.getConfig();
      res.json({
        defaultAgentId:        cfg.defaultAgentId,
        requireTailscaleLogin: cfg.requireTailscaleLogin,
        httpsPort:             cfg.httpsPort,
        deviceName:            req.remoteAuth?.session?.deviceName ?? 'Mobile Device',
      });
    });

    app.patch('/api/remote/v1/config', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const patch: Record<string, unknown> = {};
      if (typeof req.body?.defaultAgentId === 'string' && req.body.defaultAgentId.trim()) {
        patch.defaultAgentId = req.body.defaultAgentId.trim();
      }
      const cfg = Object.keys(patch).length
        ? await this.deps.auth.updateConfig(patch)
        : this.deps.auth.getConfig();
      let session = req.remoteAuth?.session ?? null;
      if (typeof req.body?.deviceName === 'string' && req.body.deviceName.trim() && session?.sessionId) {
        session = await this.deps.auth.renameSession(session.sessionId, req.body.deviceName);
      }
      res.json({
        ok:                    true,
        defaultAgentId:        cfg.defaultAgentId,
        requireTailscaleLogin: cfg.requireTailscaleLogin,
        httpsPort:             cfg.httpsPort,
        deviceName:            session?.deviceName ?? 'Mobile Device',
      });
    });

    this.mountTabAndChatRoutes(app, requireAuth);
  }

  /** Sessionless S1 routes shared by the loopback PWA and the narrow LAN listener. */
  mountMacPairingRoutes(app: Express): void {
    app.get('/api/remote/v1/mac-pair/health', (_req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      res.json({ ok: true, service: 'sulla-mac-link' });
    });
    app.get('/api/remote/v1/mac-pair/challenge', (req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!this.allowMacPairRequest(req)) { res.status(429).json({ ok: false, reason: 'error', message: 'Too many pairing requests. Wait one minute and retry.' }); return; }
      const services = MacLinkServices.current();
      if (!services) { res.status(503).json({ ok: false, reason: 'error', message: 'Device pairing is not initialized on this device.' }); return; }
      res.once('finish', () => { void services.pairing.stopPairingListenerIfInactive() });
      const nonce = services.pairing.createPairingChallenge();
      if (!nonce) { res.status(410).json({ ok: false, reason: 'expired', message: 'This device is not accepting a pairing code right now.' }); return; }
      res.json({ ok: true, nonce });
    });

    app.post('/api/remote/v1/mac-pair', async(req: Request, res: Response) => {
      if (!this.allowMacPairRequest(req)) { res.status(429).json({ ok: false, reason: 'error', message: 'Too many pairing attempts. Wait one minute and retry.' }); return; }
      const services = MacLinkServices.current();
      if (!services) { res.status(503).json({ ok: false, reason: 'error', message: 'Device pairing is not initialized on this device.' }); return; }
      res.once('finish', () => { void services.pairing.stopPairingListenerIfInactive() });
      try {
        const result = await services.pairing.acceptIncomingPair(req.body, this.trustedMacPairingHeaders(req), this.macPairingSource(req), req.socket.remoteAddress ?? 'unknown-address');
        if (!result.ok) {
          const status = result.reason === 'bad-code' ? 401 : result.reason === 'expired' ? 410 : result.reason === 'locked' ? 429 : result.reason === 'different-login' ? 403 : result.reason === 'already-paired' ? 409 : 400;
          res.status(status).json(result);
          return;
        }
        res.json({ ok: true, ...result.peer });
      } catch (error) {
        res.status(500).json({ ok: false, reason: 'error', message: error instanceof Error ? error.message : 'Device pairing failed.' });
      }
    });

    app.post('/api/remote/v1/mac-unpair', async(req: Request, res: Response) => {
      if (!this.allowMacPairRequest(req)) { res.status(429).json({ ok: false, error: 'Too many requests' }); return; }
      const services = MacLinkServices.current();
      if (!services) { res.status(503).json({ ok: false, error: 'Device pairing is not initialized on this device.' }); return; }
      res.once('finish', () => { void services.pairing.stopPairingListenerIfInactive() });
      try {
        const accepted = await services.pairing.acceptUnpair(req.body, this.trustedMacPairingHeaders(req), req.socket.remoteAddress ?? 'unknown-address');
        res.status(accepted ? 200 : 403).json({ ok: accepted });
      } catch {
        res.status(403).json({ ok: false });
      }
    });

    app.get('/api/remote/v1/mac-access/challenge', async(req: Request, res: Response) => {
      res.setHeader('Cache-Control', 'no-store');
      if (!this.allowMacAccessRequest(req, 10)) { res.status(429).json({ ok: false, message: 'Too many device access challenges. Wait and retry.' }); return; }
      const access = MacLinkServices.current()?.access;
      if (!access) { res.status(503).json({ ok: false, message: 'Device access is not initialized on this device.' }); return; }
      const challenge = await access.challenge(req.socket.remoteAddress ?? 'unknown-address');
      if (!challenge) { res.status(429).json({ ok: false, message: 'Device access is unavailable from this network address.' }); return; }
      res.json({ ok: true, ...challenge });
    });

    app.post('/api/remote/v1/mac-access/request', async(req: Request, res: Response) => {
      if (!this.allowMacAccessRequest(req, 10)) { res.status(429).json({ ok: false, reason: 'rate-limited', message: 'Too many device access requests. Wait and retry.' }); return; }
      const access = MacLinkServices.current()?.access;
      if (!access) { res.status(503).json({ ok: false, reason: 'error', message: 'Device access is not initialized on this device.' }); return; }
      try {
        const result = await access.acceptRequest(req.body, req.socket.remoteAddress ?? 'unknown-address');
        const status = result.ok ? 200 : result.reason === 'rate-limited' ? 429 : result.reason === 'key-mismatch' ? 409 : result.reason === 'rejected' ? 403 : 400;
        res.status(status).json(result);
      } catch (error) {
        res.status(500).json({ ok: false, reason: 'error', message: error instanceof Error ? error.message : 'Device access request failed.' });
      }
    });

    app.post('/api/remote/v1/mac-access/status', async(req: Request, res: Response) => {
      if (!this.allowMacAccessRequest(req, 25)) { res.status(429).json({ ok: false, message: 'Too many device access status checks.' }); return; }
      const access = MacLinkServices.current()?.access;
      if (!access) { res.status(503).json({ ok: false, message: 'Device access is not initialized on this device.' }); return; }
      try {
        const result = await access.status(req.body, req.socket.remoteAddress ?? 'unknown-address');
        res.status(result.ok ? 200 : 403).json(result);
      } catch {
        res.status(403).json({ ok: false });
      }
    });
  }

  private mountTabAndChatRoutes(
    app: Express,
    requireAuth: (req: AuthenticatedRequest, res: Response, next: NextFunction) => void,
  ): void {
    app.get('/api/remote/v1/tabs', requireAuth, async(_req: Request, res: Response) => {
      const rawTabs = this.deps.tabs.listTabs(this.deps.chat.getRunningThreadIds());
      const tabs = await this.deps.chat.enrichTabs(rawTabs);
      res.json({
        activeTabId: this.deps.tabs.getActiveTabId(),
        tabs,
      });
    });

    app.post('/api/remote/v1/tabs/chat', requireAuth, async(req: Request, res: Response) => {
      const title = typeof req.body?.title === 'string' ? req.body.title : undefined;
      const agentId = typeof req.body?.agentId === 'string' ? req.body.agentId : this.deps.auth.getConfig().defaultAgentId;
      const result = await this.deps.tabs.openChatTab({ title, agentId });
      res.status(result.ok ? 201 : 202).json({
        ok:            result.ok,
        tabId:         result.tabId ?? null,
        threadId:      result.threadId ?? null,
        desktopSynced: result.ok,
        warning:       result.ok ? null : result.error ?? null,
      });
    });

    app.post('/api/remote/v1/tabs/:tabId/focus', requireAuth, async(req: Request, res: Response) => {
      const result = await this.deps.tabs.focusTab(String(req.params.tabId));
      res.status(result.ok ? 200 : 409).json(result);
    });

    app.delete('/api/remote/v1/tabs/:tabId', requireAuth, async(req: Request, res: Response) => {
      const result = await this.deps.tabs.closeTab(String(req.params.tabId));
      res.status(result.ok ? 200 : 409).json(result);
    });

    app.patch('/api/remote/v1/tabs/:tabId', requireAuth, async(req: Request, res: Response) => {
      const title = typeof req.body?.title === 'string' ? req.body.title.trim() : '';
      if (!title) { res.status(400).json({ ok: false, error: 'title is required' }); return; }
      const tabId = String(req.params.tabId);
      const result = await this.deps.tabs.renameTab(tabId, title);
      await this.deps.chat.renameThread(tabId, title).catch(() => undefined);
      res.status(result.ok ? 200 : 409).json(result);
    });

    app.get('/api/remote/v1/threads', requireAuth, async(req: Request, res: Response) => {
      const limit = Number(req.query.limit) || 40;
      res.json({ threads: await this.deps.chat.listRecentThreads(limit) });
    });

    app.get('/api/remote/v1/threads/:threadId/messages', requireAuth, async(req: Request, res: Response) => {
      const limit = Number(req.query.limit) || 400;
      res.json(await this.deps.chat.getThreadMessages(String(req.params.threadId), limit));
    });

    app.get('/api/remote/v1/threads/:threadId/heartbeat', requireAuth, async(req: Request, res: Response) => {
      if (!this.deps.heartbeat) { res.status(501).json({ ok: false, error: 'Heartbeat control unavailable' }); return; }
      const rawId = String(req.params.threadId || '').trim();
      const tab = this.deps.tabs.findByThreadId(rawId) ?? this.deps.tabs.findByTabId(rawId);
      const primary = tab?.backendThreadId || rawId;
      const fallbacks = [tab?.chatThreadId, tab?.tabId, rawId].filter((v): v is string => Boolean(v && v !== primary));
      try {
        const heartbeat = await this.deps.heartbeat.get(primary, fallbacks);
        res.json({ ok: true, heartbeat });
      } catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : 'Failed to load heartbeat' });
      }
    });

    app.put('/api/remote/v1/threads/:threadId/heartbeat', requireAuth, async(req: Request, res: Response) => {
      if (!this.deps.heartbeat) { res.status(501).json({ ok: false, error: 'Heartbeat control unavailable' }); return; }
      const rawId = String(req.params.threadId || '').trim();
      const tab = this.deps.tabs.findByThreadId(rawId) ?? this.deps.tabs.findByTabId(rawId);
      const primary = tab?.backendThreadId || rawId;
      const rawMins = req.body?.intervalMinutes;
      const intervalMinutes = rawMins === null || rawMins === undefined || rawMins === ''
        ? null
        : Number(rawMins);
      if (intervalMinutes !== null && (!Number.isFinite(intervalMinutes) || intervalMinutes < 0.1 || intervalMinutes > 1440)) {
        res.status(400).json({ ok: false, error: 'intervalMinutes must be null or between 0.1 and 1440' });
        return;
      }
      const message = typeof req.body?.message === 'string' ? req.body.message : undefined;
      const hasExpiry = Object.prototype.hasOwnProperty.call(req.body ?? {}, 'expiresAt');
      const expiresAt = req.body?.expiresAt === null ? null : (typeof req.body?.expiresAt === 'number' && Number.isFinite(req.body.expiresAt) ? req.body.expiresAt : undefined);
      try {
        const heartbeat = await this.deps.heartbeat.set(primary, {
          intervalMinutes,
          message,
          ...(hasExpiry ? { expiresAt: expiresAt ?? null } : {}),
        });
        this.deps.notifyTabsChanged?.();
        res.json({ ok: true, heartbeat });
      } catch (error) {
        res.status(500).json({ ok: false, error: error instanceof Error ? error.message : 'Failed to update heartbeat' });
      }
    });

    app.post('/api/remote/v1/threads/:threadId/messages', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const input = {
        threadId: String(req.params.threadId),
        content:  typeof req.body?.content === 'string' ? req.body.content : '',
        agentId:  typeof req.body?.agentId === 'string' ? req.body.agentId : undefined,
        inject:   Boolean(req.body?.inject),
      };
      await this.respondIdempotently(req, res, { operation: 'send', ...input }, async() => {
        try {
          const sent = await this.deps.chat.sendMessage(input);
          return { status: 202, body: { ok: true, runId: sent.messageId, ...sent } };
        } catch (error) {
          return { status: 400, body: { ok: false, error: error instanceof Error ? error.message : 'Failed to send message' } };
        }
      });
    });

    app.post('/api/remote/v1/threads/:threadId/stop', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const threadId = String(req.params.threadId);
      await this.respondIdempotently(req, res, { operation: 'stop', threadId }, async() => {
        try {
          this.deps.chat.stopRun(threadId);
          return { status: 200, body: { ok: true } };
        } catch (error) {
          return { status: 500, body: { ok: false, error: error instanceof Error ? error.message : 'Failed to stop run' } };
        }
      });
    });

    app.get('/api/remote/v1/agents', requireAuth, async(_req: Request, res: Response) => {
      res.json({ agents: await this.deps.chat.listAgents() });
    });

    app.get('/api/remote/v1/decisions', requireAuth, async(_req: Request, res: Response) => {
      res.json({ decisions: await this.deps.chat.listPendingDecisions() });
    });

    app.post('/api/remote/v1/decisions/:id/resolve', requireAuth, async(req: AuthenticatedRequest, res: Response) => {
      const action = req.body?.action;
      if (action !== 'approved' && action !== 'denied' && action !== 'answered' && action !== 'deferred') {
        res.status(400).json({ ok: false, error: 'action must be approved, denied, answered, or deferred' });
        return;
      }
      const input = {
        id:             String(req.params.id),
        conversationId: String(req.body?.conversationId ?? ''),
        action,
        answers:        Array.isArray(req.body?.answers) ? req.body.answers : undefined,
      } as const;
      await this.respondIdempotently(req, res, { operation: 'resolve', ...input }, async() => {
        const result = await this.deps.chat.resolveDecision(input);
        return { status: result.accepted ? 200 : 409, body: result };
      });
    });
  }

  private async respondIdempotently(
    req: AuthenticatedRequest,
    res: Response,
    request: Record<string, unknown>,
    action: () => Promise<RemoteHttpResult>,
  ): Promise<void> {
    const headerKey = req.header('Idempotency-Key');
    const bodyKey = typeof req.body?.clientRequestId === 'string' ? req.body.clientRequestId : undefined;
    const rawKey = headerKey ?? bodyKey;
    if (rawKey === undefined) {
      try {
        const result = await action();
        res.status(result.status).json(result.body);
      } catch {
        res.status(500).json({ ok: false, error: 'Remote action failed' });
      }
      return;
    }
    const key = rawKey.trim();
    if (!key || key.length > 200) {
      res.status(400).json({ ok: false, error: 'Idempotency-Key must contain 1–200 characters' });
      return;
    }
    const sessionId = req.remoteAuth?.session?.sessionId;
    if (!sessionId) {
      res.status(401).json({ ok: false, error: 'Paired session is required' });
      return;
    }

    try {
      const result = await this.idempotency.execute(sessionId, key, request, action);
      if (result.kind === 'conflict') {
        res.status(409).json({ ok: false, error: 'Idempotency key was already used with a different request' });
      } else if (result.kind === 'capacity') {
        res.status(503).json({ ok: false, error: 'Idempotency capacity is full; retry with the same key shortly' });
      } else {
        res.status(result.value.status).json(result.value.body);
      }
    } catch {
      res.status(500).json({ ok: false, error: 'Remote action failed' });
    }
  }

  private tailscaleSummary(req: Request) {
    const ts = this.deps.getTailscaleStatus();
    const loginCheck = this.deps.auth.verifyTailscaleLoginHeader(req.headers);
    return {
      viaHttps:     this.deps.isSecureRequest(req),
      dnsName:      ts.dnsName,
      tailnetName:  ts.tailnetName,
      servePort:    ts.servePort,
      callerLogin:  loginCheck.tailscaleLogin,
      loginMatched: loginCheck.ok,
    };
  }

  private allowMacPairRequest(req: Request): boolean {
    const login = this.deps.auth.getTailscaleLoginHeader(this.trustedMacPairingHeaders(req)) ?? 'missing-login';
    const address = req.socket.remoteAddress ?? 'unknown-address';
    const key = `${login}:${address}`;
    const now = Date.now();
    const existing = this.macPairRateBuckets.get(key);
    if (existing && now - existing.startedAt < 60_000) {
      if (existing.count >= 10) return false;
      existing.count++;
      return true;
    }
    if (this.macPairRateBuckets.size > 256) {
      for (const [bucketKey, bucket] of this.macPairRateBuckets) if (now - bucket.startedAt >= 60_000) this.macPairRateBuckets.delete(bucketKey);
    }
    this.macPairRateBuckets.set(key, { startedAt: now, count: 1 });
    return true;
  }

  private allowMacAccessRequest(req: Request, limit: number): boolean {
    const address = req.socket.remoteAddress ?? 'unknown-address';
    const now = Date.now();
    const existing = this.macAccessRateBuckets.get(address);
    if (existing && now - existing.startedAt < 60_000) {
      if (existing.count >= limit) return false;
      existing.count++;
      return true;
    }
    this.macAccessRateBuckets.delete(address);
    if (this.macAccessRateBuckets.size >= 512) {
      for (const [key, bucket] of this.macAccessRateBuckets) if (now - bucket.startedAt >= 60_000) this.macAccessRateBuckets.delete(key);
    }
    if (this.macAccessRateBuckets.size >= 512) return false;
    this.macAccessRateBuckets.set(address, { startedAt: now, count: 1 });
    return true;
  }

  private macPairingSource(req: Request): string {
    const login = this.deps.auth.getTailscaleLoginHeader(this.trustedMacPairingHeaders(req)) ?? 'no-tailnet-login';
    return `${login}:${req.socket.remoteAddress ?? 'unknown-address'}`;
  }

  private trustedMacPairingHeaders(req: Request): Record<string, string | string[] | undefined> {
    return Object.fromEntries(Object.entries(req.headers).filter(([name]) => name.toLowerCase() !== 'tailscale-user-login'));
  }
}
