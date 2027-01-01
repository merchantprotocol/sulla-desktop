// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { FilesFolderReturn } from '@pkg/pages/files/FilesFolderReturn';

// Story: A person can return from any open file editor to that file's folder so they can keep browsing the same collection
// Asked: 2027-01-01 · Source: Files sidebar epic brief / card e5d5ff48 (S3)
// Catches: the editor back action opening the Files browser at the file path, root instead of parent folder, or without collection scope
it('opens the parent folder with the collection when returning from a document editor', async() => {
  const openWorkspaceTab = vi.fn(async() => undefined);
  const folderReturn = new FilesFolderReturn(openWorkspaceTab);

  await folderReturn.openFileFolder('Projects/notes/meeting.md', 'col-notes');

  expect(openWorkspaceTab).toHaveBeenCalledWith({
    mode: 'files',
    title: 'File Manager',
    filesNavigation: { path: 'Projects/notes', section: 'files', collectionId: 'col-notes' },
  });
});

// Story: A person can return from any open file editor to that file's folder so they can keep browsing the same collection
// Asked: 2027-01-01 · Source: Files sidebar epic brief / card e5d5ff48 (S3)
// Catches: spreadsheet back using a different path calculation that loses root-level navigation or collection scope
it('opens the Files browser root for a root-level spreadsheet and preserves collection scope', async() => {
  const openWorkspaceTab = vi.fn(async() => undefined);
  const folderReturn = new FilesFolderReturn(openWorkspaceTab);

  await folderReturn.openFileFolder('budget.xlsx', 'col-finance');

  expect(openWorkspaceTab).toHaveBeenCalledWith({
    mode: 'files',
    title: 'File Manager',
    filesNavigation: { path: '', section: 'files', collectionId: 'col-finance' },
  });
});
