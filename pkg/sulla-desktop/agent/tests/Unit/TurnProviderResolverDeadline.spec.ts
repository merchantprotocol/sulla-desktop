// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, expect, it, vi } from 'vitest';

const f = vi.hoisted(() => ({
  withStatementTimeout: vi.fn(async(_ms: number, work: () => Promise<unknown>) => work()),
  findBySlug: vi.fn(),
  resolve: vi.fn(),
}));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { withStatementTimeout: f.withStatementTimeout } }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: f.findBySlug } }));
vi.mock('@pkg/agent/languagemodels', () => ({
  modelDispatchService: { resolve: f.resolve },
  getPrimaryService: vi.fn(), getSubconsciousService: vi.fn(), getServiceByProvider: vi.fn(),
}));

import { TurnProviderResolver } from '@pkg/agent/nodes/TurnProviderResolver';
import { turnAgentDefinitionMemo } from '@pkg/agent/nodes/turnAgentDefinitionMemo';

const provider = { getModel: () => 'fixture' } as any;
const state = () => ({ messages: [{ role: 'user', content: 'hello' }], metadata: { threadId: 't', agentId: 'agent', modelSlot: 'primary' } }) as any;

beforeEach(() => {
  vi.clearAllMocks();
  f.withStatementTimeout.mockImplementation(async(_ms, work) => work());
  f.resolve.mockResolvedValue({ service: provider, candidates: [{ provider: 'fixture', model: 'fixture' }] });
});

// Story: Every definition lookup is server-bounded even when it is the first provider-resolution operation
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A3, reviewer scenario MF2
// Catches: call ordering allowing the definition query to run without statement_timeout
it('wraps the agent definition query in statement_timeout regardless of ordering', async() => {
  f.findBySlug.mockResolvedValue({ slug: 'agent', genericPrompt: 'Keep this prompt' });
  await new TurnProviderResolver().resolve(state());
  expect(f.withStatementTimeout).toHaveBeenCalled();
  expect(f.withStatementTimeout.mock.calls.every(([ms]) => ms === 12_000)).toBe(true);
});

// Story: A transient definition failure can recover without losing the agent prompt
// Asked: 2026-12-22 · Source: Chats survive a slow backend reviewer scenario MF3
// Catches: a rejected turn memo poisoning the retry or returning a definition without genericPrompt
it('returns genericPrompt after a transient definition failure then success', async() => {
  const thread = state();
  f.findBySlug.mockRejectedValueOnce(new Error('temporary database outage'))
    .mockResolvedValueOnce({ slug: 'agent', genericPrompt: 'Keep this prompt' });
  const resolver = new TurnProviderResolver();
  await expect(resolver.resolveAgentDefinition(thread)).rejects.toThrow('temporary database outage');
  turnAgentDefinitionMemo.clear(thread);
  await expect(resolver.resolveAgentDefinition(thread)).resolves.toMatchObject({ genericPrompt: 'Keep this prompt' });
});
