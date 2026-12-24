// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment node

import { PGlite } from '@electric-sql/pglite';
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  evalFn: vi.fn(), queryAll: vi.fn(),
  hget: vi.fn(), hgetall: vi.fn(), hset: vi.fn(), hdel: vi.fn(), del: vi.fn(),
  pipelineExec: vi.fn(async(): Promise<unknown[]> => []),
  query: vi.fn(<T = unknown>(_sql: string, _params?: unknown[]): Promise<T[]> => Promise.resolve([])),
}));
vi.mock('@pkg/agent/database/RedisClient', () => ({ redisClient: {
  hget: mocks.hget, hgetall: mocks.hgetall,
  getClient: () => ({ eval: mocks.evalFn }),
  pipeline: () => ({ hset: mocks.hset, hdel: mocks.hdel, del: mocks.del, exec: mocks.pipelineExec, length: 1 }),
} }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: mocks.query, queryAll: mocks.queryAll } }));
vi.mock('@pkg/agent/services/WorkflowWriteAuthority', () => ({ assertWorkflowWrite: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/workerBindingAuthority', () => ({ assertWorkerBindingsUnchanged: vi.fn() }));
vi.mock('@pkg/shared/providerCliUpdateAuthority', () => ({ assertConfirmedCliUpdate: vi.fn() }));

let SullaSettingsModel: typeof import('@pkg/agent/database/models/SullaSettingsModel').SullaSettingsModel;
let CachedSettingRecord: typeof import('@pkg/agent/database/models/SullaSettingsModel').CachedSettingRecord;

beforeAll(async() => {
  ({ SullaSettingsModel, CachedSettingRecord } = await import('@pkg/agent/database/models/SullaSettingsModel'));
  Object.defineProperty(SullaSettingsModel, 'isReady', { writable: true, value: true });
});
afterEach(() => { vi.restoreAllMocks() }); // earlier tests spy on SullaSettingsModel.all/find; don't leak them
beforeEach(() => {
  vi.clearAllMocks();
  mocks.pipelineExec.mockResolvedValue([]);
  mocks.hget.mockResolvedValue(null);
  mocks.hgetall.mockResolvedValue({});
  mocks.evalFn.mockReset();
  mocks.query.mockReset();
  mocks.queryAll.mockReset();
  mocks.queryAll.mockResolvedValue([]);
  mocks.query.mockResolvedValue([]);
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

// ── A14 settings bootstrap marker (PR #4537) ──
// Shared story source for the tests below: Jonathon, 2026-12-23, A14 acceptance line "the settings
// full-list read must not hit Postgres on a hot path; settings served from the one Redis store, no second cache".
const MARKER = '\u0000sulla_settings_pg_loaded_v1';
const isClaim = (script: unknown) => String(script).includes("redis.call('TIME')");
const isRelease = (script: unknown) => String(script).includes('HDEL');
const isComplete = (script: unknown) => !isClaim(script) && !isRelease(script);
const evalCalls = (kind: (script: unknown) => boolean) => mocks.evalFn.mock.calls.filter(call => kind(call[0]));
const TOKEN = 'loading:1:nonce';
const claimed = () => mocks.evalFn.mockImplementation(async(script: unknown) => (isClaim(script) ? [1, TOKEN] : 1));
const pgRows = () => mocks.queryAll.mockResolvedValue([
  { property: 'a', value: '1', cast: 'number' },
  { property: 'b', value: 'x', cast: null },
]);

// Story: Opening another app window does not re-read the whole settings table from PostgreSQL once Redis holds it
// Asked: 2026-12-23 · Source: A14 acceptance line, slow-backend follow-ups epic, PR #4537
// Catches: bootstrap ignoring the Redis `loaded` marker and running the 3.6 s full SELECT again
it('skips the PostgreSQL full read when the Redis marker says loaded', async() => {
  mocks.hget.mockImplementation(async(_hash: string, field: string) => (field === MARKER ? 'loaded' : null));
  pgRows();
  await SullaSettingsModel.initialize();
  expect(mocks.queryAll).not.toHaveBeenCalled();
  expect(mocks.hset).not.toHaveBeenCalled();
});

// Story: The first bootstrap copies every PostgreSQL setting into the one Redis hash, then marks it loaded
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4537
// Catches: marking loaded before/without the rows being written, or dropping rows, so later windows read an empty cache
it('writes every row to Redis and only then completes the marker', async() => {
  pgRows();
  claimed();
  await SullaSettingsModel.initialize();
  expect(mocks.queryAll).toHaveBeenCalledOnce();
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'a', CachedSettingRecord.encode('1', 'number'));
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'b', CachedSettingRecord.encode('x', undefined));
  expect(evalCalls(isComplete)).toHaveLength(1);
  expect(evalCalls(isComplete)[0]).toContain(TOKEN); // completes with the token the claim returned
  expect(evalCalls(isRelease)).toHaveLength(0);
  const completeIndex = mocks.evalFn.mock.calls.findIndex(call => isComplete(call[0]));
  expect(mocks.pipelineExec.mock.invocationCallOrder[0]).toBeLessThan(mocks.evalFn.mock.invocationCallOrder[completeIndex]);
});

// Story: A failed PostgreSQL load never leaves a stuck "loading" marker that blocks every later window
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4537
// Catches: swallowing the error or leaving the lease held so settings never load until it expires
it('releases the claimed marker and rethrows when PostgreSQL fails', async() => {
  mocks.queryAll.mockRejectedValue(new Error('pg down'));
  claimed();
  await expect(SullaSettingsModel.initialize()).rejects.toThrow(/pg down/);
  expect(evalCalls(isRelease)).toHaveLength(1);
  expect(evalCalls(isRelease)[0]).toContain(TOKEN);
  expect(evalCalls(isComplete)).toHaveLength(0);
});

// Story: A Redis write failure during the first load never marks settings as loaded
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4545 hardening
// Catches: marking `loaded` over a partial hash so later windows skip PostgreSQL and read missing settings
it('releases the marker without marking loaded when a settings HSET is rejected', async() => {
  pgRows();
  claimed();
  mocks.pipelineExec.mockResolvedValue([[null, 1], [new Error('OOM command not allowed'), null]]);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await expect(SullaSettingsModel.initialize()).resolves.toBeUndefined();
  expect(evalCalls(isRelease)).toHaveLength(1);
  expect(evalCalls(isComplete)).toHaveLength(0);
});

// Story: Settings still load from PostgreSQL when Redis marker commands fail
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4537
// Catches: a marker read/claim error turning into a skipped load, leaving the cache empty
it.each([
  ['marker read fails', () => mocks.hget.mockRejectedValue(new Error('hget down'))],
  ['marker claim fails', () => mocks.evalFn.mockRejectedValue(new Error('NOPERM eval'))],
])('still loads every row from PostgreSQL when the %s', async(_name, breakIt) => {
  pgRows();
  breakIt();
  await SullaSettingsModel.initialize();
  expect(mocks.queryAll).toHaveBeenCalledOnce();
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'a', CachedSettingRecord.encode('1', 'number'));
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'b', CachedSettingRecord.encode('x', undefined));
});

// Story: After the heartbeat setting migrations, no process keeps serving the retired prompt or the stale heartbeat model pin from Redis
// Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md A8c/A3, live acceptance round 3 (migrations 0211/0212)
// Catches: Redis still answering with the old modelRouting heartbeat pin or idea-lab prompt after the database was cleaned
it('evicts the retired heartbeat prompt and the model routing from Redis on boot', async() => {
  mocks.hget.mockResolvedValue('loaded');
  await SullaSettingsModel.initialize();
  expect(mocks.hdel).toHaveBeenCalledWith('sulla_settings', 'heartbeatPrompt', 'heartbeatMobileInstructions');
  expect(mocks.hdel).toHaveBeenCalledWith('sulla_settings', 'modelRouting');
});

// Story: The internal marker never shows up as a user setting
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4537
// Catches: getByPattern('*') returning the marker field (or its envelope-less value) to callers
it("getByPattern('*') excludes the bootstrap marker", async() => {
  mocks.hgetall.mockResolvedValue({
    [MARKER]: 'loaded',
    real: CachedSettingRecord.encode('5', 'number'),
  });
  await expect(SullaSettingsModel.getByPattern('*')).resolves.toEqual({ real: 5 });
});

// Story: Nothing can overwrite or delete the bootstrap marker through the settings API
// Asked: 2026-12-23 · Source: A14 acceptance line, PR #4537
// Catches: a caller clobbering the marker, forcing a full reload or faking "loaded" with an empty cache
it('rejects setSetting and delete on the reserved marker key', async() => {
  await expect(SullaSettingsModel.setSetting(MARKER, 'loaded', 'string')).rejects.toThrow(/reserved/);
  await expect(SullaSettingsModel.delete(MARKER)).rejects.toThrow(/reserved/);
  expect(mocks.query).not.toHaveBeenCalled();
  expect(mocks.hset).not.toHaveBeenCalled();
  expect(mocks.hdel).not.toHaveBeenCalled();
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
