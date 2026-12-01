// SPDX-License-Identifier: GPL-2.0-or-later
// The core memory seeder against seed-owned and human-authored stored skills.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MEMORY_SEED_VERSION, initialize } from '@pkg/agent/database/seeders/MemorySeedSeeder';
import { MEMORY_SEED_WORKER } from '@pkg/agent/memory/MemoryPackLoader';

interface SkillRow {
  slug: string;
  version_ts: number;
  label: string;
  trigger_when: string;
  trigger_actions: string[];
  trigger_phrases: string[];
  body: string;
  scope: string[];
  strength: number;
  status: string;
  worker: string | null;
}

interface QueryResult<Row> { rows: Row[]; rowCount: number; }
interface SeedTransactionClient { query<Row = unknown>(sql: string, params?: unknown[]): Promise<QueryResult<Row>>; }

const database = vi.hoisted(() => ({ current: null as unknown as MemorySeedSkillTable }));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: {
    transaction: <Result>(operation: (client: SeedTransactionClient) => Promise<Result>) => database.current.transaction(operation),
  },
}));

class MemorySeedSkillTable {
  private readonly rows: SkillRow[];

  constructor(initialRows: SkillRow[]) {
    this.rows = initialRows.map(row => ({ ...row, trigger_actions: [...row.trigger_actions], trigger_phrases: [...row.trigger_phrases], scope: [...row.scope] }));
  }

  async transaction<Result>(operation: (client: SeedTransactionClient) => Promise<Result>): Promise<Result> {
    return operation({ query: <Row = unknown>(sql: string, params: unknown[] = []) => this.query<Row>(sql, params) });
  }

  skillsFor(slug: string): SkillRow[] {
    return this.rows.filter(row => row.slug === slug).map(row => ({ ...row }));
  }

  private async query<Row = unknown>(sql: string, params: unknown[] = []): Promise<QueryResult<Row>> {
    if (sql.includes('SELECT 1 FROM subject_memory.skills WHERE slug=$1 AND version_ts>1000000000000')) {
      const [slug, seedWorker] = params;
      const authored = this.rows.some(row => row.slug === slug && row.version_ts > 1_000_000_000_000 && row.worker !== seedWorker);
      return { rows: authored ? [{} as Row] : [], rowCount: authored ? 1 : 0 };
    }

    if (sql.includes('INSERT INTO subject_memory.skills(') && sql.includes("VALUES($1,$2,$3,$4,$5,$6,$7,$8,1,'active',$9) ON CONFLICT DO NOTHING RETURNING slug")) {
      const [slugValue, versionValue, labelValue, triggerWhenValue, actionsValue, phrasesValue, bodyValue, scopeValue, workerValue] = params;
      const slug = String(slugValue), version = Number(versionValue);
      if (this.rows.some(row => row.slug === slug && row.version_ts === version)) return { rows: [], rowCount: 0 };
      this.rows.push({
        slug,
        version_ts: version,
        label: String(labelValue),
        trigger_when: String(triggerWhenValue),
        trigger_actions: Array.isArray(actionsValue) ? actionsValue.map(String) : [],
        trigger_phrases: Array.isArray(phrasesValue) ? phrasesValue.map(String) : [],
        body: String(bodyValue),
        scope: Array.isArray(scopeValue) ? scopeValue.map(String) : ['global'],
        strength: 1,
        status: 'active',
        worker: String(workerValue),
      });
      return { rows: [{ slug } as Row], rowCount: 1 };
    }

    if (sql.includes('SELECT DISTINCT slug FROM subject_memory.skills')) {
      const [seedWorker, activeSlugsValue] = params;
      const activeSlugs = Array.isArray(activeSlugsValue) ? activeSlugsValue.map(String) : [];
      const missing = [...new Set(this.rows.filter(row => row.worker === seedWorker && row.status === 'active' && !activeSlugs.includes(row.slug)).map(row => row.slug))];
      return { rows: missing.map(slug => ({ slug }) as Row), rowCount: missing.length };
    }

    return { rows: [], rowCount: sql.includes('UPDATE subject_memory.items SET superseded_ts') ? 0 : 1 };
  }
}

const storedSkill = (slug: string, version: number, body: string, worker: string | null): SkillRow => ({
  slug,
  version_ts: version,
  label: 'Stored skill',
  trigger_when: 'A test asks.',
  trigger_actions: [],
  trigger_phrases: [],
  body,
  scope: ['global'],
  strength: 1,
  status: 'active',
  worker,
});

describe('built-in memory seed upgrade', () => {
  let table: MemorySeedSkillTable;
  let output: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    table = new MemorySeedSkillTable([
      storedSkill('sulla-ask-the-human', MEMORY_SEED_VERSION - 1, 'older seed revision', MEMORY_SEED_WORKER),
      storedSkill('sulla-decide-approval', 1_800_000_000_000, 'human-authored newer version', 'human'),
    ]);
    database.current = table;
    output = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  it('installs the bumped seed over an older seed-owned skill and keeps a newer human version', async() => {
    // risk: a Desktop misses updated built-in guidance or overwrites a human-authored skill.
    expect(MEMORY_SEED_VERSION).toBe(11);

    await initialize();

    const upgraded = table.skillsFor('sulla-ask-the-human');
    expect(upgraded.map(row => row.version_ts).sort((a, b) => a - b)).toEqual([10, 11]);
    expect(upgraded.find(row => row.version_ts === 11)).toMatchObject({ worker: MEMORY_SEED_WORKER, status: 'active' });
    expect(upgraded.find(row => row.version_ts === 10)?.body).toBe('older seed revision');

    expect(table.skillsFor('sulla-decide-approval')).toEqual([
      storedSkill('sulla-decide-approval', 1_800_000_000_000, 'human-authored newer version', 'human'),
    ]);
  });

  afterEach(() => output.mockRestore());
});
