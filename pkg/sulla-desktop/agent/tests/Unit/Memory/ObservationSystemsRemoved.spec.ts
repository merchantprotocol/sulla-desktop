// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Observation memory and identity observations are removed. The real tool registry, the real
// pre-turn recall middleware and the real post-turn writer entry run here. Postgres is a recording
// fake and the multi-domain recall port is the faked boundary.
import '../../Support/TestHomeEnv';

import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as subconscious from '../../../middleware/SubconsciousMiddleware';
import { BaseNode } from '../../../nodes/BaseNode';
import { toolRegistry } from '../../../tools/registry';
import { MemorySyncV1 } from '../../../../main/cloud/memorySyncV1';
import { MEMORY_CHAR_BUDGET, measureInjectedMemoryBlocks } from '../../../memory/MemoryBudget';

import type { BaseThreadState, NodeResult } from '../../../nodes/Graph';

/** Records every SQL statement and reports the ones that touch an observation table. */
class RecordingPostgres {
  readonly statements: string[] = [];
  async query(sql: string): Promise<unknown[]> { this.statements.push(String(sql)); return [] }
  async queryOne(sql: string): Promise<null> { this.statements.push(String(sql)); return null }
  async queryAll(sql: string): Promise<unknown[]> { this.statements.push(String(sql)); return [] }
  async queryWithResult(sql: string): Promise<{ rows: unknown[]; rowCount: number }> { this.statements.push(String(sql)); return { rows: [], rowCount: 0 } }
  observationStatements(): string[] {
    return this.statements.filter(sql => /\b(?:identity_)?observations\b/i.test(sql));
  }
}

const f = vi.hoisted(() => ({ db: null as any }));

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:    (sql: string) => f.db.query(sql),
    queryOne: (sql: string) => f.db.queryOne(sql),
    queryAll: (sql: string) => f.db.queryAll(sql),
    queryWithResult: (sql: string) => f.db.queryWithResult(sql),
  },
}));

const REMOVED_TOOLS = [
  'add_observational_memory', 'remove_observational_memory', 'search_observations', 'list_observations',
  'add_identity_observation', 'remove_identity_observation', 'search_identity_observations',
  'list_identity_observations', 'update_identity_section',
];
const REPO_ROOT = resolve(__dirname, '../../../../../..');

class ContextProbe extends BaseNode {
  constructor() { super('observation-removal-context', 'Observation removal context') }
  async execute(state: BaseThreadState): Promise<NodeResult<BaseThreadState>> { return { state, decision: { type: 'end' } } as any }
  injected(state: BaseThreadState): string {
    this.injectSubconsciousAssistantContext(state);
    return state.messages.filter((message: any) => message.metadata?.source === 'subconscious_context')
      .map((message: any) => String(message.content)).join('\n');
  }
}

function completedTurn(): BaseThreadState {
  return {
    metadata: { threadId: 'observation-removal-turn', turnId: 'turn-1' },
    messages: [
      { role: 'user', content: 'Remember that I prefer short updates.' },
      { role: 'assistant', content: 'Noted.' },
    ],
  } as unknown as BaseThreadState;
}

beforeEach(() => {
  f.db = new RecordingPostgres();
});
afterEach(() => { vi.restoreAllMocks() });

describe('tool catalog after observation memory removal', () => {
  it('registers none of the observation or identity-observation tools and still offers the episodic memory tools', () => {
    // risk: an agent is still offered a tool that reads or writes a removed memory system
    const names = toolRegistry.getToolNames();

    for (const tool of REMOVED_TOOLS) {
      expect(toolRegistry.isRegistered(tool), tool).toBe(false);
      expect(names, tool).not.toContain(tool);
      expect(toolRegistry.resolveRegisteredName('observation', tool), tool).toBeUndefined();
      expect(toolRegistry.resolveRegisteredName('meta', tool), tool).toBeUndefined();
    }
    expect(names.filter(name => /observational|identity_observation|_observations$/.test(name))).toEqual([]);
    expect(names).toEqual(expect.arrayContaining(['episodic_recall', 'episodic_search', 'recall_conversations']));
  });

  it('places none of the removed tools in the shipped tool placement files', () => {
    // risk: the container tool service keeps routing a removed command from a stale placement file
    const placements = [
      'resources/tool-placements.json',
      'pkg/sulla-desktop/agent/tools/tool-placement-policy.json',
    ].map(file => readFileSync(resolve(REPO_ROOT, file), 'utf8'));

    for (const text of placements) {
      expect(text.length).toBeGreaterThan(100);
      for (const tool of REMOVED_TOOLS) expect(text, tool).not.toContain(`"${ tool }"`);
    }
  });
});

describe('cloud memory sync after observation memory removal', () => {
  it('ignores pulled records and tombstones for both retained legacy tables', async() => {
    // risk: a background sync path keeps writing or archiving rows in the removed systems
    const sync = MemorySyncV1 as any;

    await sync.apply({ table: 'observations', id: 'observations:old', generation: 1, value: { id: 'old' } });
    await sync.apply({ table: 'identity_observations', id: 'identity_observations:old', generation: 1, value: { id: 'old' } });
    await sync.tombstone('observations:old');
    await sync.tombstone('identity_observations:old');

    expect(f.db.observationStatements()).toEqual([]);
    expect(f.db.statements).toEqual([]);
  });
});

