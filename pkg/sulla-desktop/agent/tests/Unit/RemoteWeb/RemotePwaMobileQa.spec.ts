// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { type Browser, type BrowserContext, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RemoteAccessAuth, type RemoteAuthState, type RemoteAuthStorage } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';
import {
  RemoteChatBridge,
  type RemoteAgentChannel,
  type RemoteAgentsCatalog,
  type RemoteDecisionBroker,
  type RemoteHistoryStore,
  type RemoteSleepHold,
} from '@pkg/main/remoteWeb/RemoteChatBridge';
import type { RemoteHeartbeatController } from '@pkg/main/remoteWeb/RemoteHeartbeatAdapter';
import { RemoteTabRegistry } from '@pkg/main/remoteWeb/RemoteTabRegistry';
import type {
  RemoteChatMessage,
  RemoteHeartbeatStatus,
  RemotePendingDecision,
  TailscaleStatusSnapshot,
} from '@pkg/shared/remoteAccess';

import { HAS_CHROME, SCREENSHOT_DIR, launchQaBrowser, startTailscaleServeTestProxy } from './RemotePwaQaHarness';

class MemoryStorage implements RemoteAuthStorage {
  data: RemoteAuthState | null = null;
  async load() { return this.data; }
  async save(state: RemoteAuthState) { this.data = state; }
}

