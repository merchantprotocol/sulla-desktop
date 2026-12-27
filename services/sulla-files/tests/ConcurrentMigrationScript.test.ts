// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { ConcurrentMigrationScript } from '../src/ConcurrentMigrationScript.js';
import { FilesMigrator } from '../src/FilesMigrator.js';

// Story: The file-activity index migration builds without blocking writers, and nothing unsafe can sneak in under the "concurrent" marker
// Asked: 2026-12-23 · Source: A14b Files audit index, slow-backend follow-ups epic, PR #4542
// Catches: a marked migration accepting non-index SQL (which would run unprotected outside a transaction) or rejecting the real index statement
describe('ConcurrentMigrationScript.parse', () => {
  it('accepts CREATE INDEX CONCURRENTLY IF NOT EXISTS statements', () => {
    const script = ConcurrentMigrationScript.parse('076.sql', '-- sulla-files:concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON t(a);\nCREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS idx_b ON t(b);');
    expect(script.statements.map(s => s.index)).toEqual(['idx_a', 'idx_b']);
  });

  it.each([
    ['plain CREATE INDEX', 'CREATE INDEX idx_a ON t(a)'],
    ['without IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY idx_a ON t(a)'],
    ['other DDL', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_a ON t(a); DROP TABLE t'],
    ['empty script', '-- nothing'],
  ])('rejects %s', (_name, sql) => {
    expect(() => ConcurrentMigrationScript.parse('x.sql', sql)).toThrow();
  });
});

// Story: Marked migrations run outside a transaction (PostgreSQL refuses CREATE INDEX CONCURRENTLY inside one) and ordinary ones stay transactional
// Asked: 2026-12-23 · Source: A14b Files audit index, PR #4542
// Catches: a concurrent index migration wrapped in BEGIN/COMMIT (startup crashes) or an ordinary migration losing its transaction
describe('FilesMigrator routing', () => {
  it('runs a concurrent-marked file without a transaction and a normal file inside one', async() => {
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = await mkdtemp(join(tmpdir(), 'migrator-'));
    await writeFile(join(dir, '001_plain.sql'), 'CREATE TABLE t(a int);');
    await writeFile(join(dir, '002_idx.sql'), '-- sulla-files:concurrent\nCREATE INDEX CONCURRENTLY IF NOT EXISTS idx_t_a ON t(a);');
    const events: string[] = [];
    const schema: any = {
      terminatePeers: vi.fn(), lock: vi.fn(), tagSession: vi.fn(), ensureLedger: vi.fn(), unlock: vi.fn(),
      isApplied: vi.fn(async() => false),
      runScript: vi.fn(async(_c: unknown, sql: string) => { events.push(`run:${ sql.includes('CONCURRENTLY') ? 'concurrent' : 'plain' }`) }),
      recordApplied: vi.fn(async(_c: unknown, file: string) => { events.push(`record:${ file }`) }),
      dropInvalidIndex: vi.fn(async() => false),
      withoutStatementTimeout: vi.fn(async(_c: unknown, work: () => Promise<unknown>) => work()),
      vectorReadiness: vi.fn(async() => ({ ready: true, available: true })),
    };
    const control: any = { begin: vi.fn(async() => { events.push('begin') }), commit: vi.fn(async() => { events.push('commit') }), rollback: vi.fn() };
    const client: any = { release: vi.fn(), query: vi.fn(async() => ({ rows: [], rowCount: 0 })) };
    await new FilesMigrator(schema, control, dir, async() => undefined).migrate({ connect: async() => client } as any).catch(() => undefined);
    expect(events.slice(0, 7)).toEqual(['begin', 'run:plain', 'record:001_plain.sql', 'commit', 'run:concurrent', 'record:002_idx.sql']);
  });
});
