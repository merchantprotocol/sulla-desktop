// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { type Browser, type Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { RemoteAccessAuth } from '@pkg/main/remoteWeb/RemoteAccessAuth';
import { RemoteAccessServer } from '@pkg/main/remoteWeb/RemoteAccessServer';
import {
  RemoteChatBridge,
  type RemoteAgentsCatalog,
  type RemoteDecisionBroker,
  type RemoteHistoryStore,
  type RemoteSleepHold,
} from '@pkg/main/remoteWeb/RemoteChatBridge';
import type { RemoteHeartbeatController } from '@pkg/main/remoteWeb/RemoteHeartbeatAdapter';
import { RemoteTabRegistry } from '@pkg/main/remoteWeb/RemoteTabRegistry';
import type { RemoteChatMessage } from '@pkg/shared/remoteAccess';

import {
  FakeChannel,
  HAS_CHROME,
  MemoryStorage,
  createMobileQaContext,
  defaultTailscaleSnapshot,
  launchQaBrowser,
  pairMobilePage,
  startTailscaleServeTestProxy,
} from './RemotePwaQaHarness';

async function installMonotonicTranscriptGuard(page: Page): Promise<void> {
  await page.evaluate(() => {
    const win = window as any;
    win.__monotonicSeen = new Set<string>();
    win.__monotonicViolations = [] as Array<{ marker: string; combinedLen: number }>;

    const check = () => {
      const tr = document.getElementById('transcript');
      if (!tr) return;
      const streaming = document.getElementById('transcript-streaming');
      const bubbles = [...tr.querySelectorAll('.msg.assistant:not(.streaming)')]
        .map(el => (el.textContent || '').trim())
        .filter(t => t.length >= 16);
      const streamText = streaming && streaming.style.display !== 'none' ? (streaming.textContent || '').trim() : '';
      const combined = `${ bubbles.join('\n') }\n${ streamText }`;

      for (const match of combined.matchAll(/SEG-\d{2}_COMMITTED:[^.\n]+\./g)) {
        win.__monotonicSeen.add(match[0]);
      }
      for (const seen of win.__monotonicSeen as Set<string>) {
        if (!combined.includes(seen)) {
          win.__monotonicViolations.push({ marker: seen, combinedLen: combined.length });
        }
      }
    };

    const obs = new MutationObserver(check);
    const root = document.getElementById('app') || document.body;
    obs.observe(root, { childList: true, subtree: true, characterData: true, attributes: true });
    win.__monotonicTimer = setInterval(check, 40);
  });
}

