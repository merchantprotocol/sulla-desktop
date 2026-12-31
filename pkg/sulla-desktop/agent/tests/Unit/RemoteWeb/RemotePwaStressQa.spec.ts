// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { type Browser } from 'playwright';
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
import type {
  RemoteChatMessage,
  RemoteChatTabSummary,
  RemoteHeartbeatStatus,
  RemotePendingDecision,
  RemoteTabCommand,
} from '@pkg/shared/remoteAccess';

import {
  FakeChannel,
  HAS_CHROME,
  MemoryStorage,
  captureQaScreenshot,
  createMobileQaContext,
  defaultTailscaleSnapshot,
  launchQaBrowser,
  pairMobilePage,
  startTailscaleServeTestProxy,
} from './RemotePwaQaHarness';

interface HarnessOptions {
  initialTabs:        RemoteChatTabSummary[];
  initialMessages?:   Record<string, RemoteChatMessage[]>;
  initialDecisions?:  RemotePendingDecision[];
  resolveDecision?:   RemoteDecisionBroker['resolve'];
  onRename?:          (id: string, title: string) => void;
  onTabCommand?:      (cmd: RemoteTabCommand, tabs: RemoteTabRegistry) => void;
  initialHeartbeats?: Record<string, RemoteHeartbeatStatus>;
}

