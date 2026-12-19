// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';

import { WebSocketServer } from 'ws';

import {
  TwilioVoiceDefaults,
  type TwilioVoiceLogger,
} from '../TwilioVoiceTypes';
import { TwilioMediaStreamSession } from './TwilioMediaStreamSession';
import type { TwilioVoiceSecurityGuard } from './TwilioVoiceSecurityGuard';
import { TwilioVoiceTokenRedactor } from './TwilioVoiceTokenRedactor';
import type { TwilioVoiceTwimlBuilder } from './TwilioVoiceTwimlBuilder';

export interface TwilioVoiceHttpServerOptions {
  securityGuard: TwilioVoiceSecurityGuard;
  twimlBuilder: TwilioVoiceTwimlBuilder;
  onSessionConnected: (session: TwilioMediaStreamSession) => void;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  maxWsPayloadBytes?: number;
  startTimeoutMs?: number;
  logger?: TwilioVoiceLogger;
  redactor?: TwilioVoiceTokenRedactor;
}

export interface TwilioVoiceServerAddress {
  host: string;
  port: number;
}

type ReadBodyResult =
  | { ok: true; body: string }
  | { ok: false; statusCode: 400 | 413 };

interface TwilioVoiceServerStartAttempt {
  readonly epoch: number;
  cancelled: boolean;
}

/**
 * Dedicated loopback-only (`127.0.0.1:0`) HTTP + WebSocket server for Twilio
 * Voice webhooks and Twilio Media Streams upgrades.
 *
 * Completely isolated from `chatCompletionsServer` and every other local port.
 * Uses only the pinned `canonicalPublicOrigin` for signature verification and
 * TwiML WSS URL generation, never trusting `Host` or `X-Forwarded-*` headers.
 */
export class TwilioVoiceHttpServer {
  private static readonly INBOUND_ROUTE_RE = /^\/twilio\/voice\/inbound\/([^/]+)$/;
  private static readonly OUTBOUND_ROUTE_RE = /^\/twilio\/voice\/outbound\/([^/]+)\/([^/]+)$/;
  private static readonly STREAM_ROUTE_RE = /^\/twilio\/voice\/stream\/([^/]+)$/;
  private static readonly URL_SAFE_SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

  private readonly securityGuard: TwilioVoiceSecurityGuard;
  private readonly twimlBuilder: TwilioVoiceTwimlBuilder;
  private readonly onSessionConnected: (session: TwilioMediaStreamSession) => void;
  private readonly host: string;
  private readonly requestedPort: number;
  private readonly maxBodyBytes: number;
  private readonly maxWsPayloadBytes: number;
  private readonly startTimeoutMs: number;
  private readonly redactor: TwilioVoiceTokenRedactor;
  private readonly logger: TwilioVoiceLogger;
  private readonly sessions = new Set<TwilioMediaStreamSession>();

  private server: http.Server | null = null;
  private wss: WebSocketServer | null = null;
  private boundAddress: TwilioVoiceServerAddress | null = null;
  private canonicalPublicOrigin: string | null = null;
  private startPromise: Promise<TwilioVoiceServerAddress> | null = null;
  private stopPromise: Promise<void> | null = null;
  private startEpoch = 0;
  private activeStartAttempt: TwilioVoiceServerStartAttempt | null = null;

