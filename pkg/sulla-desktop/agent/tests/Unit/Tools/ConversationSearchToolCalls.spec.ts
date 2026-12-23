// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Epic: "Conversation search finds tool calls" (acceptance S1, S2, S8, S10).
// Drives both tools through their real entry point with a fake search store at
// the edge: the tools' own formatting, error handling and existing actions.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { ToolCallSearchRequestParser } from '@pkg/agent/services/ToolCallSearchRequest';
import type { ToolCallHit, ToolCallSearchOutcome, ToolCallSearchService } from '@pkg/agent/services/ToolCallSearchService';
import { SearchConversationsWorker } from '@pkg/agent/tools/browser/search_conversations';
import { RecallConversationsWorker } from '@pkg/agent/tools/meta/recall_conversations';

afterEach(() => { vi.restoreAllMocks() });

const thread = { threadId: 'agent-job-5-0', conversationId: null, title: 'Fix the login bug', messageCount: 0, jobId: 'job-5', jobLabel: 'Fix the login bug', agentId: 'codex-sol-worker' };
const hit = (overrides: Partial<ToolCallHit> = {}): ToolCallHit => ({
  toolName: 'exec', args: 'command: python3 -c "print(1)"', outcome: 'worked', result: '1', at: '2026-12-09T15:00:00.000Z',
  callId: 'c1', tags: [], source: 'tool_call', provider: null, thread, ...overrides,
});

function fakeService(outcome: ToolCallSearchOutcome | Error, seen: Array<Record<string, unknown>> = []): ToolCallSearchService {
  return {
    searchInput: async(input: Record<string, unknown>) => {
      seen.push(input);
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  } as unknown as ToolCallSearchService;
}

function found(calls: ToolCallHit[], query = 'python3 -c'): ToolCallSearchOutcome {
  const parsed = new ToolCallSearchRequestParser().parse({ query, tool: 'exec' });
  if (!parsed.ok) throw new Error(parsed.message);
  return { ok: true, result: { request: parsed.request, calls, callTotal: calls.length, callTotalIsMinimum: false, conversations: [], conversationTotal: 0, conversationTotalIsMinimum: false, notes: [] } };
}

const emptyHistory = { listRecentConversations: async() => ({ threads: [], scanCapped: false }), readConversation: async() => [] } as any;

describe('recall_conversations search', () => {
  // Story: Calling recall_conversations "search" shows each tool call on readable lines: tool, plain arguments, result, outcome, time and job
  // Asked: 2026-12-15 · Source: acceptance S2
  // Catches: the tool dropping call details or escaping arguments
  it('returns each tool-call hit with tool, plain-text arguments, result, outcome and job', async() => {
    const seen: Array<Record<string, unknown>> = [];
    const tool = new RecallConversationsWorker(emptyHistory, undefined, fakeService(found([hit(), hit({ callId: 'c2', outcome: 'no result recorded', result: '' })]), seen));

    const response = await (tool as any)._validatedCall({ action: 'search', query: 'python3 -c', tool: 'exec', failedOnly: true, excludeConversationIds: ['conv-me'] });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString).toContain('exec');
    expect(response.responseString).toContain('python3 -c "print(1)"');
    expect(response.responseString).not.toContain('\\"');
    expect(response.responseString).toContain('job-5');
    expect(response.responseString).toContain('no result recorded');
    expect(seen[0]).toMatchObject({ tool: 'exec', failedOnly: true, excludeConversationIds: ['conv-me'] });
  });

  // Story: A search problem comes back as a clear message, never a thrown error
  // Asked: 2026-12-15 · Source: acceptance S8
  // Catches: an exception escaping the awaited recall lane
  it('turns a refused query and an unexpected failure into messages', async() => {
    const refused = new RecallConversationsWorker(emptyHistory, undefined, fakeService({ ok: false, message: 'Give a "query", or at least one filter' }));
    const first = await (refused as any)._validatedCall({ action: 'search', query: '' });
    expect(first.successBoolean).toBe(false);
    expect(first.responseString).toContain('query');

    const broken = new RecallConversationsWorker(emptyHistory, undefined, fakeService(new Error('db exploded')));
    const second = await (broken as any)._validatedCall({ action: 'search', query: 'x' });
    expect(second.successBoolean).toBe(false);
    expect(second.responseString).toContain('db exploded');
  });

  // Story: Existing recall_conversations list and read still work
  // Asked: 2026-12-15 · Source: acceptance S10
  // Catches: the new search wiring breaking the old actions or their parameters
  it('still handles list and read, and rejects an unknown action politely', async() => {
    const tool = new RecallConversationsWorker(emptyHistory, undefined, fakeService(new Error('unused')));

    const list = await (tool as any)._validatedCall({ action: 'list', limit: 5 });
    expect(list).toMatchObject({ successBoolean: true });
    expect(list.responseString).toMatch(/No past conversations/i);

    const read = await (tool as any)._validatedCall({ action: 'read', id: 'missing' });
    expect(read.successBoolean).toBe(true);
    expect(read.responseString).toContain('missing');

    const noId = await (tool as any)._validatedCall({ action: 'read' });
    expect(noId.successBoolean).toBe(false);
    const unknown = await (tool as any)._validatedCall({ action: 'bogus' });
    expect(unknown.successBoolean).toBe(false);
  });
});

