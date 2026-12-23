// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { filesContainerJson, filesContainerRequest, FilesHttpError } from '../files/containerClient';
import { GOALS_RECORD_PATH } from './GoalsRecord';

import type { FilesCallerContext } from '../files/containerClient';

export interface GoalsFilesApi {
  json<T>(path: string, context: FilesCallerContext, init?: RequestInit): Promise<T>;
  request(path: string, context: FilesCallerContext, init?: RequestInit): Promise<Response>;
}

export interface GoalsRecordFileSnapshot {
  fileId: string;
  collectionId: string;
  versionId: string;
  content: string;
}

export interface GoalsRecordFilesPort {
  read(context: FilesCallerContext, signal?: AbortSignal): Promise<GoalsRecordFileSnapshot | null>;
  write(content: string, base: GoalsRecordFileSnapshot | null, context: FilesCallerContext): Promise<void>;
}

interface ResolvedGoalsPath { kind?: unknown; fileId?: unknown; collectionId?: unknown }
interface GoalsFileDetail { current_version_id?: unknown }
interface CreatedFile { id?: unknown; current_version_id?: unknown }

/** Sulla Files adapter for the single private, agent-managed Goals JSON file. */
export class GoalsRecordFilesClient implements GoalsRecordFilesPort {
  static readonly MAX_RECORD_BYTES = 512 * 1_024;
  private readonly api: GoalsFilesApi;

  constructor(api: GoalsFilesApi = { json: filesContainerJson, request: filesContainerRequest }) {
    this.api = api;
  }

  async read(context: FilesCallerContext, signal?: AbortSignal): Promise<GoalsRecordFileSnapshot | null> {
    const encodedPath = encodeURIComponent(GOALS_RECORD_PATH);
    let resolved: ResolvedGoalsPath;
    try {
      resolved = await this.api.json<ResolvedGoalsPath>(`/v1/files/resolve?path=${ encodedPath }`, context, { method: 'GET', signal });
    } catch (error) {
      if (error instanceof FilesHttpError && error.status === 404) return null;
      throw error;
    }
    if (resolved?.kind !== 'file' || typeof resolved.fileId !== 'string' || typeof resolved.collectionId !== 'string') {
      throw new Error('Goals path did not resolve to a Files document');
    }
    const detail = await this.api.json<GoalsFileDetail>(`/v1/files/${ encodeURIComponent(resolved.fileId) }`, context, { method: 'GET', signal });
    if (typeof detail?.current_version_id !== 'string' || !detail.current_version_id) {
      throw new Error('Goals file version is unavailable');
    }
    const response = await this.api.request(`/v1/files/${ encodeURIComponent(resolved.fileId) }/download`, context, { method: 'GET', signal });
    if (!response.ok) throw new FilesHttpError(response.status, `Sulla Files returned ${ response.status }`);
    return {
      fileId: resolved.fileId,
      collectionId: resolved.collectionId,
      versionId: detail.current_version_id,
      content: await this.readBoundedText(response, signal),
    };
  }

  async write(content: string, base: GoalsRecordFileSnapshot | null, context: FilesCallerContext): Promise<void> {
    const relativePath = GOALS_RECORD_PATH.slice('/mnt/sulla-files/'.length);
    const collectionId = base?.collectionId ?? await this.homeCollectionId(context);
    let fileId = base?.fileId;
    let expectedVersionId = base?.versionId;
    if (!fileId || !expectedVersionId) {
      await this.ensureFolders(collectionId, context);
      const created = await this.api.json<CreatedFile>('/v1/files/empty', context, {
        method: 'POST',
        body: JSON.stringify({ collectionId, path: relativePath }),
      });
      fileId = typeof created?.id === 'string' ? created.id : '';
      expectedVersionId = typeof created?.current_version_id === 'string' ? created.current_version_id : '';
      if (!fileId || !expectedVersionId) throw new Error('Sulla Files did not return the new Goals file version');
    }
    await this.api.json('/v1/agent-files', context, {
      method: 'POST',
      body: JSON.stringify({
        collectionId,
        path: relativePath,
        fileId,
        expectedVersionId,
        content,
        mime: 'application/json',
        message: 'Update shared goals record',
      }),
    });
  }

  private async homeCollectionId(context: FilesCallerContext): Promise<string> {
    const result = await this.api.json<{ collectionId?: unknown }>('/v1/agent-files/use-case-collection', context, { method: 'GET' });
    if (typeof result?.collectionId !== 'string' || !result.collectionId) throw new Error('Sulla Files home collection is unavailable');
    return result.collectionId;
  }

  private async ensureFolders(collectionId: string, context: FilesCallerContext): Promise<void> {
    const root = '/mnt/sulla-files/';
    const prefixes = ['Memory', 'Memory/sulla', 'Memory/sulla/goals'];
    for (const path of prefixes) {
      try {
        const resolved = await this.api.json<ResolvedGoalsPath>(`/v1/files/resolve?path=${ encodeURIComponent(`${ root }${ path }`) }`, context, { method: 'GET' });
        if (resolved?.kind !== 'folder') throw new Error('Goals storage path contains a non-folder');
      } catch (error) {
        if (!(error instanceof FilesHttpError) || error.status !== 404) throw error;
        await this.api.json('/v1/folders', context, {
          method: 'POST',
          body: JSON.stringify({
            collectionId,
            path,
            description: path === 'Memory/sulla/goals'
              ? 'Agent-managed shared goals record for Heartbeat and the goals writer.'
              : 'Agent-managed memory folder.',
          }),
        });
      }
    }
  }

  private async readBoundedText(response: Response, signal?: AbortSignal): Promise<string> {
    const length = Number(response.headers.get('content-length'));
    if (Number.isFinite(length) && length > GoalsRecordFilesClient.MAX_RECORD_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Goals record exceeds the Files read limit');
    }
    if (!response.body) return '';
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (!signal?.aborted) {
        const result = await reader.read();
        if (result.done) return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total));
        total += result.value.byteLength;
        if (total > GoalsRecordFilesClient.MAX_RECORD_BYTES) throw new Error('Goals record exceeds the Files read limit');
        chunks.push(result.value);
      }
      throw new Error('Goals read timed out');
    } finally {
      await reader.cancel().catch(() => undefined);
      try { reader.releaseLock() } catch { /* The response body is already closed. */ }
    }
  }
}
