// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { UseCaseFunctionProjectionRepository, type PublishedFunctionProjection } from '@pkg/agent/database/repositories/UseCaseFunctionProjectionRepository';

const projection: PublishedFunctionProjection = {
  slug: 'summarize', fileId: '11111111-1111-1111-1111-111111111111',
  versionId: '22222222-2222-2222-2222-222222222222', name: 'Summarize',
  description: 'Summarize text', manifest: { entrypoint: 'main.ts' }, runtime: 'node',
  files: { 'main.ts': 'export default () => true' }, version: '1.0.0',
};

// Story: An unchanged published function stays active without being rewritten or reloading extensions
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A7 and A12
// Catches: an unchanged Files scan treating the stored function as stale and entering the INSERT/reload path
it('recognizes only the exact enabled user projection as current', async() => {
  const queryOne = vi.fn(async() => ({
    use_case_file_id: projection.fileId,
    use_case_version_id: projection.versionId,
    enabled: true,
    source_kind: 'user',
    content_matches: true,
  }));
  const repository = new UseCaseFunctionProjectionRepository({ queryOne } as never);

  await expect(repository.isCurrent(projection)).resolves.toBe(true);
  expect(queryOne).toHaveBeenCalledOnce();
  const [, parameters] = queryOne.mock.calls[0] as unknown as [unknown, unknown];
  expect(parameters).toEqual([
    projection.slug, projection.fileId, projection.versionId, projection.name,
    projection.description, JSON.stringify(projection.manifest), projection.runtime,
    JSON.stringify(projection.files), projection.version,
  ]);
});

// Story: A real function publication is not hidden by the unchanged-projection guard
// Asked: 2026-12-22 · Source: Chats survive a slow backend ACCEPTANCE.md A8 and A12
// Catches: changed or disabled function content being incorrectly skipped for up to or beyond the 60-second activation window
it.each([
  { content_matches: false, enabled: true, source_kind: 'user' },
  { content_matches: true, enabled: false, source_kind: 'user' },
  { content_matches: true, enabled: true, source_kind: 'marketplace' },
])('requires projection when stored state differs: %o', async(row) => {
  const repository = new UseCaseFunctionProjectionRepository({
    queryOne: vi.fn(async() => ({ ...row, use_case_file_id: projection.fileId, use_case_version_id: projection.versionId })),
  } as never);
  await expect(repository.isCurrent(projection)).resolves.toBe(false);
});