  constructor(options: TwilioVoiceHttpServerOptions) {
    const host = options.host ?? TwilioVoiceDefaults.DEFAULT_LOOPBACK_HOST;
    if (!this.isLoopbackHost(host)) {
      throw new Error('TwilioVoiceHttpServer must bind strictly to a loopback host');
    }

    const port = options.port ?? 0;
    if (!Number.isInteger(port) || port < 0 || port > 65_535) {
      throw new Error('port must be an integer between 0 and 65535');
    }

    const maxBodyBytes = options.maxBodyBytes ?? TwilioVoiceDefaults.MAX_WEBHOOK_BODY_BYTES;
    const maxWsPayloadBytes = options.maxWsPayloadBytes ?? TwilioVoiceDefaults.MAX_WS_PAYLOAD_BYTES;
    const startTimeoutMs = options.startTimeoutMs ?? TwilioVoiceDefaults.DEFAULT_WS_START_TIMEOUT_MS;

    if (!Number.isInteger(maxBodyBytes) || maxBodyBytes <= 0) {
      throw new Error('maxBodyBytes must be a positive integer');
    }
    if (!Number.isInteger(maxWsPayloadBytes) || maxWsPayloadBytes <= 0) {
      throw new Error('maxWsPayloadBytes must be a positive integer');
    }
    if (!Number.isFinite(startTimeoutMs) || startTimeoutMs <= 0) {
      throw new Error('startTimeoutMs must be a positive finite number');
    }

    this.securityGuard = options.securityGuard;
    this.twimlBuilder = options.twimlBuilder;
    this.onSessionConnected = options.onSessionConnected;
    this.host = host;
    this.requestedPort = port;
    this.maxBodyBytes = maxBodyBytes;
    this.maxWsPayloadBytes = maxWsPayloadBytes;
    this.startTimeoutMs = startTimeoutMs;
    this.redactor = options.redactor ?? new TwilioVoiceTokenRedactor();
    this.redactor.registerSecret(this.securityGuard.getWebhookToken());
    this.logger = this.redactor.wrapLogger(options.logger);
  }

  setCanonicalPublicOrigin(httpsOrigin: string): void {
    if (typeof httpsOrigin !== 'string' || !httpsOrigin.trim()) {
      throw new Error('canonicalPublicOrigin must be a non-empty https:// origin');
    }

    let parsed: URL;
    try {
      parsed = new URL(httpsOrigin.trim());
    } catch {
      throw new Error('canonicalPublicOrigin must be a valid https:// URL');
    }

    if (parsed.protocol !== 'https:' || !parsed.hostname) {
      throw new Error('canonicalPublicOrigin must use the https: protocol with a valid host');
    }
    if (parsed.username || parsed.password) {
      throw new Error('canonicalPublicOrigin must not contain embedded credentials');
    }
    if (parsed.search || parsed.hash || (parsed.pathname && parsed.pathname !== '/')) {
      throw new Error('canonicalPublicOrigin must be an origin without path, query, or hash');
    }

    this.canonicalPublicOrigin = parsed.origin;
  }

  getCanonicalPublicOrigin(): string | null {
    return this.canonicalPublicOrigin;
  }

  getCanonicalPublicHost(): string | null {
    if (!this.canonicalPublicOrigin) {
      return null;
    }
    return new URL(this.canonicalPublicOrigin).host;
  }

  getInboundWebhookUrl(): string {
    if (!this.canonicalPublicOrigin) {
      throw new Error('canonicalPublicOrigin must be set before constructing webhook URLs');
    }
    return `${ this.canonicalPublicOrigin }/twilio/voice/inbound/${ this.securityGuard.getWebhookToken() }`;
  }

  getOutboundWebhookUrl(outboundNonce: string): string {
    if (!this.canonicalPublicOrigin) {
      throw new Error('canonicalPublicOrigin must be set before constructing webhook URLs');
    }
    if (typeof outboundNonce !== 'string' || !TwilioVoiceHttpServer.URL_SAFE_SEGMENT_RE.test(outboundNonce)) {
      throw new Error('outboundNonce must be a non-empty URL-safe token');
    }
    return `${ this.canonicalPublicOrigin }/twilio/voice/outbound/${ this.securityGuard.getWebhookToken() }/${ outboundNonce }`;
  }

  isRunning(): boolean {
    return this.server !== null && this.boundAddress !== null;
  }

  getBoundAddress(): TwilioVoiceServerAddress | null {
    return this.boundAddress ? { ...this.boundAddress } : null;
  }

  getActiveSessionCount(): number {
    return this.sessions.size;
  }

  async start(): Promise<TwilioVoiceServerAddress> {
    while (this.stopPromise) {
      await this.stopPromise;
    }

    if (this.server && this.boundAddress) {
      return { ...this.boundAddress };
    }

    if (this.startPromise) {
      const addr = await this.startPromise;
      return { ...addr };
    }

    const epoch = ++this.startEpoch;
    const attempt: TwilioVoiceServerStartAttempt = { epoch, cancelled: false };
    this.activeStartAttempt = attempt;

    const pending = this.bindServer(attempt);
    this.startPromise = pending;
    try {
      const addr = await pending;
      return { ...addr };
    } finally {
      if (this.startPromise === pending) {
        this.startPromise = null;
      }
      if (this.activeStartAttempt === attempt) {
        this.activeStartAttempt = null;
      }
    }
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }

