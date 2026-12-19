#!/usr/bin/env node
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Opt-in Live Canary E2E QA for the Sulla Mobile PWA against a running Desktop instance.
 *
 * Usage:
 *   node scripts/qa-remote-pwa-live.mjs --check-health [--url http://127.0.0.1:6125]
 *   SULLA_REMOTE_PAIR_TOKEN=<token> node scripts/qa-remote-pwa-live.mjs \
 *     [--url http://127.0.0.1:6125] \
 *     [--prompt "Reply with the exact string CANARY_OK and nothing else."]
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const CHROME_PATH = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

function parseArgs(argv) {
  const opts = {
    url:         process.env.SULLA_REMOTE_URL || 'http://127.0.0.1:6125',
    prompt:      'Reply with the exact string CANARY_OK and nothing else.',
    checkHealth: false,
    timeoutMs:   90_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && argv[i + 1]) opts.url = argv[++i];
    else if (a === '--prompt' && argv[i + 1]) opts.prompt = argv[++i];
    else if (a === '--timeout-ms' && argv[i + 1]) opts.timeoutMs = Number(argv[++i]) || 90_000;
    else if (a === '--check-health') opts.checkHealth = true;
  }
  return opts;
}

async function checkHealth(baseUrl) {
  const res = await fetch(`${ baseUrl.replace(/\/$/, '') }/api/remote/v1/health`);
  if (!res.ok) throw new Error(`Health check failed: HTTP ${ res.status }`);
  const data = await res.json();
  const html = await (await fetch(baseUrl)).text();
  return { health: data, hasAppShell: html.includes('app.js') && html.includes('styles.css') };
}

async function readServerLatestAssistant(page, threadOrTabId) {
  if (!threadOrTabId) return null;
  try {
    return await page.evaluate(async(tid) => {
      const res = await fetch(`/api/remote/v1/threads/${ encodeURIComponent(tid) }/messages`, { credentials: 'same-origin', cache: 'no-store' });
      if (!res.ok) return null;
      const data = await res.json();
      const msgs = Array.isArray(data?.messages) ? data.messages : [];
      for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i]?.role === 'assistant' && typeof msgs[i]?.content === 'string') return msgs[i].content.trim();
      }
      return null;
    }, threadOrTabId);
  } catch {
    return null;
  }
}

async function runLiveCanary(opts) {
  const status = await checkHealth(opts.url);
  console.log('[qa-live] health:', JSON.stringify(status));
  if (opts.checkHealth) {
    if (!status.health?.ok || !status.hasAppShell) process.exit(1);
    return;
  }

  const pairToken = (process.env.SULLA_REMOTE_PAIR_TOKEN || '').trim();
  if (!pairToken) {
    console.error('[qa-live] Missing SULLA_REMOTE_PAIR_TOKEN (copy from Sulla Desktop Settings -> Remote Access).');
    process.exit(2);
  }
  if (!fs.existsSync(CHROME_PATH)) {
    console.error(`[qa-live] Chrome binary not found at ${ CHROME_PATH }`);
    process.exit(2);
  }

  const { chromium } = require('playwright');
  const browser = await chromium.launch({ executablePath: CHROME_PATH, headless: true });
  const context = await browser.newContext({
    viewport:          { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch:          true,
    isMobile:          true,
  });
  const page = await context.newPage();
  const pageErrors = [];
  const consoleErrors = [];
  page.on('pageerror', err => pageErrors.push(String(err)));
  page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

  let createdTabId = null;
  try {
    await page.goto(opts.url, { waitUntil: 'networkidle' });
    const needPair = await page.locator('#pair-token').count();
    if (needPair > 0) {
      await page.locator('#pair-device').fill('Canary QA iPhone');
      await page.locator('#pair-token').fill(pairToken);
      await page.locator('form[data-form="pair"] button[type="submit"]').click();
      await page.locator('[data-action="close-settings"]').waitFor({ state: 'visible', timeout: 15_000 });
      await page.locator('[data-action="close-settings"]').click();
    }

    await page.locator('.new-chat-btn').click();
    await page.locator('#transcript').waitFor({ state: 'visible', timeout: 10_000 });
    createdTabId = await page.evaluate(() => {
      const btn = document.querySelector('[data-action="close-tab"]');
      return btn?.getAttribute('data-tab-id') || null;
    });

    // Attach continuous monotonic assistant visibility observer
    await page.evaluate(() => {
      const win = window;
      win.__seenAssistantSnippets = new Set();
      win.__disappearedSnippets = [];
      const inspect = () => {
        const tr = document.getElementById('transcript');
        if (!tr) return;
        const stream = document.getElementById('transcript-streaming');
        const fullText = `${ tr.textContent || '' }\n${ stream && stream.style.display !== 'none' ? (stream.textContent || '') : '' }`;
        for (const el of tr.querySelectorAll('.msg.assistant:not(.streaming)')) {
          const txt = (el.textContent || '').trim();
          if (txt.length >= 24) win.__seenAssistantSnippets.add(txt.slice(0, 64));
        }
        for (const snippet of win.__seenAssistantSnippets) {
          if (!fullText.includes(snippet)) win.__disappearedSnippets.push(snippet);
        }
      };
      new MutationObserver(inspect).observe(document.getElementById('app') || document.body, {
        childList: true, subtree: true, characterData: true, attributes: true,
      });
      setInterval(inspect, 80);
    });

    await page.locator('#composer-input').fill(opts.prompt);
    await page.locator('form[data-form="send"] button[type="submit"]').click();

    // Wait for completion (or timeout) while monitoring monotonic visibility
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      const hasAssistant = await page.locator('#transcript .msg.assistant:not(.streaming)').count();
      const stopVisible = await page.locator('[data-action="stop-run"]').isVisible().catch(() => false);
      if (hasAssistant > 0 && !stopVisible) break;
      await page.waitForTimeout(300);
    }

    // Mid/post-turn full page reload check
    await page.reload({ waitUntil: 'networkidle' });
    await page.locator('#transcript').waitFor({ state: 'visible', timeout: 10_000 });

    const renderedLast = await page.locator('#transcript .msg.assistant').last().textContent().catch(() => '');
    const serverLast = await readServerLatestAssistant(page, createdTabId);
    const disappeared = await page.evaluate(() => window.__disappearedSnippets || []);

    console.log('[qa-live] result:', JSON.stringify({
      createdTabId,
      renderedPreview: String(renderedLast || '').slice(0, 100),
      serverPreview:   serverLast ? serverLast.slice(0, 100) : null,
      disappeared,
      pageErrors,
      consoleErrors,
    }));

    if (disappeared.length || pageErrors.length || consoleErrors.length) {
      process.exitCode = 1;
    }
  } finally {
    if (createdTabId) {
      await page.evaluate(async(tabId) => {
        try { await fetch(`/api/remote/v1/tabs/${ encodeURIComponent(tabId) }`, { method: 'DELETE', credentials: 'same-origin' }); } catch { /* ignore */ }
      }, createdTabId).catch(() => undefined);
    }
    await page.evaluate(async() => {
      try { await fetch('/api/remote/v1/auth/logout', { method: 'POST', credentials: 'same-origin' }); } catch { /* ignore */ }
    }).catch(() => undefined);
    await context.close();
    await browser.close();
  }
}

runLiveCanary(parseArgs(process.argv.slice(2))).catch((err) => {
  console.error('[qa-live] fatal:', err);
  process.exit(1);
});
