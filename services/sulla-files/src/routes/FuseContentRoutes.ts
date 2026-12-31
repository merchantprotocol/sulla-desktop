// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, randomUUID } from 'node:crypto';
import express from 'express';
import { Readable } from 'node:stream';
import type pg from 'pg';

import type { Config } from '../config.js';
import { ContentReadFailureLog } from '../ContentReadFailureLog.js';
import { sendFileStream, streamFileContent } from '../fileStream.js';
import type { TransactionRunner } from '../FilesTransaction.js';
import type { FilesAccessGate, RequestWithIdentity } from '../Http/FilesAccessGate.js';
import { HttpError } from '../Http/HttpError.js';
import type { RequestAuditLog } from '../Http/RequestAuditLog.js';
import type { FilesMetrics } from '../FilesMetrics.js';
import type { FuseWriteRepository } from '../Repositories/FuseWriteRepository.js';
import type { LiveTextCoordinator } from '../Services/LiveTextCoordinator.js';
import type { VersionWriter } from '../Services/VersionWriter.js';
import type { Store } from '../store.js';
import { lockStoredNamespace, lockStoredNamespacePaths } from '../storedNamespace.js';
import { commitStreamedUpload, streamUploadChunks } from '../streamingUpload.js';
import { beginUploadIntent, completeUploadIntent } from '../uploadCleanup.js';

import { FilesRequestInput } from '../Http/FilesRequestInput.js';

/**
 * Files-mount content (moved from app.ts): hashed reads, streamed and small version-checked writes
 * and replace-from-another-file. Every write reads and
 * stages outside its transaction; the transaction only re-checks the snapshot under the path lock.
 */
export class FuseContentRoutes {
  constructor(
    private readonly db:pg.Pool,
    private readonly config:Config,
    private readonly store:Store,
    private readonly access:FilesAccessGate,
    private readonly versions:VersionWriter,
    private readonly transactions:TransactionRunner,
    private readonly writes:FuseWriteRepository,
    private readonly live:LiveTextCoordinator,
    private readonly audit:RequestAuditLog,
    private readonly contentReadFailures:ContentReadFailureLog,
    private readonly metrics?:FilesMetrics,
  ) {}