async function startQaServer(opts: HarnessOptions) {
  const auth = new RemoteAccessAuth(new MemoryStorage());
  await auth.initialize();
  await auth.updateConfig({ requireTailscaleLogin: false });
  auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'seth@example.com');

  const dispatchedCommands: RemoteTabCommand[] = [];
  let tabs!: RemoteTabRegistry;
  tabs = new RemoteTabRegistry({
    sendCommand: (cmd) => {
      dispatchedCommands.push(cmd);
      queueMicrotask(() => {
        if (opts.onTabCommand) {
          opts.onTabCommand(cmd, tabs);
        } else if (cmd.action === 'open-chat') {
          const nextTabId = `tab_created_${ dispatchedCommands.length }`;
          const cur = tabs.listTabs();
          tabs.updateSnapshot({
            windowKey:   'main',
            activeTabId: nextTabId,
            updatedAt:   Date.now(),
            tabs:        [
              ...cur.map(t => ({ ...t, active: false })),
              {
                tabId:           nextTabId,
                title:           cmd.title || 'New chat',
                backendThreadId: cmd.threadId,
                chatThreadId:    cmd.threadId,
                active:          true,
                pinned:          false,
                agentId:         cmd.agentId || 'sulla-desktop',
                running:         false,
                lastAccessedAt:  Date.now(),
              },
            ],
          });
          tabs.handleCommandResult({ commandId: cmd.commandId, ok: true, tabId: nextTabId, threadId: cmd.threadId });
        } else if (cmd.action === 'close') {
          const remaining = tabs.listTabs().filter(t => t.tabId !== cmd.tabId);
          tabs.updateSnapshot({
            windowKey:   'main',
            activeTabId: remaining[0]?.tabId ?? null,
            updatedAt:   Date.now(),
            tabs:        remaining.map((t, idx) => ({ ...t, active: idx === 0 })),
          });
          tabs.handleCommandResult({ commandId: cmd.commandId, ok: true, tabId: cmd.tabId });
        } else {
          tabs.handleCommandResult({ commandId: cmd.commandId, ok: true, tabId: cmd.tabId });
        }
      });
      return true;
    },
  });
  tabs.updateSnapshot({
    windowKey:   'main',
    activeTabId: opts.initialTabs.find(t => t.active)?.tabId ?? opts.initialTabs[0]?.tabId ?? null,
    updatedAt:   Date.now(),
    tabs:        opts.initialTabs,
  });

  const channel = new FakeChannel();
  const threadMessages = new Map<string, RemoteChatMessage[]>(
    Object.entries(opts.initialMessages ?? {}).map(([k, v]) => [k, [...v]]),
  );
  let decisionsList: RemotePendingDecision[] = [...(opts.initialDecisions ?? [])];
  const hbByThread = new Map<string, RemoteHeartbeatStatus>(Object.entries(opts.initialHeartbeats ?? {}));

  const history: RemoteHistoryStore = {
    isReady:            () => true,
    listRecentChats:    async() => [],
    loadThreadMessages: async(ids) => {
      for (const id of ids) {
        const list = threadMessages.get(id);
        if (list) return list;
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
      if (ids[0]) threadMessages.set(ids[0], [msg]);
    },
    updateTitle: async(id, title) => {
      opts.onRename?.(id, title);
      const next = tabs.listTabs().map(t => (t.tabId === id || t.backendThreadId === id || t.chatThreadId === id ? { ...t, title } : t));
      tabs.updateSnapshot({ windowKey: 'main', activeTabId: tabs.getActiveTabId(), updatedAt: Date.now(), tabs: next });
    },
  };

  const decisions: RemoteDecisionBroker = {
    listPending: async() => decisionsList,
    resolve:     async(input) => {
      if (opts.resolveDecision) return opts.resolveDecision(input);
      decisionsList = decisionsList.filter(d => d.id !== input.id);
      return { accepted: true };
    },
  };
  const agents: RemoteAgentsCatalog = { listAgents: async() => [{ id: 'sulla-desktop', name: 'Sulla (Default)' }] };
  const sleepHold: RemoteSleepHold = { acquire: () => undefined, release: () => undefined };
  const heartbeat: RemoteHeartbeatController = {
    get: async(threadId) => hbByThread.get(threadId) ?? {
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
      hbByThread.set(threadId, next);
      return next;
    },
  };

  const chat = new RemoteChatBridge(() => channel, history, decisions, agents, tabs, sleepHold);
  const server = new RemoteAccessServer({
    auth,
    tabs,
    chat,
    heartbeat,
    staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
    getTailscaleStatus: defaultTailscaleSnapshot,
    getAppVersion:      () => '1.7.6-qa',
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
    threadMessages,
    dispatchedCommands,
    getDecisions: () => decisionsList,
    setDecisions: (next: RemotePendingDecision[]) => { decisionsList = next; },
  };
}

describe.skipIf(!HAS_CHROME)('Mobile PWA Stress & Edge-Case UX QA (Packs 1-4)', () => {
  let browser: Browser;

  beforeAll(async() => {
    browser = await launchQaBrowser();
  }, 30_000);

  afterAll(async() => {
    await browser?.close().catch(() => undefined);
  });

  it('Pack 1: survives mid-stream offline drop, double-tap Send/Submit, failed-send draft preservation, sleep catch-up, and session revocation', async() => {
    const qa = await startQaServer({
      initialTabs: [{
        tabId:           'tab_net',
        title:           'Network Chaos',
        backendThreadId: 'thread_net',
        chatThreadId:    'chat_net',
        active:          true,
        pinned:          false,
        agentId:         'sulla-desktop',
        running:         false,
        lastAccessedAt:  Date.now(),
      }],
      initialMessages: {
        thread_net: [
          { id: 'n_u0', role: 'user', kind: 'user', content: 'Baseline check', createdAt: Date.now() - 20_000 },
          { id: 'n_a0', role: 'assistant', kind: 'sulla', content: 'Ready.', createdAt: Date.now() - 10_000 },
        ],
      },
      initialDecisions: [{
        id:                    'q_doubletap',
        kind:                  'question',
        conversationId:        'thread_net',
        displayConversationId: 'thread_net',
        title:                 'Confirm double-tap protection',
        questions:             [{ header: 'GUARD', question: 'Allow once?', options: [{ label: 'Yes' }] }] as unknown as RemotePendingDecision['questions'],
        createdAt:             String(Date.now()),
        createdAtMs:           Date.now(),
      }],
    });
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());

      // A. Double-tap Submit Answer with 350ms slow route -> strictly 1 POST
      let resolvePostCount = 0;
      await page.route('**/api/remote/v1/decisions/*/resolve', async(route) => {
        resolvePostCount++;
        await new Promise(r => setTimeout(r, 350));
        await route.continue();
      });
      await page.locator('.decisions-bar-toggle').click();
      await page.locator('.q-opt[data-option="Yes"]').click();
      const submitBtn = page.locator('[data-action="submit-question"][data-id="q_doubletap"]');
      await submitBtn.dblclick().catch(() => submitBtn.click());
      await expect.poll(() => qa.getDecisions().length, { timeout: 5_000 }).toBe(0);
      expect(resolvePostCount).toBe(1);
      await page.unroute('**/api/remote/v1/decisions/*/resolve');

      // B. Slow double-tap Send -> strictly 1 POST
      let sendPostCount = 0;
      await page.route('**/api/remote/v1/threads/*/messages', async(route) => {
        if (route.request().method() === 'POST') {
          sendPostCount++;
          await new Promise(r => setTimeout(r, 350));
        }
        await route.continue();
      });
      await page.locator('#composer-input').fill('Slow network prompt');
      const sendBtn = page.locator('form[data-form="send"] button[type="submit"]');
      await sendBtn.click();
      await sendBtn.click({ force: true }).catch(() => undefined);
      await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 5_000 })
        .toContain('Slow network prompt');
      expect(sendPostCount).toBe(1);
      await page.unroute('**/api/remote/v1/threads/*/messages');

      // C. Mid-stream offline drop + reply completed while offline + reconnect
      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_net', activity: { kind: 'tool', label: 'Running check...' } },
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_net', kind: 'streaming', content: 'Halfway stream chunk' },
      });
      await expect.poll(async() => await page.locator('#transcript-streaming').textContent() || '').toContain('Halfway stream chunk');

      await context.setOffline(true);
      qa.threadMessages.get('thread_net')!.push({
        id:        'n_final_offline',
        role:      'assistant',
        kind:      'sulla',
        content:   'Completed cleanly while offline.',
        createdAt: Date.now(),
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'assistant_message',
        data: { thread_id: 'thread_net', kind: 'progress', content: 'Completed cleanly while offline.' },
      });
      qa.channel.emitInbound('sulla-desktop', {
        type: 'transfer_data',
        data: { thread_id: 'thread_net', content: 'graph_execution_complete' },
      });

      await context.setOffline(false);
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('focus')); });
      await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 10_000 })
        .toContain('Completed cleanly while offline.');
      const occurrences = await page.locator('#transcript .msg.assistant', { hasText: 'Completed cleanly while offline.' }).count();
      expect(occurrences).toBe(1);
      expect(await page.locator('#activity-bar').isVisible()).toBe(false);

      // D. Failed POST /messages -> error banner AND draft preserved in #composer-input
      await page.route('**/api/remote/v1/threads/*/messages', async(route) => {
        if (route.request().method() === 'POST') {
          await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Upstream busy' }) });
          return;
        }
        await route.continue();
      });
      await page.locator('#composer-input').fill('Important unsent draft');
      await page.locator('form[data-form="send"] button[type="submit"]').click();
      await page.locator('.error-banner').waitFor({ state: 'visible' });
      expect(await page.locator('#composer-input').inputValue()).toBe('Important unsent draft');
      await page.locator('#composer-input').fill('');
      await page.unroute('**/api/remote/v1/threads/*/messages');

      // E. Sleep catch-up with 50 new messages arriving while backgrounded
      const list = qa.threadMessages.get('thread_net')!;
      const now = Date.now();
      for (let i = 1; i <= 50; i++) {
        list.push({ id: `sleep_${ i }`, role: 'assistant', kind: 'sulla', content: `Catch-up message #${ i }`, createdAt: now + i });
      }
      await page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); });
      await expect.poll(async() => await page.locator('#transcript').textContent() || '', { timeout: 10_000 })
        .toContain('Catch-up message #50');

      // F. Session revocation -> Pair screen + re-pair cleanly
      const sessions = qa.auth.listSessions();
      await qa.auth.revokeSession(sessions[0].sessionId);
      qa.server.disconnectSession(sessions[0].sessionId);
      await page.locator('form[data-form="pair"]').waitFor({ state: 'visible', timeout: 10_000 });
      expect(await page.locator('.error-banner').textContent()).toContain('revoked');

      await page.locator('#pair-device').fill('Re-paired iPhone');
      await page.locator('#pair-token').fill(qa.auth.getPairingToken());
      await page.locator('form[data-form="pair"] button[type="submit"]').click();
      await page.locator('[data-action="close-settings"]').click();
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Catch-up message #50');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors.filter(e => !e.includes('503'))).toEqual([]);
      expect(failedRequests.filter(r => r.status !== 503)).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('Pack 2: enforces cross-thread stream isolation across 6 tabs, scroll-lock reading history, and Inject/Stop transitions', async() => {
    const baseTs = Date.now() - 1_000_000;
    const longHistory: RemoteChatMessage[] = [];
    for (let i = 1; i <= 500; i++) {
      longHistory.push({
        id:        `lh_${ i }`,
        role:      i % 2 === 1 ? 'user' : 'assistant',
        kind:      i % 2 === 1 ? 'user' : 'sulla',
        content:   `Historical turn #${ i } — verifying scroll stability in long Sulla transcripts.`,
        createdAt: baseTs + i * 1000,
      });
    }
    const sixTabs: RemoteChatTabSummary[] = [1, 2, 3, 4, 5, 6].map(n => ({
      tabId:           `tab_${ n }`,
      title:           `Thread ${ n }`,
      backendThreadId: `thread_${ n }`,
      chatThreadId:    `chat_${ n }`,
      active:          n === 1,
      pinned:          false,
      agentId:         'sulla-desktop',
      running:         false,
      lastAccessedAt:  baseTs + (10 - n) * 1000,
    }));

    const qa = await startQaServer({
      initialTabs:     sixTabs,
      initialMessages: {
        thread_1: longHistory,
        thread_2: [{ id: 't2_u1', role: 'user', kind: 'user', content: 'Task two start', createdAt: baseTs }],
        thread_3: [{ id: 't3_u1', role: 'user', kind: 'user', content: 'Task three start', createdAt: baseTs }],
      },
    });
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Historical turn #500');

      // A. Cross-thread stream isolation while on Thread 1
      qa.channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_2', kind: 'streaming', content: 'SECRET_STREAM_THREAD_2' } });
      qa.channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_3', kind: 'streaming', content: 'SECRET_STREAM_THREAD_3' } });
      qa.channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_2', kind: 'progress', content: 'Final reply from Thread Two.' } });
      qa.channel.emitInbound('sulla-desktop', { type: 'transfer_data', data: { thread_id: 'thread_2', content: 'graph_execution_complete' } });
      qa.channel.emitInbound('sulla-desktop', { type: 'assistant_message', data: { thread_id: 'thread_3', kind: 'progress', content: 'Final reply from Thread Three.' } });
      qa.channel.emitInbound('sulla-desktop', { type: 'transfer_data', data: { thread_id: 'thread_3', content: 'graph_execution_complete' } });
      await page.waitForTimeout(200);

      const t1Text = (await page.locator('#transcript').textContent()) || '';
      const t1Stream = (await page.locator('#transcript-streaming').textContent()) || '';
      expect(t1Text).not.toContain('SECRET_STREAM_THREAD_2');
      expect(t1Text).not.toContain('Final reply from Thread Two.');
      expect(t1Stream).toBe('');

      // B. Scroll-lock while reading up in 500-message Thread 1
      await page.evaluate(() => {
        const el = document.getElementById('transcript');
        if (el) {
          el.scrollTop = 1200;
          el.dispatchEvent(new Event('scroll'));
        }
      });
      await expect.poll(async() => await page.locator('#jump-bottom-btn').evaluate(b => !b.classList.contains('hidden'))).toBe(true);
      const lockedScrollBefore = await page.evaluate(() => document.getElementById('transcript')?.scrollTop ?? 0);

      for (let k = 1; k <= 5; k++) {
        qa.threadMessages.get('thread_1')!.push({
          id:        `live_t1_${ k }`,
          role:      'assistant',
          kind:      'sulla',
          content:   `Live incoming update #${ k } while user is reading history`,
          createdAt: Date.now() + k,
        });
        qa.channel.emitInbound('sulla-desktop', {
          type: 'assistant_message',
          data: { thread_id: 'thread_1', kind: 'progress', content: `Live incoming update #${ k } while user is reading history` },
        });
      }
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Live incoming update #5');
      const lockedScrollAfter = await page.evaluate(() => document.getElementById('transcript')?.scrollTop ?? 0);
      expect(Math.abs(lockedScrollAfter - lockedScrollBefore)).toBeLessThanOrEqual(120);
      await captureQaScreenshot(page, 'stress-03-scroll-lock.png');

      await page.locator('#jump-bottom-btn').click();
      await expect.poll(async() => await page.evaluate(() => {
        const el = document.getElementById('transcript');
        return el ? (el.scrollHeight - el.scrollTop - el.clientHeight) : 999;
      })).toBeLessThanOrEqual(40);
      expect(await page.locator('#jump-bottom-btn').evaluate(b => b.classList.contains('hidden'))).toBe(true);

      // Switch to Thread 2 & verify its isolated completion arrived intact
      await page.locator('.tab-picker-btn').click();
      await page.locator('.tab-dropdown-item[data-tab-id="tab_2"]').click();
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('Final reply from Thread Two.');

      // C. Inject & Stop mid-run
      await page.locator('#composer-input').fill('Start long task');
      await page.locator('form[data-form="send"] button[type="submit"]').click();
      await page.locator('[data-action="stop-run"]').waitFor({ state: 'visible' });
      expect(await page.locator('#composer-input').getAttribute('placeholder')).toBe('Follow up…');
      expect(await page.locator('form[data-form="send"] button[type="submit"]').textContent()).toBe('Inject');

      await page.locator('#composer-input').fill('Also check cache headers');
      await page.locator('form[data-form="send"] button[type="submit"]').click();
      await expect.poll(() => qa.channel.sent.some(s => s.payload.type === 'inject_message')).toBe(true);

      await page.locator('[data-action="stop-run"]').click();
      await expect.poll(() => qa.channel.sent.some(s => s.payload.type === 'stop_run')).toBe(true);
      await expect.poll(async() => await page.locator('[data-action="stop-run"]').count()).toBe(0);
      expect(await page.locator('#composer-input').getAttribute('placeholder')).toBe('Message Sulla…');
      expect(await page.locator('#activity-bar').isVisible()).toBe(false);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('Pack 3: handles messy long URLs, JWTs, 10-col tables, XSS strings, extreme font sizes, and 320px/landscape viewports with zero overflow', async() => {
    const longUrl = `https://example.com/api/v2/organizations/${ 'very-long-segment-'.repeat(8) }tail?token=abc_def_ghi`;
    const longJwt = `eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.${ 'aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789'.repeat(4) }.sig123456789`;
    const tenColHeader = '| C1 | C2 | C3 | C4 | C5 | C6 | C7 | C8 | C9 | C10 |';
    const tenColSep = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |';
    const tenColRow = '| Auth | Pass | 12ms | Edge | Worker | D1 | R2 | KV | Durable | Production |';

    const messyMarkdown = [
      '#### Deep Audit Summary & Edge Stress 🚀',
      '',
      `Reference URL: [Live diagnostic endpoint](${ longUrl })`,
      '',
      `Token sample: \`${ longJwt }\``,
      '',
      '- Parent item',
      '  - Child bullet with **bold** and *italic*',
      '    1. Nested numbered detail',
      '',
      tenColHeader,
      tenColSep,
      tenColRow,
      tenColRow,
      '',
      '<script>window.__pwaXss=1;</script><img src="x" onerror="window.__pwaXss=2">',
      '',
      '```ts',
      'Error: Synthetic stack overflow test',
      '    at handleRequest (/very/long/filesystem/path/that/must/scroll/inside/pre/block/server.ts:42:19)',
      '```',
    ].join('\n');

    const baseTs = Date.now() - 120_000;
    const qa = await startQaServer({
      initialTabs: [{
        tabId:           'tab_messy',
        title:           'Messy Stress',
        backendThreadId: 'thread_messy',
        chatThreadId:    'chat_messy',
        active:          true,
        pinned:          false,
        agentId:         'sulla-desktop',
        running:         false,
        lastAccessedAt:  baseTs,
      }],
      initialMessages: {
        thread_messy: [
          { id: 'm_u1', role: 'user', kind: 'user', content: 'Stress test markdown and traces', createdAt: baseTs },
          { id: 'm_t1', role: 'tool', kind: 'tool', toolName: 'bash', status: 'success', content: 'bash (success): npm test', createdAt: baseTs + 1000 },
          { id: 'm_th', role: 'tool', kind: 'thinking', content: 'Analyzing 10-column matrix and XSS sanitization...', createdAt: baseTs + 2000 },
          { id: 'm_sa', role: 'tool', kind: 'subagent', content: 'Spawned QA Reviewer', createdAt: baseTs + 3000 },
          { id: 'm_ex', role: 'tool', kind: 'subagent_exchange', content: 'Reviewer -> Verified 0 regressions', createdAt: baseTs + 4000 },
          { id: 'm_a1', role: 'assistant', kind: 'sulla', replyDisposition: 'interim', content: messyMarkdown, createdAt: baseTs + 5000 },
          { id: 'm_a2', role: 'assistant', kind: 'sulla', replyDisposition: 'final', content: 'All messy edge cases rendered safely. ✅', createdAt: baseTs + 6000 },
        ],
      },
    });
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());
      await expect.poll(async() => await page.locator('#transcript').textContent() || '').toContain('All messy edge cases rendered safely.');

      // XSS safety
      expect(await page.evaluate(() => (window as any).__pwaXss)).toBeUndefined();
      expect(await page.locator('#transcript script').count()).toBe(0);

      // 390x844 overflow check + screenshot
      await page.locator('#transcript h6.md-h').first().scrollIntoViewIfNeeded();
      await captureQaScreenshot(page, 'stress-01-messy-content.png');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // 320x568 iPhone SE narrow overflow check
      await page.setViewportSize({ width: 320, height: 568 });
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // 844x390 landscape overflow check + screenshot
      await page.setViewportSize({ width: 844, height: 390 });
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      await captureQaScreenshot(page, 'stress-02-landscape.png');

      // Font resize min (11px) and max (23px) at 390x844
      await page.setViewportSize({ width: 390, height: 844 });
      await page.locator('.tab-picker-btn').click();
      for (let i = 0; i < 4; i++) {
        const down = page.locator('[data-action="text-size-down"]');
        if (await down.isEnabled()) await down.click();
      }
      expect(await page.locator('#text-size-val').textContent()).toBe('11px');
      expect(await page.locator('[data-action="text-size-down"]').isDisabled()).toBe(true);

      for (let i = 0; i < 8; i++) {
        const up = page.locator('[data-action="text-size-up"]');
        if (await up.isEnabled()) await up.click();
      }
      expect(await page.locator('#text-size-val').textContent()).toBe('23px');
      expect(await page.locator('[data-action="text-size-up"]').isDisabled()).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      // Detailed vs Brief vs Standard
      await page.locator('.tab-dropdown-menu [data-action="set-detail-level"][data-level="detailed"]').click();
      const traceTags = await page.locator('#transcript .trace-tag').allTextContents();
      expect(traceTags).toEqual(expect.arrayContaining(['Tool', 'Thinking', 'Agent', 'Handoff']));

      await page.locator('.tab-dropdown-menu [data-action="set-detail-level"][data-level="brief"]').click();
      expect(await page.locator('#transcript .trace-row').count()).toBe(0);
      expect(await page.locator('#transcript').textContent()).toContain('All messy edge cases rendered safely.');
      expect(await page.locator('#transcript').textContent()).not.toContain('Deep Audit Summary');

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);

  it('Pack 4: validates multi-question cards, 409 expiry cleanup, Heartbeat Custom/Wake-Now/Turn-Off lifecycle, and Tab controls', async() => {
    const renamed: Array<{ id: string; title: string }> = [];
    const qa = await startQaServer({
      initialTabs: [{
        tabId:           'tab_ctrl',
        title:           'Controls QA',
        backendThreadId: 'thread_ctrl',
        chatThreadId:    'chat_ctrl',
        active:          true,
        pinned:          false,
        agentId:         'sulla-desktop',
        running:         false,
        lastAccessedAt:  Date.now(),
      }],
      initialMessages: {
        thread_ctrl: [
          { id: 'c_u1', role: 'user', kind: 'user', content: 'Setup questions and heartbeat', createdAt: Date.now() - 5000 },
          { id: 'c_a1', role: 'assistant', kind: 'sulla', content: 'Ready for your selections.', createdAt: Date.now() - 4000 },
        ],
      },
      initialDecisions: [
        {
          id:                    'q_multi_card',
          kind:                  'question',
          conversationId:        'thread_ctrl',
          displayConversationId: 'thread_ctrl',
          title:                 'Configure rollout & custom notes',
          questions:             [
            {
              header:      'TARGETS',
              question:    'Select deployment regions',
              multiSelect: true,
              options:     [{ label: 'us-east' }, { label: 'eu-west' }, { label: 'ap-south' }],
            },
            {
              header:   'REASON',
              question: 'Enter release note',
              options:  [],
            },
          ] as unknown as RemotePendingDecision['questions'],
          createdAt:   String(Date.now() - 2000),
          createdAtMs: Date.now() - 2000,
        },
        {
          id:                    'q_expired_409',
          kind:                  'question',
          conversationId:        'thread_ctrl',
          displayConversationId: 'thread_ctrl',
          title:                 'Stale worker prompt',
          questions:             [{ header: 'EXPIRED', question: 'Continue stale step?', options: [{ label: 'Proceed' }] }] as unknown as RemotePendingDecision['questions'],
          createdAt:             String(Date.now() - 1000),
          createdAtMs:           Date.now() - 1000,
        },
      ],
      resolveDecision: async(input) => {
        if (input.id === 'q_expired_409') {
          return { accepted: false, reason: 'This request expired because the agent that asked it has ended' };
        }
        qa.setDecisions(qa.getDecisions().filter(d => d.id !== input.id));
        return { accepted: true };
      },
      onRename: (id, title) => renamed.push({ id, title }),
    });
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, qa.baseUrl, qa.auth.getPairingToken());

      // A. Multi-question card empty validation -> pick multiSelect + custom -> submit; then 409 expiry cleanup
      await page.locator('.decisions-bar-toggle').click();
      await page.locator('[data-action="submit-question"][data-id="q_multi_card"]').click();
      expect(await page.locator('.error-banner').textContent()).toContain('Choose an option or type an answer');

      await page.locator('.q-opt[data-id="q_multi_card"][data-option="us-east"]').click();
      await page.locator('.q-opt[data-id="q_multi_card"][data-option="eu-west"]').click();
      await page.locator('input[data-id="q_multi_card"][data-qi="1"]').fill('Hotfix v29 verification');
      await page.locator('[data-action="submit-question"][data-id="q_multi_card"]').click();
      await expect.poll(async() => await page.locator('.decision-card').count()).toBe(1);

      await page.locator('.q-opt[data-id="q_expired_409"][data-option="Proceed"]').click();
      await page.locator('[data-action="submit-question"][data-id="q_expired_409"]').click();
      await expect.poll(async() => await page.locator('#decisions-slot .decisions-dock').count()).toBe(0);
      expect(await page.locator('.error-banner').textContent()).toContain('expired');
      expect(await page.locator('.tab-picker-btn .state-icon.needs_you').count()).toBe(0);

      // B. Heartbeat full lifecycle: Custom 20m + 4h + prompt -> Save -> Wake Now -> Turn Off -> reload persistence
      await page.locator('#hb-slot button').click();
      await page.locator('[data-action="hb-preset"][data-preset="custom"]').click();
      await page.locator('[data-hb-input="custom"]').fill('20');
      await page.locator('[data-action="hb-expiry"][data-expiry="4h"]').click();
      await page.locator('[data-hb-input="message"]').fill('Custom 20m heartbeat ping');
      await page.locator('[data-action="hb-save"]').click();
      await expect.poll(async() => await page.locator('#hb-slot .hb-composer-btn.armed').count()).toBe(1);

      await page.locator('#hb-slot button').click();
      await page.locator('[data-action="hb-wake-now"]').click();
      await expect.poll(() => qa.channel.sent.some(s => s.payload.type === 'user_message' && (s.payload.data as any)?.content === 'Custom 20m heartbeat ping')).toBe(true);
      qa.channel.emitInbound('sulla-desktop', { type: 'transfer_data', data: { thread_id: 'thread_ctrl', content: 'graph_execution_complete' } });

      await page.locator('#hb-slot button').click();
      await page.locator('[data-action="hb-turn-off"]').click();
      await expect.poll(async() => await page.locator('#hb-slot .hb-composer-btn.armed').count()).toBe(0);

      await page.reload({ waitUntil: 'networkidle' });
      await page.locator('#transcript').waitFor({ state: 'visible' });
      expect(await page.locator('#hb-slot .hb-composer-btn.armed').count()).toBe(0);

      // C. Tab actions: Focus Mac, Rename, Close cancel vs confirm, + New Chat
      await page.locator('.tab-picker-btn').click();
      await page.locator('[data-action="focus-tab"]').click();
      await expect.poll(() => qa.dispatchedCommands.some(c => c.action === 'focus')).toBe(true);

      page.once('dialog', async(d) => {
        expect(d.type()).toBe('prompt');
        await d.accept('Renamed QA Thread');
      });
      await page.locator('.tab-picker-btn').click();
      await page.locator('[data-action="rename-tab"]').click();
      await expect.poll(() => renamed.some(r => r.title === 'Renamed QA Thread')).toBe(true);

      await page.locator('.new-chat-btn').click();
      await expect.poll(() => qa.dispatchedCommands.some(c => c.action === 'open-chat')).toBe(true);

      // Close cancel keeps tab; Close confirm removes tab
      page.once('dialog', async d => d.dismiss());
      await page.locator('.tab-picker-btn').click();
      await page.locator('[data-action="close-tab"]').click();
      expect(qa.dispatchedCommands.filter(c => c.action === 'close').length).toBe(0);

      page.once('dialog', async d => d.accept());
      await page.locator('.tab-picker-btn').click();
      await page.locator('[data-action="close-tab"]').click();
      await expect.poll(() => qa.dispatchedCommands.filter(c => c.action === 'close').length).toBe(1);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors.filter(e => !e.includes('409'))).toEqual([]);
      expect(failedRequests.filter(r => r.status !== 409)).toEqual([]);
    } finally {
      await context.close();
      await qa.stop();
    }
  }, 60_000);
});