describe('memory recall after identity observation removal', () => {
  const rendered = '<memory domain="projects" id="synthetic-row"><statement>Synthetic release decision.</statement></memory>';
  const ready = (text = rendered) => vi.fn(async (_query: string, renderedBudget: number) => ({
    status: 'ready', memoryEvidence: [{ domain: 'projects' }], conversationEvidence: [],
    rendered: text, renderedCharacters: text.length, renderedBudget, windowedDomains: [],
  }) as any);
  const voiceState = (text: string): BaseThreadState => {
    const state = completedTurn();
    state.messages = [{ role: 'user', content: text }] as any;
    (state.metadata as any).agentId = 'conversationalist';
    (state.metadata as any).inputSource = 'voice';
    return state;
  };

  // Story: A chat turn gets recalled memory from the eight-domain store injected as <brain_memory>
  // Asked: 2026-12-16 · Source: ACCEPTANCE-v7-code-removal.md story 1 (also stale memoryEngine='v7' must not matter)
  // Catches: recall not running after v7 removal, or touching a removed legacy observation table
  it('injects multi-domain recall into <brain_memory> without reading a removed legacy table', async() => {
    const state = voiceState('What did we decide about updates?');
    const retrieve = ready();

    await subconscious.runSubconsciousMiddleware(state, {
      includeObservations: true,
      multiDomainMemoryRecall: { retrieve },
      filesMemoryIndex: { readIndex: async () => null },
    });
    const metadata = state.metadata as any;

    expect(retrieve).toHaveBeenCalledWith(expect.stringContaining('What did we decide about updates?'), expect.any(Number), undefined);
    expect(metadata.brainMemoryContext).toBe(`<multi_domain_memory>\n${ rendered }\n</multi_domain_memory>`);
    expect(metadata.multiDomainMemoryStats).toMatchObject({ status: 'ready', evidenceCount: 1 });
    expect(Object.keys(metadata).filter(key => /observation|humanIdentity/i.test(key))).toEqual([]);
    expect(f.db.observationStatements()).toEqual([]);
    expect(new ContextProbe().injected(state)).toBe(`<brain_memory>\n<multi_domain_memory>\n${ rendered }\n</multi_domain_memory>\n</brain_memory>`);
  });

  // Story: Recalled memory never overflows the shared injection budget
  // Asked: 2026-12-16 · Source: ACCEPTANCE-v7-code-removal.md story 1
  // Catches: a maximum-sized recall result exceeding the budget now that no legacy page shares it
  it('reserves the wrapper so a full multi-domain result still fits the budget', async() => {
    const state = voiceState('Show the synthetic project decision.');
    const retrieve = vi.fn(async (_query: string, renderedBudget: number) => {
      const text = 'x'.repeat(renderedBudget);
      return { status: 'ready', memoryEvidence: [{ domain: 'projects' }], conversationEvidence: [],
        rendered: text, renderedCharacters: text.length, renderedBudget, windowedDomains: [] } as any;
    });

    await subconscious.runSubconsciousMiddleware(state, {
      includeObservations: true,
      multiDomainMemoryRecall: { retrieve },
      filesMemoryIndex: { readIndex: async () => null },
    });

    const wrapperCharacters = '<multi_domain_memory>\n'.length + '\n</multi_domain_memory>'.length;
    const brainWrapperCharacters = measureInjectedMemoryBlocks('x') - 1;
    const expectedRenderedBudget = MEMORY_CHAR_BUDGET - wrapperCharacters - brainWrapperCharacters;
    expect(retrieve.mock.calls[0][1]).toBe(expectedRenderedBudget);
    expect(measureInjectedMemoryBlocks(String((state.metadata as any).brainMemoryContext))).toBe(MEMORY_CHAR_BUDGET);
    expect(new ContextProbe().injected(state)).toContain('x'.repeat(expectedRenderedBudget));
  });

  // Story: A failing memory lookup never blocks the chat turn
  // Asked: 2026-12-16 · Source: ACCEPTANCE-v7-code-removal.md story 1 (chats don't wait on memory)
  // Catches: a thrown recall error rejecting the middleware or injecting partial memory
  it('continues the turn with no memory when recall throws', async() => {
    const state = voiceState('Anything about updates?');
    const retrieve = vi.fn(async () => { throw new Error('recall down') });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    await subconscious.runSubconsciousMiddleware(state, {
      includeObservations: true,
      multiDomainMemoryRecall: { retrieve } as any,
      filesMemoryIndex: { readIndex: async () => null },
    });

    expect((state.metadata as any).brainMemoryContext).toBe('');
    expect((state.metadata as any).multiDomainMemoryStats).toMatchObject({ status: 'unavailable' });
  });
});
