// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { appendAuditLine, type AuditEventInput, type AuditEventLine } from './auditChain.js';
import { auditContext } from './auditContext.js';
import { TransactionRunner } from './FilesTransaction.js';
import { AuditSpoolRepository, type AuditLogFileRow, type AuditSpoolFailure, type AuditSpoolRetryPolicy, type AuditSpoolRow } from './Repositories/AuditSpoolRepository.js';
import { StoredNamespaceRepository } from './Repositories/StoredNamespaceRepository.js';
import { StoredNamespaceGuard } from './Services/StoredNamespaceGuard.js';

import type pg from 'pg';

export function validateAuditEvent(value:unknown):AuditEventInput {
  const fail = () => { throw Object.assign(new Error('Invalid audit event'), {status:400}) };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return fail();
  const input = value as Record<string,unknown>;
  if (!['file','vault-secret'].includes(String(input.subjectKind)) || typeof input.subjectId !== 'string' ||
      !/^[A-Za-z0-9_-]{1,200}$/.test(input.subjectId) || input.subjectId.includes('..')) return fail();
  for (const key of ['actor','action','result']) if (typeof input[key] !== 'string' || !input[key] || (input[key] as string).length > 256) return fail();
  for (const key of ['path','requestId']) if (input[key] !== undefined && (typeof input[key] !== 'string' || (input[key] as string).length > 4096)) return fail();
  const inspect = (value:unknown):void => {
    if (!value || typeof value !== 'object') return;
    for (const [key,item] of Object.entries(value)) {
      if (['value','secret','password','token'].includes(key.toLowerCase())) fail();
      inspect(item);
    }
  };
  if (input.meta !== undefined) {
    if (!input.meta || typeof input.meta !== 'object' || Array.isArray(input.meta)) return fail();
    inspect(input.meta);
  }
  return {subjectKind:String(input.subjectKind),subjectId:input.subjectId,action:String(input.action),actor:String(input.actor),result:String(input.result),
    ...(input.path !== undefined ? {path:input.path as string} : {}), ...(input.requestId !== undefined ? {requestId:input.requestId as string} : {}),
    ...(input.meta !== undefined ? {meta:input.meta as Record<string,unknown>} : {})};
}

export interface AuditStagedContent { readonly collectionId:string; readonly size:number }

interface PreparedAuditLog<Staged extends AuditStagedContent> {
  path:string;
  existing:AuditLogFileRow | undefined;
  content:Buffer;
  staged:Staged;
}

/**
 * Queue and append are separate: a failed append never rolls back the user's operation.
 *
 * Each delivery reads the subject's audit log, appends the next chained line and encrypts the
 * new content with no transaction open; the transaction only re-checks that nothing moved on
 * (the spool row is still pending, the log is still at the version that was read) and records
 * the version. The old shape held BEGIN and the Logs namespace lock while it read the log
 * through the pool and wrote chunks, which under load waited on the pool past Postgres's
 * idle-in-transaction timeout and then kept using the terminated client.
 */
export class FileAuditWriter<Staged extends AuditStagedContent = AuditStagedContent> {
  private static readonly maxAttempts = 6;
  private static readonly initialRetryDelaySeconds = 5;
  private static readonly maxRetryDelaySeconds = 300;
  private static readonly maxBatchesPerDrain = 5;
  private static readonly batchSize = 100;
  private running = false;
  private readonly transactions:TransactionRunner;
  private readonly spool:AuditSpoolRepository;
  private readonly namespace:StoredNamespaceGuard;
  private readonly retryPolicy:AuditSpoolRetryPolicy = {
    maxAttempts:FileAuditWriter.maxAttempts,
    initialDelaySeconds:FileAuditWriter.initialRetryDelaySeconds,
    maxDelaySeconds:FileAuditWriter.maxRetryDelaySeconds,
  };
  constructor(db:pg.Pool, private readonly read:(id:string,versionId:string)=>Promise<Buffer>,
    private readonly stage:(collectionId:string,bytes:Buffer)=>Promise<Staged>,
    private readonly write:(client:pg.PoolClient,collectionId:string,path:string,bytes:Buffer,staged:Staged,fileId?:string,baseVersionId?:string | null)=>Promise<unknown>,
    transactions?:TransactionRunner, spool?:AuditSpoolRepository, namespace?:StoredNamespaceGuard) {
    this.transactions = transactions ?? new TransactionRunner(db);
    this.spool = spool ?? new AuditSpoolRepository(db);
    this.namespace = namespace ?? new StoredNamespaceGuard(new StoredNamespaceRepository());
  }

