// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment node

import { beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: { query: mocks.query, queryOne: mocks.queryOne },
}));

import { FunctionDefinitionModel } from '@pkg/agent/database/models/MarketplaceArtifactModel';

beforeEach(() => {
  vi.clearAllMocks();
  FunctionDefinitionModel.invalidateListCache();
});

// Story: Idle extension catalog reads reuse a bounded function list instead of repeatedly loading full function sources
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A7 and A12
// Catches: extension hooks/themes repeatedly issuing full-list reads while nothing changed
it('reuses the enabled function list and omits source files from the catalog query', async() => {
  mocks.query.mockResolvedValue([{ slug: 'one', name: 'One' }]);

  const first = await FunctionDefinitionModel.list();
  const second = await FunctionDefinitionModel.list();

  expect(second).toBe(first);
  expect(mocks.query).toHaveBeenCalledOnce();
  const sql = String(mocks.query.mock.calls[0][0]);
  expect(sql).toContain('FROM function_definitions WHERE enabled=TRUE');
  expect(sql).not.toMatch(/SELECT\s+\*/i);
  expect(sql).not.toMatch(/\bfiles\b/i);
});

// Story: A newly published function becomes visible immediately after real-change invalidation
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A8 and A12
// Catches: a real publication staying hidden behind the 45-second cache after its installer refreshes catalogs
it('reloads changed functions after explicit invalidation', async() => {
  mocks.query
    .mockResolvedValueOnce([{ slug: 'one', name: 'One' }])
    .mockResolvedValueOnce([{ slug: 'one', name: 'Updated' }, { slug: 'two', name: 'Two' }]);

  await expect(FunctionDefinitionModel.list()).resolves.toEqual([{ slug: 'one', name: 'One' }]);
  FunctionDefinitionModel.invalidateListCache();
  await expect(FunctionDefinitionModel.list()).resolves.toEqual([
    { slug: 'one', name: 'Updated' }, { slug: 'two', name: 'Two' },
  ]);
  expect(mocks.query).toHaveBeenCalledTimes(2);
});
