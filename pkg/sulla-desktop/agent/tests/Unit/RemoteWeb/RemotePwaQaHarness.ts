// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { type Browser, type BrowserContext, type Page } from 'playwright';

import type { RemoteAuthState, RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import type { RemoteAgentChannel } from '@pkg/main/remoteWeb/RemoteChatBridge';
import type { TailscaleStatusSnapshot } from '@pkg/shared/remoteAccess';

export const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
export const HAS_CHROME = fs.existsSync(CHROME_PATH);
export const SCREENSHOT_DIR = process.env.PWA_QA_SCREENSHOT_DIR || '';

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
    dnsName:            'seths-mac.tail1234.ts.net',
    tailnetName:        'seth.ts.net',
    tailscaleIp:        '100.64.0.12',
    tailscaleUserLogin: 'seth@example.com',
    authUrl:            null,
    httpsCertsEnabled:  true,
    serveActive:        true,
    servePort:          8443,
    serveTarget:        'http://127.0.0.1:6125',
    serveConflict:      null,
    serveUrl:           'https://seths-mac.tail1234.ts.net:8443',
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
  port: number,
  pairingToken: string,
  deviceName = "Seth's iPhone",
): Promise<void> {
  await page.goto(`http://127.0.0.1:${ port }/`, { waitUntil: 'networkidle' });
  await page.locator('#pair-device').fill(deviceName);
  await page.locator('#pair-token').fill(pairingToken);
  await page.locator('form[data-form="pair"] button[type="submit"]').click();
  await page.locator('[data-action="close-settings"]').waitFor({ state: 'visible' });
  await page.locator('[data-action="close-settings"]').click();
  await page.locator('#transcript').waitFor({ state: 'visible' });
}
