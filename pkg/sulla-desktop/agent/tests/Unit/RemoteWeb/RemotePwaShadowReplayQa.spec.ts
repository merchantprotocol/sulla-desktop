// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { type Browser } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { stripProtocolTags } from '@pkg/agent/utils/stripProtocolTags';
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
  RemotePendingDecision,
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

function runReadOnlySqlJson<T>(selectSql: string): T {
  const wrapped = `BEGIN TRANSACTION READ ONLY; SELECT COALESCE(json_agg(row_to_json(q)), '[]'::json)::text FROM (${ selectSql }) q;`;
  const raw = execFileSync(
    'docker',
    ['exec', 'sulla_postgres', 'psql', '-U', 'sulla', '-d', 'sulla', '-q', '-t', '-A', '-c', wrapped],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15_000 },
  );
  const lines = raw.split('\n').map(l => l.trim()).filter(l => l.startsWith('[') || l.startsWith('{'));
  const jsonLine = lines[lines.length - 1] ?? '[]';
  return JSON.parse(jsonLine) as T;
}

function probeRealPostgres(): boolean {
  try {
    const out = execFileSync(
      'docker',
      ['exec', 'sulla_postgres', 'psql', '-U', 'sulla', '-d', 'sulla', '-t', '-A', '-c', 'SELECT 1'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 4_000 },
    );
    return out.trim() === '1';
  } catch {
    return false;
  }
}

const HAS_REAL_POSTGRES = HAS_CHROME && probeRealPostgres();

interface SnapshotThreadRow {
  id:             string;
  thread_id:      string | null;
  tab_id:         string | null;
  backend_tid:    string | null;
  title:          string | null;
  last_active_at: string | null;
}

interface SnapshotMessageRow {
  id:            string;
  role:          string;
  kind:          string | null;
  content:       string | null;
  created_at_ms: number;
  payload:       Record<string, any> | null;
}

interface SnapshotDecisionRow {
  id:     string;
  status: string;
  record: Record<string, any>;
}

function normalizeSnapshotMessage(row: SnapshotMessageRow, idx: number): RemoteChatMessage | null {
  const m: Record<string, any> = (row.payload && typeof row.payload === 'object') ? row.payload : row;
  if ((m as any).superseded) return null;

  const kind = typeof m?.kind === 'string' && m.kind
    ? m.kind
    : (row.kind || (row.role === 'user' ? 'user' : row.role === 'tool' ? 'tool' : 'sulla'));
  const role: RemoteChatMessage['role'] = kind === 'user'
    ? 'user'
    : (kind === 'tool' || kind === 'thinking')
      ? 'tool'
      : ['sulla', 'streaming', 'html', 'proactive', 'assistant'].includes(kind)
        ? 'assistant'
        : 'system';

  let content = '';
  if (kind === 'proactive') {
    const parts = [m?.headline, m?.body, m?.text, m?.content].filter((v: unknown) => typeof v === 'string' && v.trim());
    if (m?.result && Array.isArray(m.result.items)) {
      const itemsText = m.result.items
        .map((item: any) => [item?.label, item?.report].filter((v: unknown) => typeof v === 'string' && v.trim()).join(': '))
        .filter(Boolean)
        .join('\n');
      content = stripProtocolTags(itemsText || parts.join('\n\n'));
    } else {
      content = stripProtocolTags(parts.join('\n\n'));
    }
  } else if (kind === 'tool') {
    const toolLabel = typeof m?.recordedToolName === 'string' ? m.recordedToolName : (typeof m?.tool === 'string' ? m.tool : 'Tool');
    const desc = typeof m?.desc === 'string' && m.desc.trim() ? m.desc.trim() : '';
    const status = typeof m?.status === 'string' && m.status.trim() ? ` (${ m.status })` : '';
    content = desc ? `${ toolLabel }${ status }: ${ desc }` : `${ toolLabel }${ status }`;
  } else if (kind === 'thinking') {
    if (Array.isArray(m?.thoughts)) content = m.thoughts.filter((t: unknown) => typeof t === 'string').join('\n');
    else if (typeof m?.text === 'string') content = m.text;
  } else if (typeof m?.text === 'string') content = stripProtocolTags(m.text);
  else if (typeof m?.content === 'string') content = stripProtocolTags(m.content);
  else if (typeof m?.message === 'string') content = stripProtocolTags(m.message);
  else if (typeof m?.desc === 'string') content = stripProtocolTags(m.desc);
  else if (typeof row.content === 'string') content = stripProtocolTags(row.content);

  if (!content.trim()) return null;
  return {
    id:        String(m?.id ?? row.id ?? `snap_${ idx }`),
    role,
    kind,
    content,
    createdAt: Number(m?.createdAt ?? m?.timestamp ?? row.created_at_ms ?? Date.now()),
    ...(typeof m?.agentReporting === 'string' && (m.agentReporting === 'brief' || m.agentReporting === 'standard')
      ? { agentReporting: m.agentReporting }
      : {}),
    ...(typeof m?.replyDisposition === 'string' && (m.replyDisposition === 'interim' || m.replyDisposition === 'final')
      ? { replyDisposition: m.replyDisposition }
      : {}),
  };
}