async function startFuzzerServer(initialMessages: RemoteChatMessage[]) {
  const auth = new RemoteAccessAuth(new MemoryStorage());
  await auth.initialize();
  await auth.updateConfig({ requireTailscaleLogin: false });
  auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'seth@example.com');

  const tabs = new RemoteTabRegistry({ sendCommand: () => true });
  tabs.updateSnapshot({
    windowKey:   'main',
    activeTabId: 'tab_fuzz',
    updatedAt:   Date.now(),
    tabs:        [{
      tabId:           'tab_fuzz',
      title:           'CardSniper',
      backendThreadId: 'thread_fuzz',
      chatThreadId:    'chat_fuzz',
      active:          true,
      pinned:          false,
      agentId:         'sulla-desktop',
      running:         false,
      lastAccessedAt:  Date.now(),
    }],
  });

  const channel = new FakeChannel();
  const persisted: RemoteChatMessage[] = [...initialMessages];
  const history: RemoteHistoryStore = {
    isReady:                       () => true,
    listRecentChats:               async() => [],
    loadThreadMessages:            async() => [...persisted],
    getLatestUserMessageTimestamp: async() => {
      for (let i = persisted.length - 1; i >= 0; i--) {
        if (persisted[i].role === 'user') return Number(persisted[i].createdAt || 0);
      }
      return 0;
    },
    appendUserMessage: async(_ids, msg) => { persisted.push(msg); },
    updateTitle:       async() => undefined,
  };
  const decisions: RemoteDecisionBroker = {
    listPending: async() => [],
    resolve:     async() => ({ accepted: true }),
  };
  const agents: RemoteAgentsCatalog = { listAgents: async() => [{ id: 'sulla-desktop', name: 'Sulla (Default)' }] };
  const sleepHold: RemoteSleepHold = { acquire: () => undefined, release: () => undefined };
  const heartbeat: RemoteHeartbeatController = {
    get: async threadId => ({
      threadId,
      enabled:         false,
      intervalMinutes: 15,
      message:         'Continue checking.',
      nextAt:          null,
      startedAt:       null,
      expiresAt:       null,
      paused:          false,
      actor:           null,
      defaultMessage:  'Continue checking.',
    }),
    set: async threadId => ({
      threadId,
      enabled:         false,
      intervalMinutes: 15,
      message:         'Continue checking.',
      nextAt:          null,
      startedAt:       null,
      expiresAt:       null,
      paused:          false,
      actor:           null,
      defaultMessage:  'Continue checking.',
    }),
  };

  const chat = new RemoteChatBridge(() => channel, history, decisions, agents, tabs, sleepHold);
  const server = new RemoteAccessServer({
    auth,
    tabs,
    chat,
    heartbeat,
    staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
    getTailscaleStatus: defaultTailscaleSnapshot,
    getAppVersion:      () => '1.7.6-fuzzer',
  });
  const port = await server.start(0);
  const proxy = await startTailscaleServeTestProxy(port);
  await auth.updateConfig({ httpsPort: proxy.port });
  return {
    server,
    port,
    baseUrl: proxy.baseUrl,
    stop:    async() => {
      await proxy.close().catch(() => undefined);
      await server.stop().catch(() => undefined);
    },
    auth,
    tabs,
    channel,
    persisted,
  };
}

