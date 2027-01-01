// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesDataSource, FilesItem } from '../../../types';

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
  uploadedPaths:readonly string[];
  folderPath:string;
  createdFolder:boolean;
}

/** Resolves database file paths through the existing Files source and media-preview IPC. */
export class SheetDatabaseRowCardFilesProvider {
  private generation = 0;

  constructor(private readonly source:FilesDataSource) {}

  async list(paths:readonly string[], collectionId = '', workbookPath = ''):Promise<SheetDatabaseRowCardAttachment[]> {
    const generation = ++this.generation;

    try {
      this.prepare(collectionId);
      const files = new Map<string, FilesItem>();

      for (const path of paths) {
        for (const candidate of this.pathCandidates(path, workbookPath)) {
          const direct = this.source.resolveFile
            ? await this.source.resolveFile({ path:candidate }).catch(() => null)
            : null;

          if (direct) {
            files.set(direct.id, direct);
            break;
          }
          const children = this.source.listFolderChildren
            ? await this.source.listFolderChildren(candidate).catch(() => [])
            : [];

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

  async add(paths:readonly string[], collectionId:string, workbookPath:string, sheetId:string, rowId:string):Promise<SheetDatabaseRowCardUploadResult> {
    this.prepare(collectionId);
    const folderPath = paths[0] ? await this.destination(paths[0], workbookPath) : this.rowFolderPath(workbookPath, sheetId, rowId);
    const createdFolder = paths.length === 0;

    if (createdFolder && !folderPath) throw new Error('The workbook location is unavailable for a new attachment folder.');
    if (createdFolder) {
      try {
        await this.source.createFolder(folderPath);
      }
      catch {
        // A previously-created row folder is reusable; chooseUpload reports access failures.
      }
    }
    const result = await this.uploadWithPaths(folderPath);

    return { uploaded:result.uploaded, uploadedPaths:result.paths, folderPath, createdFolder };
  }

  open(attachment:SheetDatabaseRowCardAttachment):Promise<void> {
    return this.source.openFile(attachment.id, attachment.versionId);
  }

  private prepare(collectionId:string):void {
    if (collectionId) this.source.selectCollection?.(collectionId);
  }

  private async uploadWithPaths(folderPath:string):Promise<{ uploaded:number; paths:string[] }> {
    if (this.source.chooseUploadWithPaths) return this.source.chooseUploadWithPaths(folderPath);
    const listChildren = this.source.listFolderChildren?.bind(this.source);
    const before = listChildren ? await listChildren(folderPath).catch(() => []) : [];
    const beforeState = new Map(before.map(file => [file.id, `${file.currentVersionId}\n${file.updatedAt}`] as const));
    const uploaded = await this.source.chooseUpload(folderPath);

    if (uploaded <= 0 || !listChildren) return { uploaded, paths:[] };
    const after = await listChildren(folderPath).catch(() => []);

    return { uploaded, paths:after.filter(file => beforeState.get(file.id) !== `${file.currentVersionId}\n${file.updatedAt}`).map(file => file.path) };
  }

  private async destination(path:string, workbookPath:string):Promise<string> {
    const candidates = this.pathCandidates(path, workbookPath);

    for (const candidate of candidates) {
      const file = this.source.resolveFile
        ? await this.source.resolveFile({ path:candidate }).catch(() => null)
        : null;

      if (file) return this.parentPath(file.path);
      const children = this.source.listFolderChildren
        ? await this.source.listFolderChildren(candidate).catch(() => [])
        : [];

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

  private pathCandidates(path:string, workbookPath = ''):string[] {
    const normalized = this.normalizePath(path);
    if (!normalized) return [];
    const candidates:string[] = [];
    const workbookDir = this.parentPath(workbookPath);

    if (workbookDir && normalized !== workbookDir && !normalized.startsWith(`${workbookDir}/`)) {
      candidates.push(`${workbookDir}/${normalized}`);
    }
    if (!candidates.includes(normalized)) candidates.push(normalized);
    if (path && path !== normalized && !candidates.includes(path)) candidates.push(path);
    return candidates;
  }

  private normalizePath(path:string):string {
    return path.trim().replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '').replace(/\/{2,}/g, '/');
  }

  private parentPath(path:string):string {
    const normalized = this.normalizePath(path);
    const slash = normalized.lastIndexOf('/');

    return slash > 0 ? normalized.slice(0, slash) : '';
  }

  private rowFolderPath(workbookPath:string, sheetId:string, rowId:string):string {
    const normalized = this.normalizePath(workbookPath);
    const slash = normalized.lastIndexOf('/');
    const directory = slash < 0 ? '' : normalized.slice(0, slash);
    const fileName = slash < 0 ? normalized : normalized.slice(slash + 1);
    const extension = fileName.lastIndexOf('.');
    const workbookName = extension > 0 ? fileName.slice(0, extension) : fileName;
    const rowFolder = `${sheetId}-${rowId}`.replace(/[^a-zA-Z0-9._-]/g, '_');

    if (!workbookName || !rowFolder) return '';
    return [directory, `${workbookName} files`, rowFolder].filter(Boolean).join('/');
  }

  private formatSize(size:number):string {
    if (size < 1024) return `${size} B`;
    const megabytes = size / (1024 * 1024);

    return megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.round(size / 1024)} KB`;
  }
}