describe('search_conversations', () => {
  // Story: search_conversations "search" also finds tool calls, alongside the existing title matches
  // Asked: 2026-12-15 · Source: acceptance S1, S10
  // Catches: tool-call hits missing from search_conversations or title matches lost
  it('returns title matches and tool-call hits together', async() => {
    vi.spyOn(ConversationHistoryModel, 'search').mockResolvedValue([{ id: 'conv-1', thread_id: 'thread-1', type: 'chat', title: 'About python', status: 'active', created_at: '2026-12-01T00:00:00Z' } as any]);
    const tool = new SearchConversationsWorker(emptyHistory, fakeService(found([hit()])));

    const response = await (tool as any)._validatedCall({ action: 'search', query: 'python3 -c' });

    expect(response.successBoolean).toBe(true);
    expect(response.responseString).toContain('About python');
    expect(response.responseString).toContain('python3 -c "print(1)"');
  });

  // Story: A filter-only search (no query) works and an unusable request comes back as a message
  // Asked: 2026-12-15 · Source: acceptance S11, S8
  // Catches: empty-query-with-filter refused by the tool, or a thrown error
  it('passes filters through and reports a refused search as a failure message', async() => {
    const seen: Array<Record<string, unknown>> = [];
    vi.spyOn(ConversationHistoryModel, 'search').mockResolvedValue([]);
    const ok = new SearchConversationsWorker(emptyHistory, fakeService(found([hit()], ''), seen));
    const filtered = await (ok as any)._validatedCall({ action: 'search', tool: 'github/git_push', failedOnly: true });
    expect(filtered.successBoolean).toBe(true);
    expect(seen[0]).toMatchObject({ tool: 'github/git_push', failedOnly: true });

    const refused = new SearchConversationsWorker(emptyHistory, fakeService({ ok: false, message: 'Give a "query", or at least one filter' }));
    const bad = await (refused as any)._validatedCall({ action: 'search' });
    expect(bad.successBoolean).toBe(false);
  });

  // Story: Existing search_conversations recent and get still work
  // Asked: 2026-12-15 · Source: acceptance S10
  // Catches: the new search wiring breaking recent/get
  it('still lists recent conversations and reports a missing id for get', async() => {
    vi.spyOn(ConversationHistoryModel, 'getRecent').mockResolvedValue([{ id: 'conv-9', thread_id: 'thread-9', type: 'chat', title: 'Recent one', message_count: 3, created_at: '2026-12-01T00:00:00Z' } as any]);
    const tool = new SearchConversationsWorker(emptyHistory, fakeService(new Error('unused')));

    const recent = await (tool as any)._validatedCall({ action: 'recent', limit: 5 });
    expect(recent.successBoolean).toBe(true);
    expect(recent.responseString).toContain('Recent one');
    expect(recent.responseString).toContain('conv-9');

    const get = await (tool as any)._validatedCall({ action: 'get' });
    expect(get.successBoolean).toBe(false);
  });
});
