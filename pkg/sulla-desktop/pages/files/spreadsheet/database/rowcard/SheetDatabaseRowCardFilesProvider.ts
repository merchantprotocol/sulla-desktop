// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { DesktopFilesDataSource } from '../../../DesktopFilesDataSource';

import type { FilesItem } from '../../../types';

export interface SheetDatabaseRowCardAttachment {
  id:string;
  path:string;
  name:string;
  mime:string;
  sizeLabel:string;
  dateLabel:string;
  previewUrl:string;
  versionId:string;
}

export interface SheetDatabaseRowCardUploadResult {
  uploaded:number;
  folderPath:string;
  createdFolder:boolean;
}

/** Resolves database file paths through the existing Files source and media-preview IPC. */
export class SheetDatabaseRowCardFilesProvider {
  private generation = 0;
  private preparedCollection = '';

  constructor(private readonly source:DesktopFilesDataSource) {}

  async list(paths:readonly string[], collectionId = ''):Promise<SheetDatabaseRowCardAttachment[]> {
    const generation = ++this.generation;

    try {
      await this.prepare(collectionId);
      const files = new Map<string, FilesItem>();

      for (const path of paths) {
        for (const candidate of this.pathCandidates(path)) {
          const direct = await this.source.resolveFile({ path:candidate }).catch(() => null);

          if (direct) {
            files.set(direct.id, direct);
            break;
          }
          const children = await this.source.listFolderChildren(candidate).catch(() => []);

          if (children.length) {
            children.forEach(file => files.set(file.id, file));
            break;
          }
        }
      }
      if (generation !== this.generation) return [];
      const attachments = await Promise.all([...files.values()].slice(0, 24).map(file => this.present(file)));

      return generation === this.generation ? attachments : [];
    }
    catch {
      return [];
    }
  }

  async add(paths:readonly string[], collectionId:string, fallbackPath:string):Promise<SheetDatabaseRowCardUploadResult> {
    await this.prepare(collectionId);
    let folderPath = paths[0] ? await this.destination(paths[0]) : this.normalizePath(fallbackPath);
    const createdFolder = paths.length === 0;

    if (!folderPath) throw new Error('The attachment folder path is unavailable.');
    if (createdFolder) {
      try {
        await this.source.createFolder(folderPath);
      }
      catch {
        // A previously-created row folder is reusable; chooseUpload reports access failures.
      }
    }
    const uploaded = await this.source.chooseUpload(folderPath);

    return { uploaded, folderPath, createdFolder };
  }

  open(attachment:SheetDatabaseRowCardAttachment):Promise<void> {
    return this.source.openFile(attachment.id, attachment.versionId);
  }

  private async prepare(collectionId:string):Promise<void> {
    const requestedCollection = collectionId || 'default';

    if (this.preparedCollection === requestedCollection) return;
    if (collectionId) this.source.selectCollection(collectionId);
    await this.source.load();
    this.preparedCollection = requestedCollection;
  }

  private async destination(path:string):Promise<string> {
    const candidates = this.pathCandidates(path);

    for (const candidate of candidates) {
      const file = await this.source.resolveFile({ path:candidate }).catch(() => null);

      if (file) return this.parentPath(file.path);
      const children = await this.source.listFolderChildren(candidate).catch(() => []);

      if (children.length) return candidate;
    }
    return candidates.at(-1) ?? '';
  }

  private async present(file:FilesItem):Promise<SheetDatabaseRowCardAttachment> {
    const previewUrl = file.mime.startsWith('image/')
      ? await this.source.mediaUrl(file.id, file.currentVersionId).catch(() => '')
      : '';
    const name = file.path.split('/').filter(Boolean).at(-1) ?? file.path;
    const date = new Date(file.updatedAt);

    return {
      id:file.id,
      path:file.path,
      name,
      mime:file.mime,
      sizeLabel:this.formatSize(file.size),
      dateLabel:Number.isNaN(date.getTime()) ? '' : new Intl.DateTimeFormat(undefined, { month:'short', day:'numeric' }).format(date),
      previewUrl,
      versionId:file.currentVersionId,
    };
  }

  private pathCandidates(path:string):string[] {
    const normalized = this.normalizePath(path);

    return normalized && normalized !== path ? [path, normalized] : normalized ? [normalized] : [];
  }

  private normalizePath(path:string):string {
    return path.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/{2,}/g, '/');
  }

  private parentPath(path:string):string {
    const normalized = this.normalizePath(path);
    const slash = normalized.lastIndexOf('/');

    return slash > 0 ? normalized.slice(0, slash) : '';
  }

  private formatSize(size:number):string {
    if (size < 1024) return `${size} B`;
    const megabytes = size / (1024 * 1024);

    return megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.round(size / 1024)} KB`;
  }
}