    if (this.activeStartAttempt) {
      this.activeStartAttempt.cancelled = true;
      this.activeStartAttempt = null;
    }

    const run = (async() => {
      try {
        const pendingStart = this.startPromise;
        if (pendingStart) {
          try {
            await pendingStart;
          } catch {
            // In-flight startup failed or was cancelled; newly bound sockets were already closed.
          }
        }

        for (const session of [...this.sessions]) {
          session.close(1001, 'Server stopping');
        }
        this.sessions.clear();

        const wss = this.wss;
        this.wss = null;

        const server = this.server;
        this.server = null;
        this.boundAddress = null;

        await this.closeResources(server, wss);
      } finally {
        this.stopPromise = null;
      }
    })();

    this.stopPromise = run;
    return run;
  }

  private async bindServer(attempt: TwilioVoiceServerStartAttempt): Promise<TwilioVoiceServerAddress> {
    const wss = new WebSocketServer({
      noServer: true,
      maxPayload: this.maxWsPayloadBytes,
    });
    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });
    server.on('upgrade', (req, socket, head) => {
      this.handleUpgrade(req, socket, head);
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.removeListener('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(this.requestedPort, this.host);
      });
    } catch (err) {
      await this.closeResources(null, wss);
      throw err;
    }

    if (attempt.cancelled || this.activeStartAttempt !== attempt || this.startEpoch !== attempt.epoch) {
      await this.closeResources(server, wss);
      throw new Error('TwilioVoiceHttpServer startup was cancelled by stop()');
    }

    const address = server.address();
    const resolvedPort = typeof address === 'object' && address !== null ? address.port : this.requestedPort;
    this.wss = wss;
    this.server = server;
    this.boundAddress = { host: this.host, port: resolvedPort };

    this.logger.info?.('TwilioVoiceHttpServer listening on loopback', {
      host: this.boundAddress.host,
      port: this.boundAddress.port,
    });

    return { ...this.boundAddress };
  }

  private async closeResources(server: http.Server | null, wss: WebSocketServer | null): Promise<void> {
    if (wss) {
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
    }

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        const closable = server as http.Server & { closeAllConnections?: () => void };
        closable.closeAllConnections?.();
      });
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Cache-Control', 'no-store');

      const rawUrl = req.url ?? '';
      if (!rawUrl.startsWith('/')) {
        this.sendPlain(res, 400, 'Bad Request');
        return;
      }

      const queryIndex = rawUrl.indexOf('?');
      const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;

      const inboundMatch = TwilioVoiceHttpServer.INBOUND_ROUTE_RE.exec(pathname);
      const outboundMatch = inboundMatch ? null : TwilioVoiceHttpServer.OUTBOUND_ROUTE_RE.exec(pathname);

      if (!inboundMatch && !outboundMatch) {
        this.sendPlain(res, 404, 'Not Found');
        return;
      }

      if ((req.method ?? '').toUpperCase() !== 'POST') {
        res.setHeader('Allow', 'POST');
        this.sendPlain(res, 405, 'Method Not Allowed');
        return;
      }

      if (!this.canonicalPublicOrigin) {
        this.sendPlain(res, 503, 'Service Unavailable');
        return;
      }

      const rawContentType = Array.isArray(req.headers['content-type'])
        ? req.headers['content-type'][0]
        : (req.headers['content-type'] ?? '');
      const mediaType = rawContentType.split(';')[0].trim().toLowerCase();
      if (mediaType !== 'application/x-www-form-urlencoded') {
        this.sendPlain(res, 415, 'Unsupported Media Type');
        return;
      }

      const bodyResult = await this.readBoundedBody(req);
      if (!bodyResult.ok) {
        if (bodyResult.statusCode === 413) {
          res.setHeader('Connection', 'close');
          this.sendPlain(res, 413, 'Payload Too Large', () => {
            req.destroy();
          });
          return;
        }
        this.sendPlain(res, 400, 'Bad Request');
        return;
      }

      const params: Record<string, string> = {};
      for (const [key, value] of new URLSearchParams(bodyResult.body)) {
        params[key] = value;
      }

      const canonicalUrl = `${ this.canonicalPublicOrigin }${ rawUrl }`;
      const rawSignature = req.headers['x-twilio-signature'];
      const signatureHeader = Array.isArray(rawSignature) ? rawSignature[0] : rawSignature;

      if (inboundMatch) {
        const pathToken = this.decodePathSegment(inboundMatch[1]);
        if (pathToken === null) {
          this.sendPlain(res, 400, 'Bad Request');
          return;
        }

        const auth = await this.securityGuard.authorizeInboundWebhook({
          pathToken,
          canonicalUrl,
          signatureHeader,
          params,
        });

        if (!auth.ok) {
          this.logger.warn?.('Rejected inbound Twilio webhook', {
            statusCode: auth.statusCode,
            reason: auth.reason,
          });
          this.sendJsonError(res, auth.statusCode, auth.reason);
          return;
        }

        if (auth.decision === 'forward') {
          const xml = this.twimlBuilder.buildForwardDial(
            auth.forwardToE164,
            TwilioVoiceDefaults.DEFAULT_FORWARD_TIMEOUT_SECONDS,
          );
          this.sendXml(res, 200, xml);
          return;
        }

        if (auth.decision === 'redirect') {
          const xml = this.twimlBuilder.buildRedirect(auth.redirectUrl, auth.redirectMethod);
          this.sendXml(res, 200, xml);
          return;
        }

        if (auth.decision === 'reject') {
          const xml = this.twimlBuilder.buildReject();
          this.sendXml(res, 200, xml);
          return;
        }

        const streamWssUrl = this.buildStreamWssUrl(auth.streamToken);
        const xml = this.twimlBuilder.buildConnectStream({
          streamWssUrl,
          callSid: auth.binding.callSid,
          direction: auth.binding.direction,
        });
        this.sendXml(res, 200, xml);
        return;
      }

      if (outboundMatch) {
        const pathToken = this.decodePathSegment(outboundMatch[1]);
        const outboundNonce = this.decodePathSegment(outboundMatch[2]);
        if (pathToken === null || outboundNonce === null) {
          this.sendPlain(res, 400, 'Bad Request');
          return;
        }

        const auth = await this.securityGuard.authorizeOutboundWebhook({
          pathToken,
          outboundNonce,
          canonicalUrl,
          signatureHeader,
          params,
        });

        if (!auth.ok) {
          this.logger.warn?.('Rejected outbound Twilio webhook', {
            statusCode: auth.statusCode,
            reason: auth.reason,
          });
          this.sendJsonError(res, auth.statusCode, auth.reason);
          return;
        }

        const streamWssUrl = this.buildStreamWssUrl(auth.streamToken);
        const xml = this.twimlBuilder.buildConnectStream({
          streamWssUrl,
          callSid: auth.binding.callSid,
          direction: auth.binding.direction,
        });
        this.sendXml(res, 200, xml);
      }
    } catch (err) {
      this.logger.error?.('Unhandled error in TwilioVoiceHttpServer webhook handler', {
        error: this.redactor.redactError(err),
      });
      if (!res.headersSent) {
        this.sendPlain(res, 500, 'Internal Server Error');
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    const wss = this.wss;
    if (!wss) {
      this.rejectUpgrade(socket, 503, 'Service Unavailable');
      return;
    }

    const rawUrl = req.url ?? '';
    const queryIndex = rawUrl.indexOf('?');
    const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    const match = TwilioVoiceHttpServer.STREAM_ROUTE_RE.exec(pathname);

    if (!match) {
      this.rejectUpgrade(socket, 404, 'Not Found');
      return;
    }

    const streamToken = this.decodePathSegment(match[1]);
    if (streamToken === null) {
      this.rejectUpgrade(socket, 400, 'Bad Request');
      return;
    }

    const consumed = this.securityGuard.consumeStreamToken(streamToken);
    if (!consumed.ok) {
      this.logger.warn?.('Rejected Twilio Media Streams WebSocket upgrade', {
        statusCode: consumed.statusCode,
        reason: consumed.reason,
      });
      const statusText = consumed.statusCode === 401 ? 'Unauthorized' : 'Forbidden';
      this.rejectUpgrade(socket, consumed.statusCode, statusText);
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      const sessionId = crypto.randomUUID();
      const session = new TwilioMediaStreamSession({
        socket: ws,
        binding: consumed.binding,
        sessionId,
        securityGuard: this.securityGuard,
        startTimeoutMs: this.startTimeoutMs,
        logger: this.logger,
        redactor: this.redactor,
      });

      this.sessions.add(session);
      session.addCloseListener(() => {
        this.sessions.delete(session);
      });

      try {
        this.onSessionConnected(session);
      } catch (err) {
        this.logger.error?.('onSessionConnected callback threw; closing Media Streams session', {
          sessionId,
          error: this.redactor.redactError(err),
        });
        session.close(1011, 'Session initialization error');
      }
    });
  }

  private isLoopbackHost(host: string): boolean {
    return host === '127.0.0.1' || host === '::1' || host === 'localhost';
  }

  private buildStreamWssUrl(streamToken: string): string {
    if (!this.canonicalPublicOrigin) {
      throw new Error('canonicalPublicOrigin must be configured');
    }
    const wssOrigin = this.canonicalPublicOrigin.replace(/^https:/, 'wss:');
    return `${ wssOrigin }/twilio/voice/stream/${ streamToken }`;
  }

  private decodePathSegment(segment: string): string | null {
    try {
      return decodeURIComponent(segment);
    } catch {
      return null;
    }
  }

  private readBoundedBody(req: IncomingMessage): Promise<ReadBodyResult> {
    const rawContentLength = req.headers['content-length'];
    const contentLengthHeader = Array.isArray(rawContentLength) ? rawContentLength[0] : rawContentLength;
    if (contentLengthHeader !== undefined) {
      const declaredLength = Number(contentLengthHeader);
      if (Number.isFinite(declaredLength) && declaredLength > this.maxBodyBytes) {
        req.pause();
        return Promise.resolve({ ok: false, statusCode: 413 });
      }
    }

    return new Promise<ReadBodyResult>((resolve) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const finish = (result: ReadBodyResult) => {
        if (settled) {
          return;
        }
        settled = true;
        req.removeListener('data', onData);
        req.removeListener('end', onEnd);
        req.removeListener('error', onError);
        req.removeListener('aborted', onAborted);
        resolve(result);
      };

      const onData = (chunk: Buffer | string) => {
        const bufferChunk = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += bufferChunk.length;
        if (totalBytes > this.maxBodyBytes) {
          req.pause();
          finish({ ok: false, statusCode: 413 });
          return;
        }
        chunks.push(bufferChunk);
      };

      const onEnd = () => {
        finish({ ok: true, body: Buffer.concat(chunks).toString('utf8') });
      };

      const onError = () => {
        finish({ ok: false, statusCode: 400 });
      };

      const onAborted = () => {
        finish({ ok: false, statusCode: 400 });
      };

      req.on('data', onData);
      req.on('end', onEnd);
      req.on('error', onError);
      req.on('aborted', onAborted);
    });
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
    try {
      socket.write(`HTTP/1.1 ${ statusCode } ${ statusText }\r\nConnection: close\r\n\r\n`);
    } catch {
      /* ignore write error on broken socket */
    }
    socket.destroy();
  }

  private sendPlain(res: ServerResponse, statusCode: number, body: string, onEnd?: () => void): void {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.end(body, onEnd);
  }

  private sendJsonError(res: ServerResponse, statusCode: number, reason: string): void {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.end(JSON.stringify({
      ok: false,
      error: this.redactor.redactString(reason),
    }));
  }

  private sendXml(res: ServerResponse, statusCode: number, xml: string): void {
    res.statusCode = statusCode;
    res.setHeader('Content-Type', 'text/xml; charset=utf-8');
    res.end(xml);
  }
}
