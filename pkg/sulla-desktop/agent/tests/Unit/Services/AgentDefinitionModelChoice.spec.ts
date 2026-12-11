// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { AgentDefinitionTableFake } from '../../Support/AgentDefinitionTableFake';

const db = vi.hoisted(() => ({ table: null as unknown as AgentDefinitionTableFake }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    query:    (sql: string, params?: unknown[]) => db.table.query(sql, params),
    queryOne: (sql: string, params?: unknown[]) => db.table.queryOne(sql, params),
  },
}));
vi.mock('@pkg/agent/useCases/RedisUseCaseChangePublisherFactory', () => ({
  RedisUseCaseChangePublisherFactory: class { create() { return { announce() {} } } },
}));

import { rowToDefinition, AgentDefinitionModel } from '@pkg/agent/database/models/AgentDefinitionModel';
import type { AgentModelChoice } from '@pkg/agent/languagemodels/modelRoutingTypes';

const publisher = { announce() {} };
const choices: AgentModelChoice[] = [
  { mode: 'list' },
  { mode: 'class', class: 'coding' },
  { mode: 'pin', provider: 'antigravity', model: 'neon' },
  { mode: 'pin', provider: 'antigravity', model: 'gemini-4-hydrogen', effort: 'high' },
  { mode: 'pin', provider: 'anthropic', model: 'claude-sonnet-4-5', effort: 'max' },
  { mode: 'pin', provider: 'ollama', model: 'qwen3:8b' },
  { mode: 'pin', provider: 'openrouter', model: 'openai/gpt-4.1', effort: 'medium' },
];

beforeEach(() => { db.table = new AgentDefinitionTableFake(); });

describe('AgentDefinitionModel model choices', () => {
  it.each(choices)('round-trips explicit choice $mode through create, update, and row mapping', async choice => {
    const slug = `model-choice-${ choice.mode }-${ db.table.rows.size }`;
    const created = await AgentDefinitionModel.create({ slug, name: slug, modelChoice: choice }, publisher);
    expect(created.model_choice).toEqual(choice);
    expect(rowToDefinition(db.table.stored(slug)).model_choice).toEqual(choice);

    const updated = await AgentDefinitionModel.update(created.id, { modelChoice: choice }, created.updated_at, publisher);
    expect(updated?.model_choice).toEqual(choice);
    expect(rowToDefinition(db.table.stored(slug)).model_choice).toEqual(choice);
  });

  it('migrates only a missing or invalid stored choice from legacy model and slot fields', () => {
    const base = { id: 'legacy', slug: 'legacy-coder', name: 'Legacy', model_choice: null, model: 'gpt-5.6-sol', model_slot: 'primary' };
    expect(rowToDefinition(base as any).model_choice).toEqual({ mode: 'class', class: 'coding' });
    expect(rowToDefinition({ ...base, model_choice: { mode: 'invalid' } } as any).model_choice).toEqual({ mode: 'class', class: 'coding' });
  });
});
