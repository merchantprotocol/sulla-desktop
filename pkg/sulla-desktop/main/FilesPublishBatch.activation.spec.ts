// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { expect, it, vi } from 'vitest';

import { FilesPublishBatch } from './FilesPublishBatch';

// Story: Approved Teams batches activate every listed agent, including replayed Files approvals and stored results
// Asked: 2026-12-23 · Source: PR #4411 A12 scenario 1
// Catches: replay skipping activation because publication was already committed or its result was already recorded
it('activates stored-published and Files-approved replay items exactly once', async() => {
  const first = '11111111-1111-4111-8111-111111111111';
  const second = '22222222-2222-4222-8222-222222222222';
  const v1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const v2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const batch = {
    authorityId:createHash('sha256').update('owner').digest('hex'),
    items:[
      { fileId:first, versionId:v1, path:'Use Cases/agents/alpha/agent.json', publishedVersionId:null },
      { fileId:second, versionId:v2, path:'Use Cases/agents/bravo/agent.json', publishedVersionId:null },
    ],
    results:{ [first]:{ state:'published' as const } },
  };
  const decisions = {
    find:vi.fn(async() => ({ id:'batch', status:'approved', payload:{ publishBatch:batch } })),
    expirePublishBatch:vi.fn(), requestPublishBatch:vi.fn(), recordPublishBatchItem:vi.fn(),
  };
  const files = {
    currentAuthorityId:vi.fn(async() => 'owner'),
    request:vi.fn(async(endpoint:string) => {
      if (endpoint === `/v1/files/${ second }`) return { ok:true, status:200, headers:new Headers(), json:async() => ({ path:batch.items[1].path, draft_version_id:v2, published_version_id:null, access:{ role:'manage' } }) };
      if (endpoint.includes('publish-requests?status=approved')) return { ok:true, status:200, headers:new Headers(), json:async() => ({ requests:[{ file_id:second, version_id:v2, path:batch.items[1].path, status:'approved' }] }) };
      throw new Error(`Unexpected Files request ${ endpoint }`);
    }),
  };
  const activated:string[] = [];
  const service = new FilesPublishBatch(decisions as never, files as never, async identity => { activated.push(identity.key) });

  await service.apply('batch');

  expect(activated).toEqual(['agents/alpha', 'agents/bravo']);
  expect(decisions.recordPublishBatchItem).toHaveBeenCalledWith('batch', second, { state:'published' });
});
