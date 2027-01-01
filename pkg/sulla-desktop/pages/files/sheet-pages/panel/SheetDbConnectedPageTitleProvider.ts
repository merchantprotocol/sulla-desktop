// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesDataSource } from '../../types';
import { SheetDbConnectedPagePresenter } from './SheetDbConnectedPagePresenter';

/** Resolves the title inside a connected HTML page while keeping a path-based fallback. */
export class SheetDbConnectedPageTitleProvider {
  private readonly titles = new Map<string, Promise<string>>();

  constructor(
    private readonly files:FilesDataSource,
    private readonly collectionId:string,
    private readonly presenter = new SheetDbConnectedPagePresenter(),
  ) {}

  titleFor(fileId:string, path:string):Promise<string> {
    const existing = this.titles.get(fileId);
    if (existing) return existing;
    const title = this.readTitle(fileId, path);
    this.titles.set(fileId, title);
    return title;
  }

  private async readTitle(fileId:string, path:string):Promise<string> {
    const fallback = this.presenter.pageTitle(path);
    try {
      this.files.selectCollection?.(this.collectionId);
      const preview = await this.files.preview(fileId);
      if (!preview.mime.toLocaleLowerCase('en-US').includes('html')) return fallback;
      const document = new DOMParser().parseFromString(new TextDecoder().decode(preview.data), 'text/html');
      return document.title.trim() || fallback;
    }
    catch {
      return fallback;
    }
  }
}
