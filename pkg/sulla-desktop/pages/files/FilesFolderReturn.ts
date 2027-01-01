// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkspaceTabRequest } from '@pkg/shared/workspaceTabRequest';

export class FilesFolderReturn {
  constructor(private readonly openWorkspaceTab:(request:WorkspaceTabRequest) => Promise<void>) {}

  readonly openFileFolder = async(filePath:string, collectionId?:string):Promise<void> => {
    const normalizedPath = filePath.replace(/^\/+|\/+$/g, '');
    const lastSeparator = normalizedPath.lastIndexOf('/');
    const folderPath = lastSeparator < 0 ? '' : normalizedPath.slice(0, lastSeparator);

    await this.openWorkspaceTab({
      mode: 'files',
      title: 'File Manager',
      filesNavigation: {
        path: folderPath,
        section: 'files',
        ...(collectionId ? { collectionId } : {}),
      },
    });
  };
}