describe.skipIf(!HAS_CHROME)('Mobile PWA Stream Race Fuzzer & Monotonic Visibility QA', () => {
  let browser: Browser;

  beforeAll(async() => {
    browser = await launchQaBrowser();
  }, 30_000);

  afterAll(async() => {
    await browser?.close().catch(() => undefined);
  });

  it('never drops streamed BaseNode segments under stale in-flight polls, delayed Postgres persistence, and rapid tabs.updated on a 3,000-msg thread', async() => {
    const baseTs = Date.now() - 600_000;
    const hugeSeed: RemoteChatMessage[] = [];
    for (let i = 0; i < 2990; i++) {
      hugeSeed.push({
        id:        `seed_${ i }`,
        role:      i % 10 === 0 ? 'user' : i % 3 === 0 ? 'tool' : 'assistant',
        kind:      i % 10 === 0 ? 'user' : i % 3 === 0 ? 'tool' : 'sulla',
        content:   `Historical CardSniper step #${ i }.`,
        createdAt: baseTs + i * 100,
      });
    }
    hugeSeed.push({
      id:        'u_whatnot',
      role:      'user',
      kind:      'user',
      content:   'Have you tested this yourself from whatnot at all?',
      createdAt: Date.now() - 5_000,
    });

    const qa = await startFuzzerServer(hugeSeed);
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Have you tested this yourself');
      await installMonotonicTranscriptGuard(page);

      // Capture the stale pre-seg-12 HTTP response right when poll #1 fires (1..6 only), then hold delivery past completion!
      let releaseStalePoll = null as (() => void) | null;
      let pollCount = 0;
      await page.route('**/api/remote/v1/threads/thread_fuzz/messages*', async(route) => {
        pollCount++;
        if (pollCount === 1) {
          const reqUrl = new URL(route.request().url());
          const staleResponse = await route.fetch({
            url: `http://127.0.0.1:${ qa.port }${ reqUrl.pathname }${ reqUrl.search }`,
          });
          await new Promise<void>((resolve) => { releaseStalePoll = resolve; });
          try { await route.fulfill({ response: staleResponse }); } catch { /* context closed */ }
          return;
        }
        await route.continue();
      });

      // Emit 12 real BaseNode segments (NO progress frames: streaming -> empty streaming_complete -> thinking/tool)
      for (let seg = 1; seg <= 12; seg++) {
        const tag = String(seg).padStart(2, '0');
        const body = seg < 12
          ? `SEG-${ tag }_COMMITTED: Testing live whatnot step ${ seg } across Chrome DOM selectors.`
          : `SEG-12_COMMITTED: Straight answer — Live Whatnot benchmark verified across all 12 segments.`;

        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: {
            thread_id:     'thread_fuzz',
            kind:          'streaming',
            replyStreamId: 'stream_whatnot_1',
            replySegment:  seg,
            content:       body.slice(0, 28),
          },
        });
        await page.waitForTimeout(25);
        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: {
            thread_id:     'thread_fuzz',
            kind:          'streaming',
            replyStreamId: 'stream_whatnot_1',
            replySegment:  seg,
            content:       body,
          },
        });
        await page.waitForTimeout(25);
        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: {
            thread_id:        'thread_fuzz',
            kind:             'streaming_complete',
            replyStreamId:    'stream_whatnot_1',
            replySegment:     seg,
            replyDisposition: seg === 12 ? 'final' : 'interim',
            ...(seg === 12 ? { agentReporting: 'brief' } : { agentReporting: 'standard' }),
            content:          '',
          },
        });

        // Lag Postgres persistence: persist only segments 1..6 synchronously, hold 7..12 until after graph_execution_complete
        if (seg <= 6) {
          qa.persisted.push({
            id:               `pg_seg_${ seg }`,
            role:             'assistant',
            kind:             'sulla',
            replyDisposition: 'interim',
            content:          body,
            createdAt:        Date.now(),
          });
        }
        if (seg === 7) {
          // Trigger an in-flight GET /messages poll while only 1..6 exist in Postgres
          await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
        }
        if (seg < 12) {
          qa.channel.emitInbound('sulla-desktop', {
            type: 'progress',
            data: { thread_id: 'thread_fuzz', phase: 'tool_call', toolName: 'bash' },
          });
          qa.channel.emitInbound('sulla-desktop', {
            type: 'assistant_message',
            data: { thread_id: 'thread_fuzz', kind: 'thinking', content: `Checking step ${ seg }` },
          });
          qa.channel.emitInbound('sulla-desktop', {
            type: 'progress',
            data: { thread_id: 'thread_fuzz', phase: 'tool_result', toolName: 'bash', success: true },
          });
        }
        // Broadcast rapid tabs.updated during streaming
        qa.tabs.updateSnapshot({
          windowKey:   'main',
          activeTabId: 'tab_fuzz',
          updatedAt:   Date.now(),
          tabs:        qa.tabs.listTabs().map(t => ({ ...t })),
        });
      }

      qa.channel.emitInbound('sulla-desktop', {
        type: 'transfer_data',
        data: { thread_id: 'thread_fuzz', content: 'graph_execution_complete' },
      });
      await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 5_000 })
        .toContain('SEG-12_COMMITTED');

      // Release the stale in-flight poll response (which only contained segments 1..6) 300ms after completion
      await page.waitForTimeout(300);
      releaseStalePoll?.();
      await page.waitForTimeout(300);

      // Simulate a >90s multi-minute run: shift Date.now forward 120s and trigger another stale poll (still missing 7..12)
      await page.evaluate(() => {
        const realNow = Date.now.bind(Date);
        Date.now = () => realNow() + 120_000;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(300);

      // Even BEFORE Postgres finishes catching up on segments 7..12, segment 12 MUST still be visible!
      const afterStalePollText = (await page.locator('#transcript').textContent()) || '';
      expect(afterStalePollText).toContain('SEG-12_COMMITTED');

      // Simulate Desktop finishing deferred Postgres writes 1s later and catching up on next sync
      for (let seg = 7; seg <= 12; seg++) {
        const tag = String(seg).padStart(2, '0');
        qa.persisted.push({
          id:               `pg_seg_${ seg }`,
          role:             'assistant',
          kind:             'sulla',
          replyDisposition: seg === 12 ? 'final' : 'interim',
          content:          seg < 12
            ? `SEG-${ tag }_COMMITTED: Testing live whatnot step ${ seg } across Chrome DOM selectors.`
            : `SEG-12_COMMITTED: Straight answer — Live Whatnot benchmark verified across all 12 segments.`,
          createdAt: Date.now(),
        });
      }
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(400);

      const violations = await page.evaluate(() => (window as any).__monotonicViolations);
      expect(violations).toEqual([]);
      const finalText = (await page.locator('#transcript').textContent()) || '';
      expect(finalText).toContain('SEG-12_COMMITTED');
      expect(await page.locator('#transcript .msg.assistant', { hasText: 'SEG-12_COMMITTED' }).count()).toBe(1);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('recovers polling cleanly after a hung Tailscale GET /messages fetch instead of wedging syncing=true forever', async() => {
    const qa = await startFuzzerServer([
      { id: 'u1', role: 'user', kind: 'user', content: 'Test hung fetch recovery', createdAt: Date.now() - 5000 },
      { id: 'a1', role: 'assistant', kind: 'sulla', content: 'Initial reply.', createdAt: Date.now() - 4000 },
    ]);
    const { context, page, pageErrors } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await page.evaluate(() => { (window as any).__SULLA_FETCH_TIMEOUT_MS = 600; });

      // Hang the first silent GET /messages permanently while allowing subsequent requests through
      let reqCount = 0;
      await page.route('**/api/remote/v1/threads/thread_fuzz/messages*', async(route) => {
        reqCount++;
        if (reqCount === 1) {
          await new Promise(() => undefined);
          return;
        }
        await route.continue();
      });

      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(900);

      // Push new reply into Postgres -> next sync MUST fire and succeed cleanly (not wedged at syncing=true)
      qa.persisted.push({
        id:        'a_recovered',
        role:      'assistant',
        kind:      'sulla',
        content:   'Recovered after hung Tailscale fetch.',
        createdAt: Date.now(),
      });
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });

      await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 6_000 })
        .toContain('Recovered after hung Tailscale fetch.');
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('retains committed live segments longer than 90s during multi-minute runs when Postgres lags behind', async() => {
    const qa = await startFuzzerServer([
      { id: 'u_long', role: 'user', kind: 'user', content: 'Run 2.5 minute live test', createdAt: Date.now() - 180_000 },
    ]);
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Run 2.5 minute live test');

      // Emit a live segment, then age its local message timestamp by 150s while Postgres still lags behind
      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_fuzz', kind: 'streaming', content: 'Long-turn live segment from 150s ago.' },
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_fuzz', kind: 'streaming_complete', replyDisposition: 'final', content: '' },
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'transfer_data',
        data: { thread_id: 'thread_fuzz', content: 'graph_execution_complete' },
      });
      await expect.poll(async() => await page.locator('#transcript').textContent() || '')
        .toContain('Long-turn live segment from 150s ago.');

      // Intercept post-150s silent GET /messages returning ONLY persisted history (simulating >60-item live buffer rollover / lag)
      await page.route('**/api/remote/v1/threads/thread_fuzz/messages*', async(route) => {
        await route.fulfill({
          status:      200,
          contentType: 'application/json',
          body:        JSON.stringify({
            threadId:     'thread_fuzz',
            running:      false,
            streaming:    '',
            statusReport: '',
            messages:     [...qa.persisted],
          }),
        });
      });

      // Simulate 150 seconds elapsed by shifting Date.now forward cleanly in the page
      await page.evaluate(() => {
        const realNow = Date.now.bind(Date);
        Date.now = () => realNow() + 150_000;
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await page.waitForTimeout(400);

      expect(await page.locator('#transcript').textContent()).toContain('Long-turn live segment from 150s ago.');
      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('does not re-append older user/assistant bubbles at the bottom when >80 mixed tool+conv rows push them past slice(-80)', async() => {
    const seed = [
      { id: 'u_0', role: 'user' as const, kind: 'user', content: 'Initial baseline prompt', createdAt: Date.now() - 120_000 },
      { id: 'a_0', role: 'assistant' as const, kind: 'sulla', replyDisposition: 'final' as const, content: 'Baseline ready.', createdAt: Date.now() - 110_000 },
    ];
    const qa = await startFuzzerServer(seed);
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Baseline ready.');

      // Send 2 user messages via the PWA composer so both client and server live buffers record them
      const sendViaPwa = async(text: string) => {
        await page.locator('#composer-input').fill(text);
        await page.locator('.composer button[type="submit"]').click();
        await expect.poll(async() => await page.locator('#transcript .msg.user', { hasText: text }).count()).toBe(1);
      };

      await sendViaPwa('Yes, cycle through until 50 passes.');
      await sendViaPwa('50 total scans');

      // Emit 25 BaseNode streaming segments, each persisted alongside 4 tool/thinking trace rows (>125 total rows)
      for (let seg = 1; seg <= 25; seg++) {
        const tag = String(seg).padStart(2, '0');
        const body = `ZOMBIE_TEST_SEG_${ tag }: Progress update step ${ seg }.`;
        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: { thread_id: 'thread_fuzz', kind: 'streaming', replyStreamId: 's_heavy', replySegment: seg, content: body },
        });
        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: {
            thread_id:        'thread_fuzz',
            kind:             'streaming_complete',
            replyStreamId:    's_heavy',
            replySegment:     seg,
            replyDisposition: seg === 25 ? 'final' : 'interim',
            content:          '',
          },
        });
        qa.persisted.push({
          id:        `pg_tool_${ seg }_a`,
          role:      'tool',
          kind:      'tool',
          toolName:  'bash',
          content:   `Running command ${ seg }a`,
          createdAt: Date.now(),
        });
        qa.persisted.push({
          id:        `pg_think_${ seg }`,
          role:      'tool',
          kind:      'thinking',
          content:   `Thinking ${ seg }`,
          createdAt: Date.now(),
        });
        qa.persisted.push({
          id:               `pg_sulla_${ seg }`,
          role:             'assistant',
          kind:             'sulla',
          replyDisposition: seg === 25 ? 'final' : 'interim',
          content:          body,
          createdAt:        Date.now(),
        });
        qa.persisted.push({
          id:        `pg_tool_${ seg }_b`,
          role:      'tool',
          kind:      'tool',
          toolName:  'read_file',
          content:   `Opening file ${ seg }b`,
          createdAt: Date.now(),
        });
        if (seg % 6 === 0) {
          await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
          await page.waitForTimeout(40);
        }
      }

      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_fuzz', activity: { kind: 'status_report' }, content: 'Agent turn in progress' },
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'transfer_data',
        data: { thread_id: 'thread_fuzz', content: 'graph_execution_complete' },
      });
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('ZOMBIE_TEST_SEG_25');

      // Trigger follow-up polls once >125 mixed rows are in Postgres
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(300);

      expect(await page.locator('#transcript .msg.user', { hasText: '50 total scans' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg.assistant', { hasText: 'ZOMBIE_TEST_SEG_01' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg.assistant', { hasText: 'ZOMBIE_TEST_SEG_25' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg:not(#transcript-streaming)').count()).toBe(29);

      const lastMsgText = (await page.locator('#transcript .msg:not(#transcript-streaming)').last().textContent()) || '';
      expect(lastMsgText).toContain('ZOMBIE_TEST_SEG_25');
      expect(await page.locator('#transcript-streaming').isVisible()).toBe(false);

      const metaText = (await page.locator('.activity-meta').textContent()) || '';
      expect(metaText).toBe('Standard · 29');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('sanitizes zombie-tail duplicates returned by an un-restarted server while keeping genuine repeated user messages', async() => {
    const t0 = Date.now() - 300_000;
    const qa = await startFuzzerServer([
      { id: 'seed_1', role: 'user', kind: 'user', content: 'Start card sniper', createdAt: t0 },
    ]);
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      // Build a payload simulating the running v30 server: persisted history + 18 zombie rasst_ + 2 zombie rmsg_ tacked onto the end
      const cleanMessages: any[] = [
        { id: 'pg_u_pass', role: 'user', kind: 'user', content: 'Yes, cycle through until 50 passes.', createdAt: t0 + 1_000 },
        { id: 'pg_u_50', role: 'user', kind: 'user', content: '50 total scans', createdAt: t0 + 5_000 },
        { id: 'rmsg_legit_done_1', role: 'user', kind: 'user', content: 'Done', createdAt: t0 + 10_000 },
        { id: 'pg_a_ack1', role: 'assistant', kind: 'sulla', content: 'Acknowledged first Done.', createdAt: t0 + 15_000 },
        { id: 'rmsg_legit_done_2', role: 'user', kind: 'user', content: 'Done', createdAt: t0 + 60_000 },
      ];
      const zombieAsst: any[] = [];
      for (let i = 1; i <= 25; i++) {
        const tag = String(i).padStart(2, '0');
        const ts = t0 + 70_000 + i * 2_000;
        const msg = {
          id:        `pg_seg_${ tag }`,
          role:      'assistant',
          kind:      'sulla',
          content:   `CLEAN_SEG_${ tag }: Working through step ${ i }.`,
          createdAt: ts,
        };
        cleanMessages.push(msg);
        cleanMessages.push({ id: `pg_tr_${ tag }_1`, role: 'tool', kind: 'tool', content: `Tool ${ i }a`, createdAt: ts + 100 });
        cleanMessages.push({ id: `pg_tr_${ tag }_2`, role: 'tool', kind: 'thinking', content: `Think ${ i }`, createdAt: ts + 200 });
        if (i <= 18) {
          zombieAsst.push({
            id:        `rasst_${ ts + 50 }_deadbeef`,
            role:      'assistant',
            kind:      'sulla',
            content:   msg.content,
            createdAt: ts + 50,
          });
        }
      }
      const zombieUsers = [
        { id: 'rmsg_1797393954639_z1', role: 'user', kind: 'user', content: 'Yes, cycle through until 50 passes.', createdAt: t0 + 1_000 },
        { id: 'rmsg_1797393969860_z2', role: 'user', kind: 'user', content: '50 total scans', createdAt: t0 + 5_000 },
      ];

      await page.route('**/api/remote/v1/threads/thread_fuzz/messages*', async(route) => {
        await route.fulfill({
          status:      200,
          contentType: 'application/json',
          body:        JSON.stringify({
            threadId:     'thread_fuzz',
            running:      true,
            streaming:    '',
            statusReport: 'Scanning',
            messages:     [...cleanMessages, ...zombieAsst, ...zombieUsers],
          }),
        });
      });

      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('CLEAN_SEG_25');

      // Trigger an additional silent sync poll as well
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await page.waitForTimeout(300);

      expect(await page.locator('#transcript .msg.user', { hasText: '50 total scans' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg.user', { hasText: 'Yes, cycle through' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg.assistant', { hasText: 'CLEAN_SEG_01' }).count()).toBe(1);
      expect(await page.locator('#transcript .msg.user', { hasText: 'Done' }).count()).toBe(2);

      const lastMsgText = (await page.locator('#transcript .msg:not(#transcript-streaming)').last().textContent()) || '';
      expect(lastMsgText).toContain('CLEAN_SEG_25');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);
});
