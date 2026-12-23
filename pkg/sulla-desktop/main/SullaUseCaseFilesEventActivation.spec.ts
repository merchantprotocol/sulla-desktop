// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { SullaUseCaseFiles } from './sullaUseCaseFiles';

vi.mock('electron', () => ({ Notification:{ isSupported:() => false } }));

// Story: Journal moves resolve both the old file mapping and new package path without duplicate projection
// Asked: 2026-12-23 · Source: PR #4411 A12 scenarios 5 and 8
// Catches: move-out leaving the old package active, move-in missing the new identity, or duplicate journal rows projecting twice
it('activates old and new package identities once from safe journal summaries', async() => {
  const service = new SullaUseCaseFiles(async() => new Response('{}'));
  (service as any).migrationRepository = {
    listLinkedPackages:vi.fn(async(fileIds:string[]) => {
      expect(fileIds).toEqual(['file-1']);
      return [{ type:'agents', slug:'old-agent' }];
    }),
  };
  const activate = vi.spyOn(service, 'activatePackageFromFilesChange').mockResolvedValue(undefined);

  await (service as any).activateChangedPackages('home', [
    { seq:'1', fileId:'file-1', path:'Use Cases/agents/new-agent/agent.json' },
    { seq:'2', fileId:'file-1', path:'Use Cases/agents/new-agent/prompt.md' },
  ]);

  expect(activate.mock.calls.map(([, identity]) => identity.key)).toEqual(['agents/old-agent', 'agents/new-agent']);
  service.stop();
});