  register(app:express.Express):void {
    app.get('/v1/fuse/write-capabilities', (_request, response) => response.json({ strictContentCas: 1 }));
    app.get('/v1/fuse/files/:id/content', async(request:RequestWithIdentity, response, next) => {
      const controller = new AbortController(); const abort = () => controller.abort();
      request.once('aborted', abort); response.once('close', abort);
      let readVersionId:string | undefined;
      try {
        let file = await this.access.requireFile(request, request.params.id, 'view');
        if(this.live.sessions.has(file.id)){await this.live.flushForRead(file.id);file=await this.access.requireFile(request,file.id,'view');}
        readVersionId = file.current_version_id;
        const requestedVersion=request.header('if-match')?.replace(/^W\//,'').replace(/^"|"$/g,'');
        if(requestedVersion && requestedVersion!=='*' && requestedVersion!==file.current_version_id) {
          response.setHeader('ETag',`"${file.current_version_id}"`);
          return response.sendStatus(412);
        }
        const content = await streamFileContent(this.db,this.config,this.store,file.id,file.current_version_id,request.header('range'),controller.signal);
        if (!content) return response.sendStatus(404);
        response.setHeader('ETag', `"${ file.current_version_id }"`);
        await sendFileStream(request,response,content);
      } catch(error) {
        if (!controller.signal.aborted && ContentReadFailureLog.isServerFailure(error)) this.contentReadFailures.report(error, { route: 'fuse-read', fileId: request.params.id, versionId: readVersionId });
        if (!controller.signal.aborted && !response.headersSent) next(error);
        else if (!controller.signal.aborted) response.destroy(error as Error);
      } finally { request.off('aborted',abort); response.off('close',abort) }
    });
    app.put(['/v1/fuse/files/:id/content/stream', '/v1/fuse/files/:id/content/stream-cas'], async(request:RequestWithIdentity, response, next) => {
      const uploadId=randomUUID();
      try {
        const file=await this.access.requireFile(request,request.params.id,'edit');
        const { match, sourceHash } = this.writeBase(request);
        const declaredBytes=Number(request.header('content-length'));
        if(!Number.isSafeInteger(declaredBytes)||declaredBytes<0) throw new HttpError(400,'valid content-length is required');
        const actor=this.access.identity(request);
        const contentHash=request.header('x-sulla-content-hash')?.toLowerCase();
        // Identical content is a no-op: a write of the bytes the head already holds (including a retried
        // upload whose first attempt committed) answers with the current version and moves nothing.
        if(await this.currentHoldsContent(file,contentHash,declaredBytes)) {
          request.resume();
          response.setHeader('ETag',`"${file.current_version_id}"`); response.setHeader('X-Sulla-Source-Hash',contentHash!);
          return response.json({id:file.id,collectionId:file.collection_id,path:file.path,mime:file.mime,size:Number(file.size),versionId:file.current_version_id,sourceHash:contentHash,mtimeMs:Date.now()});
        }
        // Compare-and-swap is opt-in: only a caller that names a base version can be refused as stale.
        if(match!==undefined&&match!==file.current_version_id) throw new HttpError(409,'Files mount version changed');
        if (match!==undefined&&sourceHash!==undefined) {
          const baseContent=await streamFileContent(this.db,this.config,this.store,file.id,match,undefined,new AbortController().signal);
          if(!baseContent) throw new HttpError(409,'Files mount version changed');
          const baseHash=createHash('sha256');
          for await (const part of baseContent.body) baseHash.update(part);
          if(sourceHash!==baseHash.digest('hex')) throw new HttpError(409,'Files mount version changed');
        }
        // Phase 1 (no transaction): read the body, encrypt and publish chunks under an upload intent.
        await beginUploadIntent(this.db,uploadId,file.collection_id);
        const uploadInput={uploadId,collectionId:file.collection_id,path:file.path,mime:file.mime,expectedBytes:declaredBytes,actor,body:request,intentDb:this.db,
          existingFile:{id:file.id,current_version_id:match??file.current_version_id},message:'Updated through the Files mount'};
        const streamed=await streamUploadChunks(this.config,this.store,uploadInput);
        // Phase 2: a short transaction that only re-checks the version and records metadata.
        const written=await this.transactions.run('fuse-write-stream',async client=>{
          await lockStoredNamespace(client,file.collection_id,file.path);
          // Hold the file row so the head this version is parented on cannot move before it commits.
          await this.writes.lockReplacementFiles(client,[file.id]);
          const current=await this.access.requireFile(request,file.id,'edit',client);
          if(current.path!==file.path||current.collection_id!==file.collection_id) throw new HttpError(409,'Files changed concurrently or are busy; retry the write');
          if(match!==undefined&&current.current_version_id!==match) throw new HttpError(409,'Files mount version changed');
          // Without a base the write lands on the locked current head as a new version; history keeps the prior head.
          const baseVersionId=current.current_version_id;
          const result=await commitStreamedUpload(client,{...uploadInput,existingFile:{id:file.id,current_version_id:baseVersionId}},streamed);
          await this.audit.record(request,'fuse-write',result,{versionId:result.current_version_id,publicationStatus:result.publication_status},client);
          return {result,baseVersionId};
        });
        await completeUploadIntent(this.db,uploadId).catch(()=>undefined);
        const result=written.result;
        await this.live.adoptVersion(request,file.id,written.baseVersionId,result.current_version_id,'filesystem');
        const hash=result.source_hash;
        response.setHeader('ETag',`"${result.current_version_id}"`); response.setHeader('X-Sulla-Source-Hash',hash);
        response.json({id:result.id,collectionId:result.collection_id,path:result.path,mime:result.mime,size:result.size,versionId:result.current_version_id,sourceHash:hash,mtimeMs:Date.now()});
      } catch(error) { next(error) }
    });
    app.put(['/v1/fuse/files/:id/content', '/v1/fuse/files/:id/content-cas'], express.raw({ type: '*/*', limit: '4mb' }), async(request:RequestWithIdentity, response, next) => { try {
      const routeStarted = performance.now();
      const { match, sourceHash } = this.writeBase(request);
      const written = await this.contentWrite(request, request.params.id, match, sourceHash, Buffer.from(request.body as Buffer))
        .catch(error => { if (ContentReadFailureLog.isServerFailure(error)) this.contentReadFailures.report(error, { route: 'fuse-write', fileId: request.params.id, versionId: match }); throw error });
      const result = written.result;
      if(written.baseVersionId!==result.current_version_id)await this.live.adoptVersion(request,result.id,written.baseVersionId,result.current_version_id,'filesystem');
      response.setHeader('ETag',`"${result.current_version_id}"`); response.setHeader('X-Sulla-Source-Hash',written.sourceHash);
      this.metrics?.observeFuseRoute(performance.now() - routeStarted);
      response.json({id:result.id,collectionId:result.collection_id,path:result.path,mime:result.mime,size:result.size,versionId:result.current_version_id,sourceHash:written.sourceHash,mtimeMs:Date.now()});
    } catch (error) { next(error) } });
    app.post('/v1/fuse/files/:id/replace',async(request:RequestWithIdentity,response,next)=>{ try {
      const routeStarted = performance.now();
      const actor=this.access.identity(request); const sourceFileId=String(request.body.sourceFileId??'');
      if(!sourceFileId) throw new HttpError(400,'sourceFileId is required');
      if(sourceFileId===request.params.id) throw new HttpError(400,'replacement source must differ from target');
      // Both bases are optional. Without them the source's current bytes become a new version on the
      // target's current head (taken under the row locks below); a named stale base still gets 409.
      const targetBase=this.ifMatch(request);
      const suppliedSource=request.body.sourceVersionId;
      if(suppliedSource!==undefined&&suppliedSource!==null&&(typeof suppliedSource!=='string'||!FilesRequestInput.UUID.test(suppliedSource))) throw new HttpError(400,'sourceVersionId must be a version id');
      // Stream and encrypt the immutable source version first; no whole-file Buffer is held in memory.
      const target=await this.access.requireFile(request,request.params.id,'edit'); const source=await this.access.requireFile(request,sourceFileId,'edit');
      if(target.collection_id!==source.collection_id) throw new HttpError(400,'replacement source must be in the target collection');
      const sourceBase:string=typeof suppliedSource==='string'?suppliedSource:source.current_version_id;
      if((targetBase!==undefined&&target.current_version_id!==targetBase)||source.current_version_id!==sourceBase)
        throw new HttpError(409,'Files changed since the replacement was prepared');
      const content=await streamFileContent(this.db,this.config,this.store,source.id,sourceBase,undefined,new AbortController().signal);
      if(!content) throw new HttpError(404,'Files replacement source version is unavailable');
      const uploadId=randomUUID();
      await beginUploadIntent(this.db,uploadId,target.collection_id);
      const body=Readable.from(content.body);
      const streamed=await streamUploadChunks(this.config,this.store,{uploadId,collectionId:target.collection_id,expectedBytes:content.size,body,intentDb:this.db})
        .finally(()=>body.destroy());
      const result=await this.transactions.run('fuse-replace',async client=>{
        // The collection stays shared (only broad renames/moves exclude it); the target and source
        // paths are locked exclusively, so creates elsewhere in the collection run in parallel.
        await lockStoredNamespacePaths(client,target.collection_id,[target.path,source.path]);
        await this.writes.lockReplacementFiles(client,[target.id,source.id]);
        const lockedTarget=await this.access.requireFile(request,target.id,'edit',client); const lockedSource=await this.access.requireFile(request,source.id,'edit',client);
        if(lockedTarget.current_version_id!==target.current_version_id||lockedTarget.path!==target.path||lockedSource.current_version_id!==source.current_version_id||lockedSource.path!==source.path||lockedSource.collection_id!==source.collection_id||lockedSource.deleted_at)
          throw new HttpError(409,'Files changed concurrently or are busy; retry the replace');
        const result=await commitStreamedUpload(client,{uploadId,collectionId:target.collection_id,fileId:target.id,path:target.path,mime:source.mime,
          expectedBytes:content.size,actor,body,intentDb:this.db,existingFile:{id:lockedTarget.id,current_version_id:lockedTarget.current_version_id},
          message:'Replaced through the Files mount'},streamed);
        await this.writes.trash(client,source.id);
        await this.audit.record(request,'fuse-write',result,{versionId:result.current_version_id,replacedSourceFileId:source.id},client);
        return result;
      });
      await completeUploadIntent(this.db,uploadId).catch(()=>undefined);
      await this.live.adoptVersion(request,target.id,target.current_version_id,result.current_version_id,'filesystem');
      this.metrics?.observeFuseRoute(performance.now() - routeStarted);
      const nextHash=streamed.sourceHash;
      response.setHeader('ETag',`"${result.current_version_id}"`); response.setHeader('X-Sulla-Source-Hash',nextHash);
      response.json({id:result.id,collectionId:result.collection_id,path:result.path,mime:result.mime,size:result.size,versionId:result.current_version_id,sourceHash:nextHash,mtimeMs:Date.now()});
    } catch(error){next(error)} });
  }

  /**
   * Parses the optional write base. If-Match names the version the writer started from; X-Sulla-Source-Hash
   * is the digest of the bytes it read at that version. Neither is required: mount writes always carry the
   * whole file, so a write without a base is a complete replacement that lands on the current head as a
   * new version. The source hash only adds a check when it is paired with If-Match. A malformed value is 400.
   */
  private writeBase(request:RequestWithIdentity):{ match?:string; sourceHash?:string } {
    const match=this.ifMatch(request);
    const truncate=request.header('x-sulla-write-mode')==='truncate';
    const rawHash=request.header('x-sulla-source-hash');
    if(rawHash!==undefined&&rawHash!==''&&!/^[0-9a-f]{64}$/i.test(rawHash)) throw new HttpError(400,'X-Sulla-Source-Hash must be a sha256 hex digest');
    // O_TRUNC never read the old bytes, so it has no source hash to check.
    const sourceHash=truncate||!rawHash?undefined:rawHash.toLowerCase();
    return { match, sourceHash };
  }

  /** The If-Match version, when one is sent. A malformed If-Match is 400, never a silent unconditional write. */
  private ifMatch(request:RequestWithIdentity):string | undefined {
    const header=request.header('if-match');
    if(header===undefined||header==='') return undefined;
    const match=header.match(/^"([0-9a-f-]+)"$/i)?.[1];
    if(!match||!FilesRequestInput.UUID.test(match)) throw new HttpError(400,'If-Match must name a Files version');
    return match;
  }

  /** True when the file's current version already holds exactly these bytes (sha256 and size). */
  private async currentHoldsContent(file:any, contentHash:string | undefined, size:number):Promise<boolean> {
    if(!contentHash||!/^[0-9a-f]{64}$/.test(contentHash)||Number(file.size)!==size) return false;
    const current=await streamFileContent(this.db,this.config,this.store,file.id,file.current_version_id,undefined,new AbortController().signal);
    if(!current) return false;
    const currentHash=createHash('sha256'); for await (const part of current.body) currentHash.update(part);
    return currentHash.digest('hex')===contentHash;
  }

  private async storedContentHash(fileId:string,versionId:string):Promise<string> {
    const content=await streamFileContent(this.db,this.config,this.store,fileId,versionId,undefined,new AbortController().signal);
    if(!content) throw new HttpError(409,'Files version content is unavailable');
    const hash=createHash('sha256');
    for await(const part of content.body) hash.update(part);
    return hash.digest('hex');
  }

  /** Buffered mount writes are full replacements, never inferred editor intent. A missing base writes on the current head. */
  private async contentWrite(request:RequestWithIdentity, fileId:string, match:string | undefined, sourceHash:string | undefined, submitted:Buffer) {
    const actor = this.access.identity(request);
    const file = await this.access.requireFile(request, fileId, 'edit');
    const sha256 = (bytes:Buffer) => createHash('sha256').update(bytes).digest('hex');
    const submittedHash = sha256(submitted);
    const stale = match !== undefined && match !== file.current_version_id;
    // Read the head only when a check needs it: a stale base, a supplied source hash, or a write whose
    // size matches the head (the identical-content no-op).
    if (stale || (match !== undefined && sourceHash !== undefined) || Number(file.size) === submitted.length) {
      const currentHash = await this.storedContentHash(file.id, file.current_version_id);
      // Identical content (or a replay of an already-committed write) is a no-op; never move the head.
      if (currentHash === submittedHash) return { result: file, sourceHash: submittedHash, baseVersionId:file.current_version_id };
      if (stale) throw new HttpError(409, 'Files mount version changed');
      if (match !== undefined && sourceHash !== undefined && sourceHash !== currentHash) throw new HttpError(409, 'Files mount version changed');
    }
    const staged = await this.versions.stage(file.collection_id, submitted);
    const written = await this.transactions.run('fuse-write', async client => {
      await lockStoredNamespace(client, file.collection_id, file.path);
      const current = await this.access.requireFile(request, file.id, 'edit', client);
      if (current.path !== file.path || current.collection_id !== file.collection_id)
        throw new HttpError(409, 'Files changed concurrently or are busy; retry the write');
      if (match !== undefined && current.current_version_id !== match) throw new HttpError(409, 'Files mount version changed');
      // versions.insert locks the file row; without a base the new version is parented on that locked head.
      const baseVersionId=current.current_version_id;
      const result = await this.versions.insert(client, { collectionId: file.collection_id, fileId: file.id, path: file.path, mime: file.mime,
        bytes: submitted, staged, actor, createdByType: actor.agentId ? 'agent' : 'agent-run', createdById: actor.agentId ?? actor.jobId ?? actor.userId,
        message: 'Updated through the Files mount', baseVersionId: match });
      await this.audit.record(request,'fuse-write',result,{versionId:result.current_version_id,publicationStatus:result.publication_status},client);
      return {result,baseVersionId};
    });
    return {result:written.result,sourceHash:staged.sourceHash,baseVersionId:written.baseVersionId};
  }
}
