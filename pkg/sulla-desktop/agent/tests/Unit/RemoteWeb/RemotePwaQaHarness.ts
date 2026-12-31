// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';

import forge from 'node-forge';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';

import type { RemoteAuthState, RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import type { RemoteAgentChannel } from '@pkg/main/remoteWeb/RemoteChatBridge';
import type { TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

export const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const HAS_CHROME = fs.existsSync(CHROME_PATH);
export const SCREENSHOT_DIR = process.env.PWA_QA_SCREENSHOT_DIR || '';
export const QA_TAILSCALE_DNS = 'seths-mac.acct-test.n.sulladesktop.com';
export const QA_TAILSCALE_LOGIN = 'seth@example.com';

class TailscaleServeTestProxy {
  private static certCache = new Map<string, { key: string; cert: string }>();

  private static getSelfSignedCert(dnsName: string): { key: string; cert: string } {
    const cached = TailscaleServeTestProxy.certCache.get(dnsName);
    if (cached) return cached;

    const keys = forge.pki.rsa.generateKeyPair(2048);
    const cert = forge.pki.createCertificate();
    cert.publicKey = keys.publicKey;
    cert.serialNumber = '01';
    const now = Date.now();
    cert.validity.notBefore = new Date(now - 60_000);
    cert.validity.notAfter = new Date(now + 24 * 60 * 60 * 1000);
    const attrs = [{ name: 'commonName', value: dnsName }];
    cert.setSubject(attrs);
    cert.setIssuer(attrs);
    cert.setExtensions([
      { name: 'subjectAltName', altNames: [{ type: 2, value: dnsName }] },
    ]);
    cert.sign(keys.privateKey, forge.md.sha256.create());

    const pair = {
      key:  forge.pki.privateKeyToPem(keys.privateKey),
      cert: forge.pki.certificateToPem(cert),
    };
    TailscaleServeTestProxy.certCache.set(dnsName, pair);
    return pair;
  }

  async start(
    targetPort: number,
    dnsName = QA_TAILSCALE_DNS,
    tailscaleLogin = QA_TAILSCALE_LOGIN,
  ): Promise<{ port: number; baseUrl: string; close: () => Promise<void> }> {
    const { key, cert } = TailscaleServeTestProxy.getSelfSignedCert(dnsName);
    const server = https.createServer({ key, cert }, (req, res) => {
      const headers: http.OutgoingHttpHeaders = {
        ...req.headers,
        'x-forwarded-proto':   'https',
        'tailscale-user-login': tailscaleLogin,
      };
      const upstream = http.request({
        hostname: '127.0.0.1',
        port:     targetPort,
        path:     req.url ?? '/',
        method:   req.method ?? 'GET',
        headers,
      }, (upRes) => {
        res.writeHead(upRes.statusCode ?? 502, upRes.headers);
        upRes.pipe(res);
      });
      upstream.on('error', () => {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      });
      req.on('error', () => upstream.destroy());
      req.pipe(upstream);
    });

    server.on('upgrade', (req, clientSocket, head) => {
      const upstream = net.connect(targetPort, '127.0.0.1', () => {
        const lines = [`${ req.method ?? 'GET' } ${ req.url ?? '/' } HTTP/${ req.httpVersion }`];
        for (let i = 0; i < req.rawHeaders.length; i += 2) {
          const name = req.rawHeaders[i];
          const val = req.rawHeaders[i + 1] ?? '';
          const lower = name.toLowerCase();
          if (lower === 'x-forwarded-proto' || lower === 'tailscale-user-login') continue;
          lines.push(`${ name }: ${ val }`);
        }
        lines.push('X-Forwarded-Proto: https');
        lines.push(`Tailscale-User-Login: ${ tailscaleLogin }`);
        upstream.write(`${ lines.join('\r\n') }\r\n\r\n`);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
      clientSocket.on('error', () => upstream.destroy());
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    return {
      port,
      baseUrl: `https://${ dnsName }:${ port }`,
      close:   async() => {
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          (server as { closeAllConnections?: () => void }).closeAllConnections?.();
        });
      },
    };
  }
}

export async function startTailscaleServeTestProxy(
  targetPort: number,
  dnsName = QA_TAILSCALE_DNS,
  tailscaleLogin = QA_TAILSCALE_LOGIN,
): Promise<{ port: number; baseUrl: string; close: () => Promise<void> }> {
  return new TailscaleServeTestProxy().start(targetPort, dnsName, tailscaleLogin);
}

export async function launchQaBrowser(dnsName = QA_TAILSCALE_DNS): Promise<Browser> {
  return chromium.launch({
    executablePath: CHROME_PATH,
    headless:       true,
    args:           [
      `--host-resolver-rules=MAP ${ dnsName } 127.0.0.1`,
      '--ignore-certificate-errors',
    ],
  });
}

export class MemoryStorage implements RemoteAuthStorage {
  data: RemoteAuthState | null = null;
  async load() { return this.data; }
  async save(state: RemoteAuthState) { this.data = state; }
}

export class FakeChannel implements RemoteAgentChannel {
  sent: Array<{ channel: string; payload: Record<string, unknown> }> = [];
  private handlers = new Map<string, Array<(msg: { type: string; data?: unknown }) => void>>();

  connect(): void {}
  isConnected(): boolean { return true; }
  onMessage(channel: string, handler: (msg: { type: string; data?: unknown }) => void): void {
    const list = this.handlers.get(channel) ?? [];
    list.push(handler);
    this.handlers.set(channel, list);
  }
  send(channel: string, payload: Record<string, unknown>): void {
    this.sent.push({ channel, payload });
  }
  emitInbound(channel: string, msg: { type: string; data?: unknown }): void {
    for (const h of this.handlers.get(channel) ?? []) h(msg);
  }
}

export function defaultTailscaleSnapshot(): TailscaleStatusSnapshot {
  return {
    installed:          true,
    binaryPath:         '/usr/local/bin/tailscale',
    backendState:       'Running',
    connected:          true,
    dnsName:            'seths-mac.acct-test.n.sulladesktop.com',
    tailnetName:        'acct-test',
    tailscaleIp:        '100.64.0.12',
    tailscaleUserLogin: 'seth@example.com',
    authUrl:            null,
    httpsCertsEnabled:  true,
    serveActive:        true,
    servePort:          8443,
    serveTarget:        'http://127.0.0.1:6125',
    serveConflict:      null,
    serveUrl:           'https://seths-mac.acct-test.n.sulladesktop.com:8443',
    reachabilityOk:     true,
    reachabilityError:  null,
    checkedAt:          new Date().toISOString(),
    issues:             [],
  };
}

export async function captureQaScreenshot(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

export interface MobileQaSession {
  context:        BrowserContext;
  page:           Page;
  pageErrors:     string[];
  consoleErrors:  string[];
  failedRequests: Array<{ status: number; url: string }>;
}

export async function createMobileQaContext(
  browser: Browser,
  viewport: { width: number; height: number } = { width: 390, height: 844 },
): Promise<MobileQaSession> {
  const context = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    hasTouch:          true,
    isMobile:          true,
    ignoreHTTPSErrors: true,
    serviceWorkers:    'block',
    permissions:       ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: Array<{ status: number; url: string }> = [];

  page.on('pageerror', err => pageErrors.push(String(err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('response', (res) => {
    if (res.status() >= 400 && !res.url().includes('/auth/status')) {
      failedRequests.push({ status: res.status(), url: res.url() });
    }
  });

  return { context, page, pageErrors, consoleErrors, failedRequests };
}

export async function pairMobilePage(
  page: Page,
  baseUrlOrPort: string | number,
  pairingToken: string,
  deviceName = "Seth's iPhone",
): Promise<void> {
  const baseUrl = typeof baseUrlOrPort === 'number'
    ? `http://127.0.0.1:${ baseUrlOrPort }`
    : baseUrlOrPort.replace(/\/$/, '');
  await page.goto(`${ baseUrl }/`, { waitUntil: 'networkidle' });
  await page.locator('#pair-device').fill(deviceName);
  await page.locator('#pair-token').fill(pairingToken);
  await page.locator('form[data-form="pair"] button[type="submit"]').click();
  await page.locator('[data-action="close-settings"]').waitFor({ state: 'visible' });
  await page.locator('[data-action="close-settings"]').click();
  await page.locator('#transcript').waitFor({ state: 'visible' });
}