class FakeChannel implements RemoteAgentChannel {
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

async function capture(page: Page, name: string): Promise<void> {
  if (!SCREENSHOT_DIR) return;
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  await page.screenshot({ path: path.join(SCREENSHOT_DIR, name), fullPage: false });
}

function buildCardSniperHistory(baseTs: number): RemoteChatMessage[] {
  const out: RemoteChatMessage[] = [];
  for (let i = 0; i < 312; i++) {
    out.push({
      id:        `trace_${ i }`,
      role:      'tool',
      kind:      'tool',
      toolName:  i % 2 === 0 ? 'bash' : 'read_file',
      status:    'success',
      content:   `${ i % 2 === 0 ? 'bash' : 'read_file' } (success): step ${ i }`,
      createdAt: baseTs + i * 1000,
    });
  }
  const richMarkdown = [
    '### Deployment Readiness & Visual Match Report',
    '',
    'Logged in [PROJECT.md](file:///mnt/sulla-files/Projects/whatnot-card-sniper/PROJECT.md) and reviewed in [PR #1792](https://github.com/dataripple-org/ripplecore-frontend-react-v3/pull/1792).',
    '',
    '| Area | Tested Live | Local Tests | Confidence |',
    '| --- | --- | --- | --- |',
    '| Flip math & UI | Yes (mobile + panel) | 379 unit | High (90%+) |',
    '| Workers AI Vision | 12 real frames | Mocked fixtures | Medium (85% PSA) |',
    '| Card API comps | 3 live queries | 79 worker tests | Medium (~65%) |',
    '',
    '```bash',
    'npx wrangler d1 migrations apply betapp-db --remote',
    '```',
  ].join('\n');

  const longScriptMarkdown = [
    '---',
    '',
    '### Cycle-by-Cycle Scorecard (48 / 50 Total Live Scans)',
    '',
    '| Pass | Commit | Live Scans | Quota Left | What Happened | Review Verdict |',
    '| --- | --- | --- | --- | --- | --- |',
    '| **Pass 0 (v1.6 Baseline)** | `32e8fe61` | 8 (`8/50`) | `1970/2000` | Found 5 live bugs (`1/1` Superfractor false auto-lock, missed PSA `REFRACTOR`, prompt bleed, raw singles, seller iPhone Card Ladder) | — |',
    '| **Cycle 1 (`v1.6.1`)** | `8adf12c5` | 10 (`18/50`) | `1965/2000` | Killed Card Ladder iPhone, puck & whiteboard blocked, **0% false MAX BID** while catching 4 new edge cases. | R1 `REQUEST_CHANGES` |',
    '',
    'Cycle 1 script artifacts archived cleanly:',
    '',
    '```json',
    '{',
    '  "line1": "LONG_SCRIPT_LINE_1",',
    '  "line2": "LONG_SCRIPT_LINE_2",',
    '  "line3": "LONG_SCRIPT_LINE_3",',
    '  "line4": "LONG_SCRIPT_LINE_4",',
    '  "line5": "LONG_SCRIPT_LINE_5",',
    '  "line6": "LONG_SCRIPT_LINE_6",',
    '  "line7": "LONG_SCRIPT_LINE_7",',
    '  "line8": "LONG_SCRIPT_LINE_8",',
    '  "line10": "LONG_SCRIPT_LINE_10"',
    '}',
    '```',
  ].join('\n');

  const advisorProactivePayload = [
    'advisor: {',
    '  "verdict": "REQUEST_CHANGES",',
    '  "fix5": "is_phone_screen is parsed via parseClefNoul, null-safe, and surfaced in the debug summary.",',
    '  "method": "Cloned SethTabott/betapp via sulla github/git_clone"',
    '}',
  ].join('\n');

  out.push(
    {
      id:               'cs_interim_1',
      role:             'assistant',
      kind:             'sulla',
      replyDisposition: 'interim',
      content:          richMarkdown,
      createdAt:        baseTs + 320_000,
    },
    {
      id:        'cs_proactive_advisor',
      role:      'assistant',
      kind:      'proactive',
      content:   advisorProactivePayload,
      createdAt: baseTs + 340_000,
    },
    {
      id:               'cs_interim_longcode',
      role:             'assistant',
      kind:             'sulla',
      replyDisposition: 'interim',
      content:          longScriptMarkdown,
      createdAt:        baseTs + 360_000,
    },
    {
      id:        'cs_user_reply',
      role:      'user',
      kind:      'user',
      content:   'Run this yourself',
      createdAt: baseTs + 400_000,
    },
    {
      id:        'cs_asst_working',
      role:      'assistant',
      kind:      'sulla',
      content:   'Running the remote D1 migration (`0015_visual_match_learning.sql`) and deploying v1.6 (`32e8fe61`) to bragduel.com now.',
      createdAt: baseTs + 410_000,
    },
    {
      id:               'cs_asst_final',
      role:             'assistant',
      kind:             'sulla',
      replyDisposition: 'final',
      content:          'Done — v1.6 (32e8fe61) is live in production on bragduel.com.',
      createdAt:        baseTs + 430_000,
    },
  );
  return out;
}

describe.skipIf(!HAS_CHROME)('Mobile PWA Real-Browser UX QA (iPhone & Narrow Viewport)', () => {
  let server: RemoteAccessServer;
  let proxy: { port: number; baseUrl: string; close: () => Promise<void> };
  let browser: Browser;
  let context: BrowserContext;
  let page: Page;
  let auth: RemoteAccessAuth;
  let tabs: RemoteTabRegistry;
  let channel: FakeChannel;
  const baseTs = Date.now() - 1_800_000;
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const failedRequests: string[] = [];

  const csHistory = buildCardSniperHistory(baseTs);
  const threadMessages = new Map<string, RemoteChatMessage[]>([
    ['thread_cardsniper', csHistory],
    ['thread_ripple', [
      { id: 'rc_u1', role: 'user', kind: 'user', content: 'Prepare release v2026.12.15', createdAt: baseTs + 50_000 },
      { id: 'rc_a1', role: 'assistant', kind: 'sulla', replyDisposition: 'final', content: 'Release bundle built. Choose target rollout or approve production deploy below.', createdAt: baseTs + 60_000 },
    ]],
    ['thread_hb', [
      { id: 'hb_u1', role: 'user', kind: 'user', content: 'Monitor prod smoke checks every 15m', createdAt: baseTs + 10_000 },
      { id: 'hb_a1', role: 'assistant', kind: 'sulla', replyDisposition: 'final', content: 'Heartbeat monitor armed at 15m intervals.', createdAt: baseTs + 20_000 },
    ]],
  ]);

  // Note: CardSniper holds a STALE holdover question created BEFORE `cs_user_reply` (exact repro!).
  // Server-side getLatestUserMessageTimestamp excludes it; client also guards if a stale event arrives.
  let activeDecisions: RemotePendingDecision[] = [
    {
      id:                    'q_stale_migration',
      kind:                  'question',
      conversationId:        'chat_cardsniper',
      displayConversationId: 'thread_cardsniper',
      title:                 'Run remote D1 migration 0015_visual_match_learning.sql',
      questions:             [{ header: 'MIGRATION', question: 'Run 0015 migration on remote D1?', options: [{ label: 'Done' }] }] as unknown as RemotePendingDecision['questions'],
      createdAt:             String(baseTs + 350_000),
      createdAtMs:           baseTs + 350_000,
    },
    {
      id:                    'q_stale_older',
      kind:                  'question',
      conversationId:        'chat_cardsniper',
      displayConversationId: 'thread_cardsniper',
      title:                 'Load unpacked chrome extension',
      questions:             [{ header: 'LOAD EXTENSION', question: 'Load unpacked?', options: [{ label: 'Done' }] }] as unknown as RemotePendingDecision['questions'],
      createdAt:             String(baseTs + 100_000),
      createdAtMs:           baseTs + 100_000,
    },
    {
      id:                    'q_fresh_deploy',
      kind:                  'question',
      conversationId:        'thread_ripple',
      displayConversationId: 'thread_ripple',
      title:                 'Select RippleCore rollout target',
      questions:             [{
        header:   'ROLLOUT',
        question: 'Which environment should receive build e231134b?',
        options:  [
          { label: 'Canary 10%', description: 'Roll out to internal orgs first' },
          { label: 'Full Production', description: 'Promote immediately to all workspaces' },
        ],
      }] as unknown as RemotePendingDecision['questions'],
      createdAt:   String(baseTs + 90_000),
      createdAtMs: baseTs + 90_000,
    },
    {
      id:                    'a_fresh_prod',
      kind:                  'approval',
      conversationId:        'thread_ripple',
      displayConversationId: 'thread_ripple',
      title:                 'Deploy Worker v2026.12.15 to production',
      description:           'Applies 0 migrations and promotes release tag v2026.12.15.',
      createdAt:             String(baseTs + 95_000),
      createdAtMs:           baseTs + 95_000,
    },
    {
      id:                    'q_optional_dismiss',
      kind:                  'question',
      conversationId:        'thread_ripple',
      displayConversationId: 'thread_ripple',
      title:                 'Optional post-release note?',
      questions:             [{ header: 'NOTE', question: 'Add release note?', options: [{ label: 'Skip' }] }] as unknown as RemotePendingDecision['questions'],
      createdAt:             String(baseTs + 98_000),
      createdAtMs:           baseTs + 98_000,
    },
  ];

  const hbStateByThread = new Map<string, RemoteHeartbeatStatus>([
    ['thread_hb', {
      threadId:        'thread_hb',
      enabled:         true,
      intervalMinutes: 15,
      message:         'Check prod health endpoint and report regressions',
      nextAt:          Date.now() + 900_000,
      startedAt:       baseTs,
      expiresAt:       null,
      paused:          false,
      actor:           'human',
      defaultMessage:  'Continue checking progress.',
    }],
  ]);

  beforeAll(async() => {
    auth = new RemoteAccessAuth(new MemoryStorage());
    await auth.initialize();
    await auth.updateConfig({ requireTailscaleLogin: false });
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'seth@example.com');

    tabs = new RemoteTabRegistry({ sendCommand: () => true });
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_cardsniper',
      updatedAt:   Date.now(),
      tabs:        [
        {
          tabId:           'tab_cardsniper',
          title:           'CardSniper',
          backendThreadId: 'thread_cardsniper',
          chatThreadId:    'chat_cardsniper',
          active:          true,
          pinned:          false,
          agentId:         'sulla-desktop',
          running:         false,
          lastAccessedAt:  Date.now(),
        },
        {
          tabId:           'tab_ripple',
          title:           'RippleCore Release',
          backendThreadId: 'thread_ripple',
          chatThreadId:    'chat_ripple',
          active:          false,
          pinned:          false,
          agentId:         'sulla-desktop',
          running:         false,
          lastAccessedAt:  Date.now() - 10_000,
        },
        {
          tabId:           'tab_hb',
          title:           'Heartbeat Monitor',
          backendThreadId: 'thread_hb',
          chatThreadId:    'chat_hb',
          active:          false,
          pinned:          false,
          agentId:         'sulla-desktop',
          running:         false,
          lastAccessedAt:  Date.now() - 20_000,
        },
      ],
    });

    channel = new FakeChannel();
    const history: RemoteHistoryStore = {
      isReady:            () => true,
      listRecentChats:    async() => [],
      loadThreadMessages: async(ids) => {
        for (const id of ids) {
          const found = threadMessages.get(id);
          if (found) return found;
        }
        return [];
      },
      getLatestUserMessageTimestamp: async(ids) => {
        let best = 0;
        for (const id of ids) {
          const list = threadMessages.get(id) ?? [];
          for (let i = list.length - 1; i >= 0; i--) {
            if (list[i].role === 'user') {
              best = Math.max(best, Number(list[i].createdAt || 0));
              break;
            }
          }
        }
        return best;
      },
      appendUserMessage: async(ids, msg) => {
        for (const id of ids) {
          if (threadMessages.has(id)) {
            threadMessages.get(id)!.push(msg);
            return;
          }
        }
      },
      updateTitle: async() => undefined,
    };

    const decisions: RemoteDecisionBroker = {
      listPending: async() => activeDecisions,
      resolve:     async({ id }) => {
        activeDecisions = activeDecisions.filter(d => d.id !== id);
        return { accepted: true };
      },
    };
    const agents: RemoteAgentsCatalog = {
      listAgents: async() => [{ id: 'sulla-desktop', name: 'Sulla (Default)' }],
    };
    const sleepHold: RemoteSleepHold = {
      acquire: () => undefined,
      release: () => undefined,
    };
    const heartbeat: RemoteHeartbeatController = {
      get: async(threadId) => hbStateByThread.get(threadId) ?? {
        threadId,
        enabled:         false,
        intervalMinutes: 15,
        message:         'Continue checking progress.',
        nextAt:          null,
        startedAt:       null,
        expiresAt:       null,
        paused:          false,
        actor:           null,
        defaultMessage:  'Continue checking progress.',
      },
      set: async(threadId, input) => {
        const next: RemoteHeartbeatStatus = {
          threadId,
          enabled:         input.intervalMinutes !== null,
          intervalMinutes: input.intervalMinutes ?? 15,
          message:         input.message ?? 'Continue checking progress.',
          nextAt:          input.intervalMinutes ? Date.now() + input.intervalMinutes * 60_000 : null,
          startedAt:       Date.now(),
          expiresAt:       input.expiresAt ?? null,
          paused:          false,
          actor:           'human',
          defaultMessage:  'Continue checking progress.',
        };
        hbStateByThread.set(threadId, next);
        return next;
      },
    };

    const chat = new RemoteChatBridge(
      () => channel,
      history,
      decisions,
      agents,
      tabs,
      sleepHold,
      {
        inspectThread: async({ backendThreadId }) => {
          const hb = hbStateByThread.get(backendThreadId);
          if (hb?.enabled && !hb.paused) {
            return { state: 'waiting', label: `Heartbeat armed (${ hb.intervalMinutes }m)`, detail: hb.message };
          }
          return { state: 'idle', label: 'Inactive' };
        },
      },
    );

    const tsSnapshot: TailscaleStatusSnapshot = {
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

    server = new RemoteAccessServer({
      auth,
      tabs,
      chat,
      heartbeat,
      staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
      getTailscaleStatus: () => tsSnapshot,
      getAppVersion:      () => '1.7.6-qa',
    });
    const serverPort = await server.start(0);
    proxy = await startTailscaleServeTestProxy(serverPort);
    await auth.updateConfig({ httpsPort: proxy.port });

    browser = await launchQaBrowser();
    context = await browser.newContext({
      viewport:          { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch:          true,
      isMobile:          true,
      ignoreHTTPSErrors: true,
      serviceWorkers:    'block',
      permissions:       ['clipboard-read', 'clipboard-write'],
    });
    page = await context.newPage();
    page.on('pageerror', err => pageErrors.push(String(err)));
    page.on('console', (msg) => {
      if (msg.type() === 'error') consoleErrors.push(msg.text());
    });
    page.on('response', (res) => {
      if (res.status() >= 400 && !res.url().includes('/auth/status')) {
        failedRequests.push(`${ res.status() } ${ res.url() }`);
      }
    });
  }, 30_000);

  afterAll(async() => {
    await context?.close().catch(() => undefined);
    await browser?.close().catch(() => undefined);
    await proxy?.close().catch(() => undefined);
    await server?.stop().catch(() => undefined);
  });

  it('passes end-to-end iPhone UX walkthrough with zero false flashes, readable markdown, copy buttons, live streaming, and zero overflow', async() => {
    // 1. Pair & Settings diagnostics
    await page.goto(`${ proxy.baseUrl }/`, { waitUntil: 'networkidle' });
    await page.locator('#pair-device').fill("Seth's iPhone");
    await page.locator('#pair-token').fill(auth.getPairingToken());
    await page.locator('form[data-form="pair"] button[type="submit"]').click();

    await page.locator('[data-action="refresh-pwa"]').waitFor({ state: 'visible' });
    expect(await page.locator('[data-action="refresh-pwa"]').textContent()).toContain('v39');
    await capture(page, '01-settings.png');

    await page.locator('[data-action="close-settings"]').click();
    await page.locator('#transcript').waitFor({ state: 'visible' });

    // Wait for initial CardSniper messages to render & scroll to latest
    await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 10_000 })
      .toContain('Done — v1.6 (32e8fe61) is live in production on bragduel.com.');

    // 2. Verify NO false flashing "Needs your input" on CardSniper, even across live WS broadcasts
    channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_other_noop', kind: 'progress', content: 'noop' } });
    // Trigger explicit server broadcastTabs cycle via tab update
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_cardsniper',
      updatedAt:   Date.now(),
      tabs:        tabs.listTabs().map(t => ({ ...t })),
    });
    await page.waitForTimeout(300);

    expect(await page.locator('#decisions-slot .decisions-dock').count()).toBe(0);
    expect(await page.locator('.state-icon.needs_you').count()).toBe(0);
    expect(await page.locator('.tab-picker-btn-sub').textContent()).not.toContain('Needs your input');
    expect(await page.locator('#activity-bar').isVisible()).toBe(false);

    // Check transcript takes substantial viewport space & no horizontal overflow
    const csMetrics = await page.evaluate(() => {
      const tr = document.getElementById('transcript');
      const rect = tr?.getBoundingClientRect();
      return {
        scrollWidth:  document.documentElement.scrollWidth,
        innerWidth:   window.innerWidth,
        trHeight:     rect?.height ?? 0,
        viewportH:    window.innerHeight,
        scrollBottom: tr ? (tr.scrollHeight - tr.scrollTop - tr.clientHeight) : 999,
      };
    });
    expect(csMetrics.scrollWidth).toBeLessThanOrEqual(csMetrics.innerWidth);
    expect(csMetrics.trHeight / csMetrics.viewportH).toBeGreaterThanOrEqual(0.55);
    expect(csMetrics.scrollBottom).toBeLessThanOrEqual(40);

    // Verify full vertical viewport fill when keyboard is closed and 3x menu dropdown caret
    const layoutMetrics = await page.evaluate(() => {
      const shell = document.getElementById('app')?.getBoundingClientRect();
      const chev = document.querySelector('.tab-select-chev');
      const chevStyle = chev ? getComputedStyle(chev) : null;
      return {
        shellTop:     shell?.top ?? -1,
        shellBottom:  shell?.bottom ?? -1,
        shellHeight:  shell?.height ?? 0,
        innerHeight:  window.innerHeight,
        kbOpen:       document.documentElement.classList.contains('kb-open'),
        vvhInline:    document.documentElement.style.getPropertyValue('--vvh'),
        chevFontSize: chevStyle?.fontSize ?? '',
      };
    });
    expect(layoutMetrics.kbOpen).toBe(false);
    expect(layoutMetrics.vvhInline).toBe('');
    expect(layoutMetrics.shellTop).toBe(0);
    expect(layoutMetrics.shellBottom).toBe(layoutMetrics.innerHeight);
    expect(layoutMetrics.shellHeight).toBe(layoutMetrics.innerHeight);
    expect(layoutMetrics.chevFontSize).toBe('36px');

    // Simulate iOS 18/26 standalone safe-area-inset-top shortfall (screen=874, innerHeight=812) and verify full-height fill
    const iosFill = await page.evaluate(async() => {
      const { TranscriptScroller } = await new Function('return import("/scroller.js?v=39")')();
      const scroller = new TranscriptScroller();
      const origUA = navigator.userAgent;
      const origStandalone = (navigator as any).standalone;
      const origScreen = window.screen;
      const origInnerW = window.innerWidth;
      const origInnerH = window.innerHeight;
      Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_3 like Mac OS X)', configurable: true });
      Object.defineProperty(navigator, 'standalone', { value: true, configurable: true });
      Object.defineProperty(window, 'screen', { value: { width: 402, height: 874 }, configurable: true });
      Object.defineProperty(window, 'innerWidth', { value: 402, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 812, configurable: true });
      try {
        return {
          closed: scroller.standaloneFullHeight(812, false),
          kbOpen: scroller.standaloneFullHeight(812, true),
          noGap:  scroller.standaloneFullHeight(874, false),
        };
      } finally {
        Object.defineProperty(navigator, 'userAgent', { value: origUA, configurable: true });
        Object.defineProperty(navigator, 'standalone', { value: origStandalone, configurable: true });
        Object.defineProperty(window, 'screen', { value: origScreen, configurable: true });
        Object.defineProperty(window, 'innerWidth', { value: origInnerW, configurable: true });
        Object.defineProperty(window, 'innerHeight', { value: origInnerH, configurable: true });
      }
    });
    expect(iosFill).toEqual({ closed: 874, kbOpen: 0, noGap: 0 });
    await capture(page, '02-cardsniper-clean.png');

    // 3. Rich Markdown readability & Copy button
    const transcriptText = (await page.locator('#transcript').textContent()) || '';
    expect(transcriptText).not.toContain('file:///');
    expect(await page.locator('#transcript .md-file-ref').textContent()).toBe('PROJECT.md');
    expect(await page.locator('#transcript .md-link').getAttribute('href')).toBe('https://github.com/dataripple-org/ripplecore-frontend-react-v3/pull/1792');
    expect(await page.locator('#transcript table.md-table').first().locator('thead th').count()).toBe(4);
    expect(await page.locator('#transcript table.md-table').first().locator('tbody tr').count()).toBe(3);

    // 3c. Horizontal rules render as <hr class="md-hr"> and wide/prose tables stack without off-screen blank boxes
    expect(await page.locator('#transcript hr.md-hr').count()).toBeGreaterThanOrEqual(1);
    const scorecardTable = page.locator('#transcript table.md-table-stacked').nth(1);
    await scorecardTable.scrollIntoViewIfNeeded();
    await capture(page, '03b-scorecard-stacked.png');
    const scorecardMetrics = await scorecardTable.evaluate((tbl) => {
      const wrap = tbl.closest('.md-table-wrap');
      const longCell = tbl.querySelector('td.md-cell-long');
      const rect = tbl.getBoundingClientRect();
      const longRect = longCell?.getBoundingClientRect();
      const firstRow = tbl.querySelector('tbody tr');
      const commitVal = firstRow?.querySelector('td[data-label="Commit"] .md-cell-val');
      const commitCode = firstRow?.querySelector('td[data-label="Commit"] code.md-code');
      const scansVal = firstRow?.querySelector('td[data-label="Live Scans"] .md-cell-val');
      const quotaVal = firstRow?.querySelector('td[data-label="Quota Left"] .md-cell-val');
      return {
        wrapOverflowX:   wrap ? wrap.scrollWidth - wrap.clientWidth : 0,
        tableRight:      Math.round(rect.right),
        longWidth:       longRect ? Math.round(longRect.width) : 0,
        longLabel:       longCell?.getAttribute('data-label') || '',
        innerWidth:      window.innerWidth,
        hasScansVal:     Boolean(scansVal),
        scansHeight:     scansVal ? Math.round(scansVal.getBoundingClientRect().height) : 999,
        commitCodeWidth: commitCode ? Math.round(commitCode.getBoundingClientRect().width) : 999,
        commitLeft:      commitVal ? Math.round(commitVal.getBoundingClientRect().left) : -1,
        scansLeft:       scansVal ? Math.round(scansVal.getBoundingClientRect().left) : -2,
        quotaLeft:       quotaVal ? Math.round(quotaVal.getBoundingClientRect().left) : -3,
      };
    });
    expect(scorecardMetrics.wrapOverflowX).toBeLessThanOrEqual(1);
    expect(scorecardMetrics.tableRight).toBeLessThanOrEqual(scorecardMetrics.innerWidth);
    expect(scorecardMetrics.longWidth).toBeGreaterThanOrEqual(300);
    expect(scorecardMetrics.longLabel).toBe('What Happened');
    expect(scorecardMetrics.hasScansVal).toBe(true);
    expect(scorecardMetrics.scansHeight).toBeLessThanOrEqual(32);
    expect(scorecardMetrics.commitCodeWidth).toBeGreaterThan(30);
    expect(scorecardMetrics.commitCodeWidth).toBeLessThan(120);
    expect(Math.abs(scorecardMetrics.commitLeft - scorecardMetrics.scansLeft)).toBeLessThanOrEqual(2);
    expect(Math.abs(scorecardMetrics.commitLeft - scorecardMetrics.quotaLeft)).toBeLessThanOrEqual(2);

    const sideStripeViolations = await page.evaluate(() => {
      const els = [...document.querySelectorAll('.msg, .reply-chip, .trace-row')];
      return els.filter((el) => {
        const cs = getComputedStyle(el);
        return parseFloat(cs.borderLeftWidth || '0') > 1;
      }).length;
    });
    expect(sideStripeViolations).toBe(0);

    // Scroll to the heading / file-ref / table / code block for visual screenshot + test Copy button
    await page.locator('#transcript .md-file-ref').first().scrollIntoViewIfNeeded();
    await capture(page, '03-rich-markdown-table-code.png');
    const copyBtn = page.locator('#transcript .md-copy-btn').first();
    await copyBtn.scrollIntoViewIfNeeded();
    await copyBtn.click();
    await expect.poll(async() => await copyBtn.textContent() || '').toContain('Copied');
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    expect(clipboardText).toContain('npx wrangler d1 migrations apply betapp-db --remote');
    expect(await page.locator('#transcript .msg-meta-tray').count()).toBe(0);

    // 3a. Tap-to-expand concise date/time + Copy tray under borderless centered assistant posts (accordion toggle)
    const assistantMsg = page.locator('#transcript .msg.assistant', { hasText: 'Running the remote D1 migration' }).first();
    await assistantMsg.scrollIntoViewIfNeeded();
    const borderMetrics = await assistantMsg.evaluate((el) => {
      const cs = getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const trRect = document.getElementById('transcript')?.getBoundingClientRect();
      return {
        borderLeft:   cs.borderLeftWidth,
        borderRight:  cs.borderRightWidth,
        borderBottom: cs.borderBottomStyle,
        leftGap:      trRect ? Math.round(rect.left - trRect.left) : -1,
        rightGap:     trRect ? Math.round(trRect.right - rect.right) : -1,
      };
    });
    expect(borderMetrics.borderLeft).toBe('0px');
    expect(borderMetrics.borderRight).toBe('0px');
    expect(borderMetrics.borderBottom).toBe('solid');
    expect(Math.abs(borderMetrics.leftGap - borderMetrics.rightGap)).toBeLessThanOrEqual(2);
    await assistantMsg.click();
    const asstTray = page.locator('#transcript .msg-meta-tray.assistant');
    await asstTray.waitFor({ state: 'visible' });
    expect(await page.locator('#transcript .msg-meta-tray').count()).toBe(1);
    expect((await asstTray.locator('.msg-meta-time').textContent())?.trim()).toMatch(/\d{1,2}:\d{2}/);
    const trayCopyBtn = asstTray.locator('[data-action="copy-msg"]');
    await trayCopyBtn.click();
    await expect.poll(async() => await trayCopyBtn.textContent() || '').toContain('Copied');
    expect(await page.locator('#transcript .msg-meta-tray').count()).toBe(1);
    const msgClipboard = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    expect(msgClipboard).toContain('Running the remote D1 migration');

    // Reply action populates "Replying to" chip above composer, supports cancel, and sends > quote format
    await asstTray.locator('[data-action="reply-msg"]').click();
    await page.locator('.reply-chip').waitFor({ state: 'visible' });
    expect(await page.locator('.reply-chip-text').textContent()).toContain('Running the remote D1 migration');
    expect(await page.locator('#transcript .msg-meta-tray').count()).toBe(0);
    await page.locator('[data-action="clear-reply"]').click();
    expect(await page.locator('.reply-chip').count()).toBe(0);

    const finalMsg = page.locator('#transcript .msg.assistant', { hasText: 'Done — v1.6' }).first();
    await finalMsg.click();
    await page.locator('#transcript .msg-meta-tray [data-action="reply-msg"]').click();
    await page.locator('.reply-chip').waitFor({ state: 'visible' });
    await page.locator('#composer-input').fill('Confirming migration status');
    await page.locator('.composer button[type="submit"]').click();
    await expect.poll(async() => await page.locator('#transcript .msg-reply-body', { hasText: 'Confirming migration status' }).count()).toBe(1);
    expect(await page.locator('.reply-chip').count()).toBe(0);
    expect(await page.locator('#transcript .msg-reply-quote').last().textContent()).toContain('Done — v1.6');
    const sentContent = (s?: { payload: Record<string, unknown> }): unknown => (s?.payload as { data?: { content?: unknown } } | undefined)?.data?.content;
    const sentQuote = [...channel.sent].reverse().find(s => typeof sentContent(s) === 'string' && String(sentContent(s)).includes('Confirming migration status'));
    expect(String(sentContent(sentQuote) || '')).toMatch(/^> Done — v1\.6.*\n\nConfirming migration status$/);
    channel.emitInbound('sulla-desktop', { type: 'transfer_data', data: { thread_id: 'thread_cardsniper', content: 'graph_execution_complete' } });
    await expect.poll(async() => await page.locator('.tab-picker-btn-sub').textContent() || '').toBe('Inactive');

    const userMsg = page.locator('#transcript .msg.user', { hasText: 'Run this yourself' }).first();
    await userMsg.click();
    expect(await page.locator('#transcript .msg-meta-tray.user').count()).toBe(1);
    expect(await page.locator('#transcript .msg-meta-tray.assistant').count()).toBe(0);
    await userMsg.click();
    expect(await page.locator('#transcript .msg-meta-tray').count()).toBe(0);

    // 3b. Collapsed proactive background-agent card + folded >8-line code/script block
    const proactiveCard = page.locator('#transcript details.proactive-card').first();
    await proactiveCard.scrollIntoViewIfNeeded();
    expect(await proactiveCard.getAttribute('open')).toBeNull();
    expect((await proactiveCard.locator('.proactive-title').textContent())?.trim()).toBe('advisor');
    expect(await proactiveCard.locator('.proactive-body').isVisible()).toBe(false);
    const proactiveBox = await proactiveCard.boundingBox();
    expect(proactiveBox?.height ?? 999).toBeLessThan(64);
    await proactiveCard.locator('summary.proactive-summary').click();
    expect(await proactiveCard.locator('.proactive-body').isVisible()).toBe(true);
    expect(await proactiveCard.locator('.proactive-body').textContent()).toContain('parseClefNoul');
    await proactiveCard.locator('summary.proactive-summary').click();
    expect(await proactiveCard.locator('.proactive-body').isVisible()).toBe(false);

    const foldedCode = page.locator('#transcript details.md-pre-fold').first();
    await foldedCode.scrollIntoViewIfNeeded();
    expect(await foldedCode.getAttribute('open')).toBeNull();
    expect(await foldedCode.locator('pre.md-pre').isVisible()).toBe(false);
    const foldedCopy = foldedCode.locator('.md-copy-btn');
    await foldedCopy.click();
    await expect.poll(async() => await foldedCopy.textContent() || '').toContain('Copied');
    expect(await foldedCode.getAttribute('open')).toBeNull();
    const foldedClipboard = await page.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    expect(foldedClipboard).toContain('LONG_SCRIPT_LINE_10');
    await foldedCode.locator('summary.md-pre-bar').click();
    expect(await foldedCode.locator('pre.md-pre').isVisible()).toBe(true);
    await foldedCode.locator('summary.md-pre-bar').click();

    // 4. Tab dropdown stability under WS updates + View & Text resize
    await page.locator('.tab-picker-btn').click();
    await page.locator('.tab-dropdown-menu').waitFor({ state: 'visible' });
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_cardsniper',
      updatedAt:   Date.now(),
      tabs:        tabs.listTabs().map(t => ({ ...t })),
    });
    await page.waitForTimeout(250);
    expect(await page.locator('.tab-dropdown-menu').isVisible()).toBe(true);

    const dropdownItems = await page.locator('.tab-dropdown-item .tab-dropdown-sub').allTextContents();
    expect(dropdownItems[0]).toBe('Inactive');
    expect(dropdownItems[1]).toContain('Needs you');
    expect(dropdownItems[2]).toContain('Heartbeat armed (15m)');
    await capture(page, '04-tab-dropdown-open.png');

    // Test font size + and View density switching (Brief -> Detailed -> Standard)
    const sizeBefore = await page.locator('#text-size-val').textContent();
    await page.locator('[data-action="text-size-up"]').click();
    expect(await page.locator('#text-size-val').textContent()).not.toBe(sizeBefore);

    await page.locator('.tab-dropdown-menu [data-action="set-detail-level"][data-level="detailed"]').click();
    expect(await page.locator('#transcript .trace-row').count()).toBeGreaterThan(0);

    await page.locator('.tab-dropdown-menu [data-action="set-detail-level"][data-level="brief"]').click();
    expect(await page.locator('#transcript .trace-row').count()).toBe(0);
    expect(await page.locator('#transcript details.proactive-card').count()).toBe(0);
    expect(await page.locator('#transcript').textContent()).toContain('Done — v1.6 (32e8fe61) is live in production on bragduel.com.');
    expect(await page.locator('#transcript').textContent()).not.toContain('Running the remote D1 migration');

    await page.locator('.tab-dropdown-menu [data-action="set-detail-level"][data-level="standard"]').click();
    await page.locator('[data-action="close-tab-picker"]').click({ position: { x: 195, y: 780 } });

    // 5. Genuine Decisions dock (collapsed -> expanded -> submit -> hide -> state update)
    await page.locator('.tab-picker-btn').click();
    await page.locator('.tab-dropdown-item[data-tab-id="tab_ripple"]').click();
    await page.locator('.decisions-dock .decisions-bar-toggle').waitFor({ state: 'visible' });
    expect(await page.locator('.decisions-drawer').count()).toBe(0);
    expect(await page.locator('#activity-bar').isVisible()).toBe(false);
    await capture(page, '05-decisions-collapsed.png');

    await page.locator('.decisions-bar-toggle').click();
    await page.locator('.decisions-drawer').waitFor({ state: 'visible' });
    await capture(page, '06-decisions-expanded.png');

    // Submit answer to q_fresh_deploy
    await page.locator('.q-opt[data-option="Canary 10%"]').click();
    await page.locator('[data-action="submit-question"][data-id="q_fresh_deploy"]').click();
    await expect.poll(async() => await page.locator('.decision-card').count()).toBe(2);

    // Approve deployment approval card, leaving only q_optional_dismiss
    await page.locator('[data-action="resolve-decision"][data-id="a_fresh_prod"][data-decision="approved"]').click();
    await expect.poll(async() => await page.locator('.decision-card').count()).toBe(1);

    // Hide q_optional_dismiss locally while server STILL reports needs_you, then verify WS tabs.updated stays clean
    await page.locator('[data-action="dismiss-decision"][data-id="q_optional_dismiss"]').click();
    await expect.poll(async() => await page.locator('#decisions-slot .decisions-dock').count()).toBe(0);
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_ripple',
      updatedAt:   Date.now(),
      tabs:        tabs.listTabs().map(t => ({ ...t })),
    });
    await page.waitForTimeout(200);
    expect(await page.locator('.tab-picker-btn .state-icon.needs_you').count()).toBe(0);
    expect(await page.locator('.tab-picker-btn-sub').textContent()).not.toContain('Needs you');
    expect(await page.locator('#activity-bar').isVisible()).toBe(false);
    activeDecisions = activeDecisions.filter(d => d.id !== 'q_optional_dismiss');

    // 6. Live streaming, styled status bar & zero vanishing replies
    await page.locator('.tab-picker-btn').click();
    await page.locator('.tab-dropdown-item[data-tab-id="tab_cardsniper"]').click();
    await expect.poll(async() => await page.locator('#transcript').textContent() || '')
      .toContain('Done — v1.6 (32e8fe61) is live in production on bragduel.com.');

    await page.locator('#composer-input').fill('Verify production health');
    await page.locator('form[data-form="send"] button[type="submit"]').click();
    await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Verify production health');

    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 'thread_cardsniper', activity: { kind: 'tool', label: 'Checking bragduel.com health...' } },
    });
    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 'thread_cardsniper', kind: 'streaming', content: 'Inspecting edge endpoints...' },
    });
    await page.locator('#activity-bar-main').waitFor({ state: 'visible' });
    await expect.poll(async() => await page.locator('#transcript-streaming').textContent() || '').toContain('Inspecting edge endpoints...');
    await capture(page, '07-live-streaming.png');

    // Emit final completion
    channel.emitInbound('sulla-desktop', {
      type: 'assistant_message',
      data: { thread_id: 'thread_cardsniper', kind: 'progress', content: 'Production health OK — HTTP 200 across all endpoints.' },
    });
    channel.emitInbound('sulla-desktop', {
      type: 'transfer_data',
      data: { thread_id: 'thread_cardsniper', content: 'graph_execution_complete' },
    });
    await expect.poll(async() => await page.locator('#transcript').textContent() || '')
      .toContain('Production health OK — HTTP 200 across all endpoints.');
    expect(await page.locator('#activity-bar').isVisible()).toBe(false);

    // Wait past a silent sync cycle or trigger visibilitychange to confirm reply NEVER vanishes!
    await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
    await page.waitForTimeout(300);
    expect(await page.locator('#transcript').textContent()).toContain('Production health OK — HTTP 200 across all endpoints.');

    // 7. Composer focus & keyboard-height stability
    await page.locator('#composer-input').click();
    await page.locator('#composer-input').fill('Draft message in progress');
    await page.setViewportSize({ width: 390, height: 460 });
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: 'tab_cardsniper',
      updatedAt:   Date.now(),
      tabs:        tabs.listTabs().map(t => ({ ...t })),
    });
    await page.waitForTimeout(200);
    const composerState = await page.evaluate(() => {
      const inp = document.getElementById('composer-input') as HTMLTextAreaElement | null;
      const rect = inp?.getBoundingClientRect();
      return {
        focused:   document.activeElement === inp,
        value:     inp?.value ?? '',
        bottom:    rect?.bottom ?? 9999,
        viewportH: window.innerHeight,
      };
    });
    expect(composerState.focused).toBe(true);
    expect(composerState.value).toBe('Draft message in progress');
    expect(composerState.bottom).toBeLessThanOrEqual(composerState.viewportH);

    // 8. Heartbeat sheet & narrow 320px iPhone SE check
    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('.tab-picker-btn').click();
    await page.locator('.tab-dropdown-item[data-tab-id="tab_hb"]').click();
    await page.locator('#hb-slot button').click();
    await page.locator('.hb-sheet').waitFor({ state: 'visible' });
    await capture(page, '08-heartbeat-sheet.png');
    await page.locator('.hb-sheet [data-action="hb-close"]').click();

    await page.setViewportSize({ width: 320, height: 568 });
    await page.waitForTimeout(150);
    const narrowOverflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    expect(narrowOverflow).toBe(true);

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
    expect(failedRequests).toEqual([]);
  }, 60_000);
});
