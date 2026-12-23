// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment node

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hget: vi.fn(), hgetall: vi.fn(), hset: vi.fn(), hdel: vi.fn(), del: vi.fn(),
  pipelineExec: vi.fn(async() => []),
  query: vi.fn(<T = unknown>(_sql: string, _params?: unknown[]): Promise<T[]> => Promise.resolve([])),
}));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: {
  hget: mocks.hget, hgetall: mocks.hgetall,
  pipeline: () => ({ hset: mocks.hset, hdel: mocks.hdel, del: mocks.del, exec: mocks.pipelineExec }),
} }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: mocks.query } }));
vi.mock('@pkg/agent/services/WorkflowWriteAuthority', () => ({ assertWorkflowWrite: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/workerBindingAuthority', () => ({ assertWorkerBindingsUnchanged: vi.fn() }));
vi.mock('@pkg/shared/providerCliUpdateAuthority', () => ({ assertConfirmedCliUpdate: vi.fn() }));

let SullaSettingsModel: typeof import('@pkg/agent/database/models/SullaSettingsModel').SullaSettingsModel;
let CachedSettingRecord: typeof import('@pkg/agent/database/models/SullaSettingsModel').CachedSettingRecord;

beforeAll(async() => {
  ({ SullaSettingsModel, CachedSettingRecord } = await import('@pkg/agent/database/models/SullaSettingsModel'));
  Object.defineProperty(SullaSettingsModel, 'isReady', { writable: true, value: true });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.pipelineExec.mockResolvedValue([]);
  mocks.hget.mockResolvedValue(null);
  mocks.hgetall.mockResolvedValue({});
  (SullaSettingsModel as any).localCache.clear();
  (SullaSettingsModel as any).redisStale.clear();
});

// Story: Warm settings reads are served from one Redis value-and-cast envelope without PostgreSQL
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A13 and PR #4410 scope
// Catches: restoring a SQL SELECT on each warm read and recreating the lookup load that stalled chats
it('serves a warm Redis read with zero PostgreSQL queries', async() => {
  mocks.hget.mockResolvedValue(CachedSettingRecord.encode('42', 'number'));
  await expect(SullaSettingsModel.getSetting('slow-backend-number')).resolves.toBe(42);
  expect(mocks.hget).toHaveBeenCalledWith('sulla_settings', 'slow-backend-number');
  expect(mocks.query).not.toHaveBeenCalled();
});

// Story: Legacy cached settings upgrade once without repeatedly querying PostgreSQL
// Asked: 2026-12-22 · Source: Chats survive a slow backend PR #4410 scope
// Catches: every read of an old bare Redis field repeating the SQL cast lookup
it('upgrades a legacy bare field after exactly one PostgreSQL lookup', async() => {
  mocks.hget.mockResolvedValue('42');
  vi.spyOn(SullaSettingsModel as any, 'find').mockResolvedValue({ attributes: { cast: 'number' } });
  await expect(SullaSettingsModel.getSetting('legacy-number')).resolves.toBe(42);
  await expect(SullaSettingsModel.getSetting('legacy-number')).resolves.toBe(42);
  expect((SullaSettingsModel as any).find).toHaveBeenCalledOnce();
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'legacy-number', CachedSettingRecord.encode('42', 'number'));
});

// Story: Settings writes and deletes remain durable while touching one shared Redis field
// Asked: 2026-12-22 · Source: Chats survive a slow backend PR #4410 scope
// Catches: the removed second hash returning or a write/delete affecting the wrong cache field
it('writes and deletes one field in the single settings hash', async() => {
  await SullaSettingsModel.setSetting('slow-backend-write', { enabled: true }, 'json');
  expect(mocks.query).toHaveBeenCalledOnce();
  const [sql] = mocks.query.mock.calls[0] as unknown as [unknown];
  expect(String(sql)).toContain('INSERT INTO sulla_settings');
  expect(String(sql)).not.toContain('SELECT');
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'slow-backend-write', CachedSettingRecord.encode('{"enabled":true}', 'json'));

  vi.spyOn((SullaSettingsModel as any).prototype, 'delete').mockResolvedValue(undefined);
  await SullaSettingsModel.delete('slow-backend-write');
  expect(mocks.hdel).toHaveBeenCalledWith('sulla_settings', 'slow-backend-write');
});

// Story: Pattern settings reads use the same envelope hash and preserve casts without SQL
// Asked: 2026-12-22 · Source: Chats survive a slow backend PR #4410 scope
// Catches: pattern readers scanning top-level keys or returning encoded envelopes to callers
it('reads matching envelopes from the single settings hash', async() => {
  mocks.hgetall.mockResolvedValue({
    'active_plan:a': CachedSettingRecord.encode('true', 'boolean'),
    'other:a': CachedSettingRecord.encode('9', 'number'),
  });
  await expect(SullaSettingsModel.getByPattern('active_plan:*')).resolves.toEqual({ 'active_plan:a': true });
  expect(mocks.hgetall).toHaveBeenCalledWith('sulla_settings');
  expect(mocks.query).not.toHaveBeenCalled();
});

// Story: Startup removes the short-lived duplicate settings hash before rebuilding the one cache
// Asked: 2026-12-22 · Source: Chats survive a slow backend PR #4410 scope
// Catches: stale records from the abandoned hash surviving an upgrade
it('deletes sulla_settings_records during initialization', async() => {
  vi.spyOn(SullaSettingsModel as any, 'all').mockResolvedValue([]);
  await SullaSettingsModel.initialize();
  expect(mocks.del).toHaveBeenCalledWith('sulla_settings_records');
});


let settingsDb: PGlite | null = null;
afterAll(async() => { await settingsDb?.close() });

// Story: Re-saving unchanged settings does not create PostgreSQL row churn while real changes remain durable
// Asked: 2026-12-23 · Source: slow-backend follow-ups epic, already-merged PR #4495
// Catches: unchanged values rewriting rows, or changed values/casts being skipped by the guarded upsert
it('preserves xmin for an unchanged value and cast but rewrites on a changed cast or value', async() => {
  settingsDb = new PGlite();
  await settingsDb.exec('CREATE TABLE sulla_settings (property text PRIMARY KEY, value text, "cast" text)');
  mocks.query.mockImplementation(async<T = unknown>(sql: string, params: unknown[] = []): Promise<T[]> =>
    (await settingsDb!.query(sql, params)).rows as T[]);
  const xmin = async() => (await settingsDb!.query<{ xmin: string }>("SELECT xmin::text AS xmin FROM sulla_settings WHERE property='xmin-setting'")).rows[0].xmin;

  await SullaSettingsModel.setSetting('xmin-setting', 7, 'number');
  const created = await xmin();
  await SullaSettingsModel.setSetting('xmin-setting', 7, 'number');
  expect(await xmin()).toBe(created);

  await SullaSettingsModel.setSetting('xmin-setting', '7', 'string');
  const recast = await xmin();
  expect(recast).not.toBe(created);
  await SullaSettingsModel.setSetting('xmin-setting', '8', 'string');
  expect(await xmin()).not.toBe(recast);
});