function buildPendingDecisionsFromSnapshot(rows: SnapshotDecisionRow[]): RemotePendingDecision[] {
  const now = Date.now();
  const maxAgeMs = 6 * 60 * 60 * 1000;
  const approvals: RemotePendingDecision[] = [];
  const latestQuestionByConv = new Map<string, { item: Record<string, any>; createdAtMs: number; expiresAtMs: number }>();

  for (const row of rows) {
    if (row.status !== 'pending') continue;
    const item = row.record || {};
    if (item.expiredReason || item.supersededBy) continue;
    if (item.attention === 'dismissed' || item.attention === 'answered') continue;
    if (item.payload?.answeredInChat || item.payload?.autoRetiredByQuestionId) continue;

    const createdAtMs = Number(item.createdAt ?? 0) || 0;
    const expiresAtMs = Number(item.expiresAt ?? 0) || 0;
    if (item.kind === 'question') {
      const convKey = String(item.cardConversationId ?? item.conversationId ?? '');
      const existing = latestQuestionByConv.get(convKey);
      if (!existing || createdAtMs >= existing.createdAtMs) {
        latestQuestionByConv.set(convKey, { item, createdAtMs, expiresAtMs });
      }
      continue;
    }
    if (expiresAtMs > 0 && now >= expiresAtMs) continue;
    approvals.push({
      id:                    String(item.id ?? row.id),
      kind:                  'approval',
      conversationId:        String(item.conversationId ?? ''),
      displayConversationId: String(item.cardConversationId ?? item.conversationId ?? ''),
      title:                 String(item.title ?? item.toolName ?? 'Pending approval'),
      createdAtMs,
    });
  }

  const keptQuestions: RemotePendingDecision[] = [];
  for (const { item, createdAtMs, expiresAtMs } of latestQuestionByConv.values()) {
    if (expiresAtMs > 0 && now >= expiresAtMs && createdAtMs > 0 && (now - createdAtMs) > maxAgeMs) continue;
    keptQuestions.push({
      id:                    String(item.id ?? ''),
      kind:                  'question',
      conversationId:        String(item.conversationId ?? ''),
      displayConversationId: String(item.cardConversationId ?? item.conversationId ?? ''),
      title:                 String(item.title ?? 'Question from Sulla'),
      questions:             Array.isArray(item.questions) ? item.questions : undefined,
      createdAt:             item.createdAt !== undefined ? String(item.createdAt) : undefined,
      createdAtMs,
    });
  }
  return [...approvals, ...keptQuestions];
}

