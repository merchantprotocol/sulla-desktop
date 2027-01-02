// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesDataSource, FilesItem } from '../../../types';

/** Adapts the standard Files search/load APIs for both desktop and synthetic file sources. */
export class SheetDatabaseFilesPickerProvider {
  private generation = 0;

  constructor(private readonly source:FilesDataSource, private readonly collectionId = '') {}

  async search(query:string):Promise<FilesItem[]> {
    const generation = ++this.generation;
    if (this.collectionId) this.source.selectCollection?.(this.collectionId);
    try {
      const files = query.trim() ? (await this.source.search(query.trim())).files : (await this.source.load()).files;
      return generation === this.generation ? files.filter(file => !file.deletedAt) : [];
    }
    catch {
      return [];
    }
  }

  cancel():void { this.generation += 1; }
}
