// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';

import { FilesApiError, getSullaFilesClient } from './sullaFilesClient';
import { getIntegrationService } from '@pkg/agent/services/IntegrationService';

const FILES_RETRY_DELAY_MS = 1_500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class SullaFilesIpcUploadService {
  private filesReadyRetry?:ReturnType<typeof setTimeout>;

  constructor(private readonly filesClient = getSullaFilesClient()) {}

  private filesTemporarilyUnavailable(error:unknown):boolean {
    return error instanceof FilesApiError ? error.status >= 500
      : error instanceof TypeError || (error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)) ||
        (error instanceof Error && (error.message === 'Files service is unavailable' ||
          /net::ERR_(CONNECTION_(REFUSED|RESET|CLOSED|ABORTED)|EMPTY_RESPONSE|TIMED_OUT|NETWORK_CHANGED)\b/.test(error.message)));
  }

  private queueFilesReadyRetry():void {
    if (this.filesReadyRetry) return;
    this.filesReadyRetry = setTimeout(() => {
      this.filesReadyRetry = undefined;
      void this.filesClient.request('/healthz', { signal: AbortSignal.timeout(3_000) })
        .then(response => response.body?.cancel()).catch(() => undefined);
    }, FILES_RETRY_DELAY_MS);
    this.filesReadyRetry.unref();
  }

  async readyFilesJson<T>(endpoint:string, init:RequestInit):Promise<T> {
    try { return await this.filesClient.json<T>(endpoint, init) }
    catch (error) {
      if (!this.filesTemporarilyUnavailable(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, FILES_RETRY_DELAY_MS));
      try { return await this.filesClient.json<T>(endpoint, init) }
      catch (retryError) {
        if (this.filesTemporarilyUnavailable(retryError)) this.queueFilesReadyRetry();
        throw retryError;
      }
    }
  }

  async cloudFilesAvailable():Promise<boolean> {
    try {
      const account = await getIntegrationService().getConnectionStatus('sulla-cloud');
      if (!account.connected) return false;
      const { getCloudConnectionStatus } = await import('@pkg/main/cloud/cloudLifecycle');
      const cloud = await getCloudConnectionStatus();
      return cloud.signedIn && cloud.device.registered && !cloud.device.revoked && cloud.channel?.state === 'connected';
    } catch { return false }
  }

  async json(endpoint:string, init:RequestInit = {}, server = false):Promise<unknown> {
    return this.filesClient.json(endpoint, init, { server });
  }

  private stableUploadIdentity(left:fs.BigIntStats, right:fs.BigIntStats):boolean {
    return left.dev === right.dev && left.ino === right.ino && left.size === right.size && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
  }

  private storedPath(destination:string, name:string):string {
    const normalized = destination.replaceAll('\\', '/').replace(/^\/+|\/+$/g, '');
    if (normalized.split('/').some(part => part === '.' || part === '..')) throw new Error('Upload destination is not a valid Files folder');
    return [normalized, path.basename(name)].filter(Boolean).join('/');
  }

  private async openStableUpload(source:string):Promise<{ file:Awaited<ReturnType<typeof fs.promises.open>>; before:fs.BigIntStats; size:number; contentHash:string }> {
    const selected = await fs.promises.lstat(source, { bigint: true });
    if (!selected.isFile() || selected.isSymbolicLink()) throw new Error('Only regular files can be uploaded');
    if (selected.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Selected file is too large to address safely');
    const file = await fs.promises.open(source, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
    try {
      const before = await file.stat({ bigint: true });
      if (!this.stableUploadIdentity(selected, before)) throw new Error('Selected file changed before it could be read');
      const hash = crypto.createHash('sha256');
      let total = 0;
      const stream = before.size ? fs.createReadStream(source, { fd:file.fd, autoClose:false, start:0, end:Number(before.size) - 1, highWaterMark:4 * 1024 * 1024 }) : Readable.from([]);
      try {
        for await (const part of stream) { total += part.byteLength; hash.update(part) }
      } finally { stream.destroy() }
      const [after, pathname] = await Promise.all([file.stat({ bigint:true }), fs.promises.lstat(source, { bigint:true })]);
      if (!this.stableUploadIdentity(before, after) || !this.stableUploadIdentity(after, pathname) || total !== Number(after.size)) {
        throw new Error('Selected file changed while its upload was being prepared');
      }
      return { file, before, size:Number(before.size), contentHash:hash.digest('hex') };
    } catch (error) { await file.close(); throw error }
  }

  private async verifyCommittedUpload(
    source:string,
    file:Awaited<ReturnType<typeof fs.promises.open>>,
    before:fs.BigIntStats,
    expectedSize:number,
    expectedHash:string,
  ):Promise<string | undefined> {
    try {
      const [after, pathname] = await Promise.all([file.stat({ bigint: true }), fs.promises.lstat(source, { bigint: true })]);
      if (this.stableUploadIdentity(before, after) && this.stableUploadIdentity(after, pathname) && Number(after.size) === expectedSize) return undefined;
    } catch { /* The server already committed the upload; report the source's current state below. */ }

    try {
      const current = await this.openStableUpload(source);
      try {
        return current.contentHash === expectedHash
          ? undefined
          : 'the local file contents changed after Files accepted the upload; the server copy contains the uploaded bytes';
      } finally { await current.file.close() }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return `Files accepted the upload, but the local source changed or became unavailable before it could be re-verified (${ detail })`;
    }
  }

  async importPaths(paths:string[], destination = '', progress?:(value:{current:number;total:number;name:string;percent:number;done:boolean;warning?:string}) => void, collectionId?:string):Promise<number> {
    if (!collectionId || !UUID.test(collectionId)) throw new Error('Choose a Files collection before uploading');
    if (!Array.isArray(paths) || paths.length > 250) throw new Error('Choose no more than 250 files at once');
    let imported = 0;
    for (const [index, source] of paths.entries()) {
      progress?.({ current:index + 1, total:paths.length, name:path.basename(source), percent:12, done:false });
      const target = this.storedPath(destination, source);
      const upload = await this.openStableUpload(source);
      let sourceStream:Readable | undefined;
      try {
        sourceStream = upload.size ? fs.createReadStream(source, { fd:upload.file.fd, start:0, end:upload.size - 1, autoClose:false }) : undefined;
        const stream = sourceStream ? Readable.toWeb(sourceStream) : undefined;
        const init = {
          method:'PUT',
          headers:{ 'content-type':'application/octet-stream', 'content-length':String(upload.size), 'x-sulla-content-hash':upload.contentHash },
          body:(stream ?? new Uint8Array(0)) as unknown as BodyInit,
          duplex:'half',
        } as RequestInit & { duplex:'half' };
        const response = await this.filesClient.request(`/v1/files/import?collectionId=${ encodeURIComponent(collectionId) }&path=${ encodeURIComponent(target) }&conflict=keep-both`, init);
        if (!response.ok) throw new FilesApiError((await response.json().catch(() => ({})) as {error?:string}).error ?? `Files upload failed (${ response.status })`, response.status);
        await response.body?.cancel().catch(() => undefined);
        const warning = await this.verifyCommittedUpload(source, upload.file, upload.before, upload.size, upload.contentHash);
        if (warning) console.warn(`[SullaFiles] Upload committed for ${ path.basename(source) }, but ${ warning }`);
        imported++;
        progress?.({
          current:index + 1,
          total:paths.length,
          name:path.basename(source),
          percent:100,
          done:index + 1 === paths.length,
          ...(warning ? { warning } : {}),
        });
      } finally { sourceStream?.destroy(); await upload.file.close() }
    }
    return imported;
  }
}