describe.skipIf(!HAS_REAL_POSTGRES)('Pack 5: Read-Only Real-Postgres Shadow Replay QA', () => {
  let browser: Browser;

  beforeAll(async() => {
    browser = await launchQaBrowser();
  }, 30_000);

  afterAll(async() => {
    await browser?.close().catch(() => undefined);
  });

  it('renders top real Postgres threads on 390px and 320px viewports with zero errors, zero raw protocol/file URIs, and zero false needs_you flashes', async() => {
    const threadRows = runReadOnlySqlJson<SnapshotThreadRow[]>(`
      SELECT id, thread_id, tab_id, thread_state->'thread'->>'backendThreadId' AS backend_tid,
             title, last_active_at::text AS last_active_at
      FROM conversation_history
      WHERE type = 'chat'
        AND deleted_at IS NULL
        AND message_count > 5
        AND source IS DISTINCT FROM 'thread-placeholder'
      ORDER BY last_active_at DESC NULLS LAST
      LIMIT 4
    `);
    expect(threadRows.length).toBeGreaterThan(0);

    const messagesById = new Map<string, RemoteChatMessage[]>();
    const tabsList: RemoteChatTabSummary[] = [];

    for (let i = 0; i < threadRows.length; i++) {
      const t = threadRows[i];
      const safeId = t.id.replace(/'/g, "''");
      const rawMsgs = runReadOnlySqlJson<SnapshotMessageRow[]>(`
        SELECT id, role, kind, content,
               COALESCE(FLOOR(EXTRACT(EPOCH FROM created_at) * 1000)::bigint, 0) AS created_at_ms,
               payload
        FROM conversation_messages
        WHERE conversation_id = '${ safeId }' AND deleted_at IS NULL
        ORDER BY position DESC NULLS LAST, seq DESC
        LIMIT 350
      `).reverse();

      const normalized = rawMsgs.map((m, idx) => normalizeSnapshotMessage(m, idx)).filter((m): m is RemoteChatMessage => Boolean(m));
      const backendThreadId = t.backend_tid || t.thread_id || t.id;
      const chatThreadId = t.thread_id || t.id;
      const tabId = t.tab_id || t.id;
      for (const alias of [t.id, backendThreadId, chatThreadId, tabId]) {
        if (alias) messagesById.set(alias, normalized);
      }

      tabsList.push({
        tabId,
        title:           t.title || `Thread ${ i + 1 }`,
        backendThreadId,
        chatThreadId,
        active:          i === 0,
        pinned:          false,
        agentId:         'sulla-desktop',
        running:         false,
        lastAccessedAt:  t.last_active_at ? Date.parse(t.last_active_at) || Date.now() : Date.now(),
      });
    }

    const pendingRows = runReadOnlySqlJson<SnapshotDecisionRow[]>(`
      SELECT id, status, record
      FROM human_decisions
      WHERE status = 'pending'
    `);
    const snapshotDecisions = buildPendingDecisionsFromSnapshot(pendingRows);

    const auth = new RemoteAccessAuth(new MemoryStorage());
    await auth.initialize();
    await auth.updateConfig({ requireTailscaleLogin: false });
    auth.setTailscaleContext('seths-mac.acct-test.n.sulladesktop.com', 'seth@example.com');

    const tabs = new RemoteTabRegistry({ sendCommand: () => true });
    tabs.updateSnapshot({
      windowKey:   'main',
      activeTabId: tabsList[0].tabId,
      updatedAt:   Date.now(),
      tabs:        tabsList,
    });

    const channel = new FakeChannel();
    const history: RemoteHistoryStore = {
      isReady:                       () => true,
      listRecentChats:               async() => [],
      loadThreadMessages:            async(ids) => {
        for (const id of ids) {
          const found = messagesById.get(id);
          if (found) return found;
        }
        return [];
      },
      getLatestUserMessageTimestamp: async(ids) => {
        let best = 0;
        for (const id of ids) {
          const msgs = messagesById.get(id) ?? [];
          for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i].role === 'user') {
              best = Math.max(best, Number(msgs[i].createdAt || 0));
              break;
            }
          }
        }
        return best;
      },
      updateTitle: async() => undefined,
    };
    const decisions: RemoteDecisionBroker = {
      listPending: async() => snapshotDecisions,
      resolve:     async() => ({ accepted: true }),
    };
    const agents: RemoteAgentsCatalog = { listAgents: async() => [{ id: 'sulla-desktop', name: 'Sulla (Default)' }] };
    const sleepHold: RemoteSleepHold = { acquire: () => undefined, release: () => undefined };
    const chat = new RemoteChatBridge(() => channel, history, decisions, agents, tabs, sleepHold);

    const heartbeat: RemoteHeartbeatController = {
      get: async(threadId) => ({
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
      }),
      set: async(threadId) => ({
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
      }),
    };

    const server = new RemoteAccessServer({
      auth,
      tabs,
      chat,
      heartbeat,
      staticDir:          path.resolve(process.cwd(), 'pkg/sulla-desktop/remote-web'),
      getTailscaleStatus: defaultTailscaleSnapshot,
      getAppVersion:      () => '1.7.6-shadow',
    });
    const port = await server.start(0);
    const proxy = await startTailscaleServeTestProxy(port);
    await auth.updateConfig({ httpsPort: proxy.port });
    const { context, page, pageErrors, consoleErrors, failedRequests } = await createMobileQaContext(browser);

    try {
      await pairMobilePage(page, proxy.baseUrl, auth.getPairingToken());

      const remainingAfterFilter = await chat.listPendingDecisions();
      for (let i = 0; i < tabsList.length; i++) {
        const tab = tabsList[i];
        if (i > 0) {
          await page.locator('.tab-picker-btn').click();
          await page.locator(`.tab-dropdown-item[data-tab-id="${ tab.tabId }"]`).click();
        }
        await expect.poll(async() => await page.locator('.tab-picker-btn-label').textContent() || '').toBe(tab.title);
        await page.waitForTimeout(300);

        const text = (await page.locator('#transcript').textContent()) || '';
        expect(text).not.toContain('file:///');
        expect(text).not.toMatch(/<\/?(?:AGENT_CONTINUE|AGENT_DONE|AGENT_WAIT|SULLA_INTERNAL)/i);
        expect(text).not.toContain('⟦SULLA_A2A:');

        const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
        expect(overflow390).toBe(true);

        const ids = [tab.backendThreadId, tab.chatThreadId, tab.tabId];
        const expectedDecisions = remainingAfterFilter.filter(d =>
          ids.includes(d.conversationId) || (d.displayConversationId ? ids.includes(d.displayConversationId) : false),
        );
        if (expectedDecisions.length === 0) {
          expect(await page.locator('.tab-picker-btn .state-icon.needs_you').count()).toBe(0);
          expect(await page.locator('#decisions-slot .decisions-dock').count()).toBe(0);
        }

        await captureQaScreenshot(page, `shadow-0${ i + 1 }-thread-${ i }.png`);
      }

      // Narrow 320px check on the first (most active) real thread
      await page.setViewportSize({ width: 320, height: 568 });
      await page.waitForTimeout(150);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);

      expect(pageErrors).toEqual([]);
      expect(consoleErrors).toEqual([]);
      expect(failedRequests).toEqual([]);
    } finally {
      await context.close();
      await proxy.close().catch(() => undefined);
      await server.stop();
    }
  }, 60_000);
});