  async drain():Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await auditContext.run({actor:'sulla-files',requestId:''}, async() => {
        for (let count=0; count<FileAuditWriter.maxBatchesPerDrain; count++) {
          const pending = await this.spool.pendingBatch(FileAuditWriter.batchSize);
          if (!pending.length) break;
          let logs:{collectionId:string | undefined; prepared:Array<PreparedAuditLog<Staged>>; invalidErrors:Map<string,unknown>};
          try {
            logs = await this.prepareBatch(pending);
            const outcome = await this.appendBatch(pending, logs);
            if (outcome==='busy') break;
            if (outcome==='stale') {
              if (!await this.deliverIndividually(pending)) break;
              continue;
            }
            if (outcome==='missing') continue;
          } catch(error) {
            console.error('[SullaFiles] audit append batch failed; isolating spool rows', {count:pending.length,error:this.describeError(error)});
            if (!await this.deliverIndividually(pending)) break;
          }
        }
      });
    } finally { this.running=false }
  }

  private async appendBatch(pending:AuditSpoolRow[], logs:{collectionId:string | undefined; prepared:Array<PreparedAuditLog<Staged>>; invalidErrors:Map<string,unknown>}):Promise<'appended' | 'busy' | 'stale' | 'missing'> {
    const validIds = pending.filter(row => !logs.invalidErrors.has(String(row.id))).map(row => row.id);
    const invalidFailures:AuditSpoolFailure[] = [...logs.invalidErrors].map(([id,error]) => ({ id, message:this.describeError(error), retryable:false }));
    return this.transactions.run('audit-append', async client => {
      // One delivery lock preserves global spool ordering, including while a batch is split after a failure.
      if (!await this.spool.tryDeliveryLock(client)) return 'busy' as const;
      const locked = await this.spool.lockPendingBatch(client, pending.map(row => row.id));
      if (locked.length !== pending.length) return 'missing' as const;
      for (const item of logs.prepared) {
        await this.namespace.lock(client, logs.collectionId!, item.path);
        const current=await this.spool.lockLogFile(client, logs.collectionId!, item.path);
        if ((current?.current_version_id ?? null) !== (item.existing?.current_version_id ?? null)) return 'stale' as const;
      }
      for (const item of logs.prepared) {
        await this.write(client, logs.collectionId!, item.path, item.content, item.staged, item.existing?.id, item.existing?.current_version_id);
      }
      await this.spool.recordFailuresInTransaction(client, invalidFailures, this.retryPolicy);
      await this.spool.deletePendingBatch(client, validIds);
      return 'appended' as const;
    });
  }

  /** Splits a failed batch into ordered row appends so one bad event cannot stop other chains. */
  private async deliverIndividually(pending:AuditSpoolRow[]):Promise<boolean> {
    const failures:AuditSpoolFailure[] = [];
    const blockedPaths = new Set<string>();
    let continueDrain = true;
    for (const row of pending) {
      const path = this.auditPathForRow(row);
      if (path && blockedPaths.has(path)) continue;
      try {
        const logs = await this.prepareBatch([row]);
        const invalidError = logs.invalidErrors.get(String(row.id));
        if (invalidError !== undefined) {
          failures.push({ id:row.id, message:this.describeError(invalidError), retryable:false });
          if (path) blockedPaths.add(path);
          continue;
        }
        const outcome = await this.appendBatch([row], logs);
        if (outcome==='busy') { continueDrain=false; break; }
        if (outcome==='missing') continue;
        if (outcome==='stale') throw new Error('Audit log head changed before append');
      } catch(error) {
        const retryable = this.isRetryableError(error);
        failures.push({ id:row.id, message:this.describeError(error), retryable });
        if (path) blockedPaths.add(path);
      }
    }
    if (failures.length) {
      try { await this.spool.recordFailures(failures, this.retryPolicy) }
      catch(error) { console.error('[SullaFiles] audit retry state update failed', {count:failures.length,error:this.describeError(error)}) }
    }
    return continueDrain;
  }

  private isRetryableError(error:unknown):boolean {
    if (error && typeof error === 'object') {
      const status = (error as {status?:unknown}).status;
      if (typeof status === 'number') return status === 408 || status === 409 || status === 429 || status >= 500;
      const code = (error as {code?:unknown}).code;
      if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return !['22','23','42'].includes(code.slice(0, 2));
    }
    return true;
  }

  private describeError(error:unknown):string {
    if (error instanceof Error) {
      const status = (error as Error & {status?:unknown}).status;
      const name = error.constructor?.name || error.name || 'Error';
      return `${name}${typeof status === 'number' ? ` (${status})` : ''}: ${error.message}`.slice(0, 2000);
    }
    if (error && typeof error === 'object') {
      const details = error as {name?:unknown; message?:unknown};
      const name = typeof details.name === 'string' ? details.name : error.constructor?.name || 'Error';
      const message = typeof details.message === 'string' ? details.message : String(error);
      return `${name}: ${message}`.slice(0, 2000);
    }
    return `UnknownError: ${String(error)}`.slice(0, 2000);
  }

  private auditPathForRow(row:AuditSpoolRow):string | undefined {
    try {
      const input = validateAuditEvent(row.event);
      return `audit/${input.subjectKind==='vault-secret'?'vault':'files'}/${input.subjectId}.jsonl`;
    } catch { return undefined }
  }

  private async prepareBatch(pending:AuditSpoolRow[]):Promise<{collectionId:string | undefined; prepared:Array<PreparedAuditLog<Staged>>; invalidErrors:Map<string,unknown>}> {
    const invalidErrors = new Map<string,unknown>();
    const grouped = new Map<string, { rows:Array<{input:AuditEventInput; ts:string}>; existing?:AuditLogFileRow }>();
    for (const row of pending) {
      try {
        const input=validateAuditEvent(row.event);
        const path=`audit/${input.subjectKind==='vault-secret'?'vault':'files'}/${input.subjectId}.jsonl`;
        let group=grouped.get(path);
        if (!group) { group={rows:[]}; grouped.set(path,group) }
        group.rows.push({input,ts:row.event.ts ?? new Date(row.created_at).toISOString()});
      } catch(error) { invalidErrors.set(String(row.id), error) }
    }
    if (!grouped.size) return {collectionId:undefined,prepared:[],invalidErrors};
    const collectionId=await this.spool.findLogsCollectionId();
    if (!collectionId) throw new Error('Logs system collection is not initialized');
    const prepared = await Promise.all([...grouped].map(async([path,group]):Promise<PreparedAuditLog<Staged>> => {
      const existing=await this.spool.findLogFile(collectionId,path);
      const bytes=existing?.current_version_id ? await this.read(existing.id,existing.current_version_id) : Buffer.alloc(0);
      let next=bytes;
      let previous:AuditEventLine | undefined;
      const lastLine=bytes.toString('utf8').trimEnd().split('\n').filter(Boolean).at(-1);
      if (lastLine) previous=JSON.parse(lastLine) as AuditEventLine;
      const additions:Buffer[]=[];
      for (const row of group.rows) {
        const line=appendAuditLine(row.input,previous,row.ts);
        additions.push(Buffer.from(`${JSON.stringify(line)}\n`));
        previous=line;
      }
      next=Buffer.concat([next,...additions]);
      return {path,existing,content:next,staged:await this.stage(collectionId,next)};
    }));
    return {collectionId,prepared,invalidErrors};
  }
}
