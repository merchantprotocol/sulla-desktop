// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment node

import { beforeAll, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  hget: vi.fn(),
  hset: vi.fn(),
  hdel: vi.fn(),
  pipelineExec: vi.fn(async() => []),
  query: vi.fn(async() => []),
}));

vi.mock('@pkg/agent/database/RedisClient', () => ({
  redisClient: {
    hget: mocks.hget,
    pipeline: () => ({
      hset: mocks.hset,
      hdel: mocks.hdel,
      exec: mocks.pipelineExec,
    }),
  },
}));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: { query: mocks.query },
}));
vi.mock('@pkg/agent/services/WorkflowWriteAuthority', () => ({ assertWorkflowWrite: vi.fn() }));
vi.mock('@pkg/agent/languagemodels/workerBindingAuthority', () => ({ assertWorkerBindingsUnchanged: vi.fn() }));
vi.mock('@pkg/shared/providerCliUpdateAuthority', () => ({ assertConfirmedCliUpdate: vi.fn() }));

let SullaSettingsModel: typeof import('@pkg/agent/database/models/SullaSettingsModel').SullaSettingsModel;

beforeAll(async() => {
  ({ SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel'));
  Object.defineProperty(SullaSettingsModel, 'isReady', { writable: true, value: true });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.pipelineExec.mockResolvedValue([]);
});

// Story: Warm settings reads are served from the atomic Redis value-and-cast record without PostgreSQL
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A13
// Catches: restoring the SQL SELECT on every settings read and recreating the lookup load that stalled chats
it('casts a Redis record without querying PostgreSQL', async() => {
  mocks.hget.mockResolvedValue(JSON.stringify({ value: '42', cast: 'number' }));

  await expect(SullaSettingsModel.getSetting('slow-backend-number')).resolves.toBe(42);
  expect(mocks.hget).toHaveBeenCalledWith('sulla_settings_records', 'slow-backend-number');
  expect(mocks.query).not.toHaveBeenCalled();
});

// Story: Settings writes remain durable while avoiding a read-before-write round trip
// Asked: 2026-12-22 · Source: Chats survive a slow backend brief, settings writes regression guard
// Catches: a settings write being lost or adding a SELECT before the authoritative upsert
it('writes with one PostgreSQL upsert and refreshes both Redis hashes', async() => {
  await SullaSettingsModel.setSetting('slow-backend-write', { enabled: true }, 'json');

  expect(mocks.query).toHaveBeenCalledOnce();
  expect(String(mocks.query.mock.calls[0][0])).toContain('INSERT INTO sulla_settings');
  expect(String(mocks.query.mock.calls[0][0])).not.toContain('SELECT');
  expect(mocks.query.mock.calls[0][1]).toEqual(['slow-backend-write', '{"enabled":true}', 'json']);
  expect(mocks.hset).toHaveBeenCalledWith('sulla_settings', 'slow-backend-write', '{"enabled":true}');
  expect(mocks.hset).toHaveBeenCalledWith(
    'sulla_settings_records', 'slow-backend-write', JSON.stringify({ value: '{"enabled":true}', cast: 'json' }),
  );
});
