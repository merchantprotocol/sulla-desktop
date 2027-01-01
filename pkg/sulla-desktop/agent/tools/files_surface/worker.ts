// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesOpenDestinationRouter } from '@pkg/pages/files/FilesOpenDestinationRouter';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { FilesSurfaceService, type FilesSurfaceTarget } from '@pkg/main/filesSurface/FilesSurfaceService';

import { FilesTool } from '../files/common';

import type { ToolResponse } from '../base';

interface FilesRecord { file: { id: string; collection_id: string; path: string } }

/** Adapts the files_surface manifest operations to the owner-checked main service. */
export class FilesSurfaceWorker extends FilesTool {
  name = '';
  description = '';
  private readonly destinationRouter = new FilesOpenDestinationRouter();

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const callerId = this.callerId();
    const service = FilesSurfaceService.getInstance();
    const surfaceId = typeof input.surface_id === 'string' ? input.surface_id.trim() : '';
    switch (this.operation()) {
    case 'open':
      return this.respond(await service.open(callerId, await this.resolveTarget(input), input.viewport, input.confirm_default ?? false));
    case 'list':
      return this.respond(service.list(callerId));
    case 'read':
      return this.respond(await service.read(callerId, surfaceId));
    case 'click':
      return this.respond(await service.click(callerId, surfaceId, input.selector, input.x, input.y, input.click_count ?? 1));
    case 'hover':
      return this.respond(await service.hover(callerId, surfaceId, input.selector, input.x, input.y));
    case 'type':
      return this.respond(await service.type(callerId, surfaceId, input.text));
    case 'press':
      return this.respond(await service.press(callerId, surfaceId, input.key, {
        shift: input.shift, meta: input.meta, ctrl: input.ctrl, alt: input.alt,
      }));
    case 'copy':
      return this.respond(await service.copy(callerId, surfaceId));
    case 'cut':
      return this.respond(await service.cut(callerId, surfaceId));
    case 'paste':
      return this.respond(await service.paste(callerId, surfaceId));
    case 'clipboard_set':
      return this.respond(await service.clipboardSet(callerId, surfaceId, input.data));
    case 'clipboard_get':
      return this.respond(await service.clipboardGet(callerId, surfaceId));
    case 'set_value':
      return this.respond(await service.setValue(callerId, surfaceId, input.selector, input.value));
    case 'dialogs':
      return this.respond(await service.dialogs(callerId, surfaceId));
    case 'set_confirm_default':
      return this.respond(await service.setConfirmDefault(callerId, surfaceId, input.confirm_default));
    case 'screenshot':
      return this.respond(await service.screenshot(callerId, surfaceId, input.viewport));
    case 'set_viewport':
      return this.respond(await service.setViewport(callerId, surfaceId, { width: input.width, height: input.height }));
    case 'close':
      return this.respond(service.close(callerId, surfaceId));
    default:
      throw new Error(`Unknown Files surface operation: ${ this.operation() }`);
    }
  }

  private callerId(): string {
    const caller = TabCaller.fromToolState(this.state);
    if (caller.jobId && Number.isSafeInteger(caller.taskIndex) && caller.taskIndex! >= 0) return `${ caller.jobId }#${ caller.taskIndex }`;
    const thread = caller.executionThreadId || caller.threadId;
    if (!thread || thread === 'default') throw new Error('Files surfaces require a caller with a job task or thread identity; refusing the shared default identity');
    return thread;
  }

  private operation(): string {
    const prefix = 'files_surface_';
    return this.name.startsWith(prefix) ? this.name.slice(prefix.length) : this.name;
  }

  private respond(value: unknown): ToolResponse {
    return { successBoolean: true, responseString: JSON.stringify(value) ?? 'null' };
  }

  private async resolveTarget(input: any): Promise<FilesSurfaceTarget> {
    const hasPath = input.path !== undefined && input.path !== null;
    let fileId = typeof input.file_id === 'string' ? input.file_id.trim() : '';
    if (!hasPath && !fileId) throw new Error('path or file_id is required');

    let collectionId = '';
    let resolvedPath = '';
    if (hasPath) {
      const absolutePath = this.normalizePath(String(input.path));
      const resolved = await this.resolvePath({ ...input, path: absolutePath });
      if (!resolved) throw new Error('That Sulla Files path was not found');
      if (resolved.kind !== 'file') throw new Error('A Files editor surface requires a document or spreadsheet file, not a folder');
      if (!resolved.fileId) throw new Error('Sulla Files did not resolve a file id for that path');
      fileId = resolved.fileId;
      collectionId = resolved.collectionId;
      const requested = absolutePath.slice('/mnt/sulla-files/'.length);
      const fileName = requested.slice(requested.lastIndexOf('/') + 1);
      resolvedPath = resolved.folderPath === undefined ? requested : (resolved.folderPath ? `${ resolved.folderPath }/${ fileName }` : fileName);
    } else {
      let record: FilesRecord;
      try {
        record = await this.containerJson<FilesRecord>(`/v1/agent-files/${ encodeURIComponent(fileId) }`, input);
      } catch (error) {
        if (error instanceof Error && /not found/i.test(error.message)) throw new Error('That Sulla Files file_id was not found', { cause: error });
        throw error;
      }
      if (!record?.file || typeof record.file.id !== 'string' || typeof record.file.collection_id !== 'string' || typeof record.file.path !== 'string') {
        throw new Error('That Sulla Files file_id was not found');
      }
      fileId = record.file.id;
      collectionId = record.file.collection_id;
      resolvedPath = record.file.path;
    }

    if (this.destinationRouter.resolve(resolvedPath, 'edit').destination !== 'document-editor') {
      throw new Error('files_surface supports document and spreadsheet files that open in the real Files editor');
    }
    if (!fileId || !collectionId || !resolvedPath) throw new Error('Sulla Files returned incomplete document metadata');
    return { fileId, path: resolvedPath, collectionId };
  }

  private normalizePath(value: string): string {
    const trimmed = value.trim().replaceAll('\\', '/');
    const root = '/mnt/sulla-files/';
    if (!trimmed) throw new Error('path must identify a file inside Sulla Files');
    if (trimmed === root.slice(0, -1) || trimmed === root) throw new Error('A Files editor surface requires a document or spreadsheet file, not a folder');
    const absolute = trimmed.startsWith(root) ? trimmed : `${ root }${ trimmed }`;
    if ((trimmed.startsWith('/') && !trimmed.startsWith(root)) || /^[a-zA-Z]:\//u.test(trimmed)
      || /^[a-zA-Z][a-zA-Z\d+.-]*:/u.test(trimmed)) {
      throw new Error('path must be relative to Sulla Files or begin with /mnt/sulla-files/; paths outside Sulla Files are not allowed');
    }
    const relative = absolute.slice(root.length);
    if (!relative || relative.split('/').some(part => !part || part === '.' || part === '..')) {
      throw new Error('path must identify a file inside Sulla Files');
    }
    return absolute;
  }
}
