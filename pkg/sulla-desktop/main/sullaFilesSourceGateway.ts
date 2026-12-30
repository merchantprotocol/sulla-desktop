// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs, { constants } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';

import { hostPort } from '@pkg/utils/instance';
import {
  BIND_HOST,
  MAX_CAPABILITY_TTL_MS,
  MAX_SOURCE_BYTES,
  type RegisteredSource,
  type SourceCapability,
  SourceGatewayError,
  type SourcePermission,
  SullaFilesSourceGatewayFileStore,
  SullaFilesSourceGatewayFingerprint,
  SullaFilesSourceGatewayRequestBudget,
} from './SullaFilesSourceGatewaySupport';

export interface SullaFilesSourceSnapshot {
  handle:      string;
  size:        number;
  contentHash: string;
  revision:    string;
}

export interface SullaFilesSourceWriteResult extends SullaFilesSourceSnapshot {
  conflictHandle?: string;
}

export class SullaFilesSourceGateway {
  private readonly sources = new Map<string, RegisteredSource>();
  private readonly capabilities = new Map<string, SourceCapability>();
  private server?: http.Server;
  private port = 0;
  private epoch = 0;
  private sessionsEnabled = false;
  private readonly fileStore = new SullaFilesSourceGatewayFileStore();
  private readonly requestBudget = new SullaFilesSourceGatewayRequestBudget();
  private readonly fingerprints = new SullaFilesSourceGatewayFingerprint();

  get vmUrl():string {
    if (!this.port) throw new Error('Files source gateway is not running');
    return `http://host.sulla.internal:${ this.port }`;
  }

  /** URL for a job container on the isolated, hostname-routed agent network. */
  get containerUrl():string {
    if (!this.port) throw new Error('Files source gateway is not running');
    return `http://sulla-host-relay:${ hostPort(30124) }/_sulla/${ this.port }`;
  }

  get loopbackUrl():string {
    if (!this.port) throw new Error('Files source gateway is not running');
    return `http://${ BIND_HOST }:${ this.port }`;
  }

  activeHandles():string[] {
    if (!this.sessionsEnabled) return [];
    return [...this.sources].filter(([, source]) => source.epoch === this.epoch).map(([handle]) => handle);
  }

  async registerExactFile(sourcePath:string, release?:() => void):Promise<string> {
    let file:fs.promises.FileHandle | undefined;
    const registrationEpoch = this.epoch;
    try {
      if (!this.sessionsEnabled) throw new SourceGatewayError(423, 'files_locked', 'Native Files source sessions are disabled while Files is locked');
      const selectedInfo = await fs.promises.lstat(sourcePath, { bigint: true });
      if (!selectedInfo.isFile() || selectedInfo.isSymbolicLink()) throw new Error('Files source registration requires one regular file');
      const canonical = await fs.promises.realpath(sourcePath);
      file = await fs.promises.open(canonical, constants.O_RDONLY | constants.O_NOFOLLOW);
      const [pathInfo, descriptorInfo] = await Promise.all([
        fs.promises.lstat(canonical, { bigint: true }),
        file.stat({ bigint: true }),
      ]);
      if (!pathInfo.isFile() || pathInfo.isSymbolicLink() ||
          selectedInfo.dev !== pathInfo.dev || selectedInfo.ino !== pathInfo.ino ||
          pathInfo.dev !== descriptorInfo.dev || pathInfo.ino !== descriptorInfo.ino) {
        throw new SourceGatewayError(409, 'source_identity_changed', 'Selected source identity changed during registration');
      }
      const parentPath = await fs.promises.realpath(path.dirname(canonical));
      if (!this.sessionsEnabled || this.epoch !== registrationEpoch) {
        throw new SourceGatewayError(423, 'files_locked', 'Files locked while the native source was being registered');
      }
      const handle = crypto.randomBytes(32).toString('base64url');
      this.sources.set(handle, {
        path: canonical, parentPath, file, dev: descriptorInfo.dev, ino: descriptorInfo.ino, epoch: registrationEpoch, release,
      });
      file = undefined;
      return handle;
    } catch (error) {
      await file?.close().catch(() => undefined);
      release?.();
      throw error;
    }
  }

  issueCapability(handle:string, serviceId:string, permissions:readonly SourcePermission[], ttlMs = MAX_CAPABILITY_TTL_MS):string {
    const source = this.sources.get(handle);
    if (!(this.sessionsEnabled && source?.epoch === this.epoch)) throw new SourceGatewayError(404, 'unknown_source', 'Source handle is unknown or revoked');
    if (serviceId !== 'sulla-files') throw new Error('Native source capabilities may only be issued to the Files service');
    if (!permissions.length || permissions.some(permission => permission !== 'read' && permission !== 'write')) throw new Error('Native source capability scope is invalid');
    if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > MAX_CAPABILITY_TTL_MS) throw new Error('Native source capability lifetime is invalid');
    const capability = crypto.randomBytes(32).toString('base64url');
    this.capabilities.set(capability, {
      handle, serviceId, permissions: new Set(permissions), expiresAt: Date.now() + ttlMs, epoch: this.epoch,
    });
    return capability;
  }

  unlock():void {
    if (this.sessionsEnabled) return;
    this.epoch++;
    this.sessionsEnabled = true;
  }

  async lock():Promise<void> {
    this.epoch++;
    this.sessionsEnabled = false;
    this.capabilities.clear();
    await this.requestBudget.waitForIdle();
    for (const source of this.sources.values()) {
      source.release?.();
      await source.file.close().catch(() => undefined);
    }
    this.sources.clear();
  }

  revoke(handle:string):void {
    const source = this.sources.get(handle);
    source?.release?.();
    source?.file.close().catch(() => undefined);
    this.sources.delete(handle);
    for (const [capability, grant] of this.capabilities) if (grant.handle === handle) this.capabilities.delete(capability);
  }

  /** Cheap change signature (fstat of the pinned descriptor) so pollers can skip re-reading unchanged sources. */
  async signature(handle:string):Promise<string> {
    const source = this.sources.get(handle);
    if (!(this.sessionsEnabled && source?.epoch === this.epoch)) throw new SourceGatewayError(404, 'unknown_source', 'Source handle is unknown or revoked');
    const info = await source.file.stat({ bigint: true });
    return `${ info.dev }:${ info.ino }:${ info.size }:${ info.mtimeNs }:${ info.ctimeNs }`;
  }

  async read(handle:string):Promise<SullaFilesSourceSnapshot> {
    return this.requestBudget.withCapacity(() => this.readPinned(handle));
  }

  private async readPinned(handle:string):Promise<SullaFilesSourceSnapshot> {
    const source = await this.requireSource(handle);
    const before = await source.file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(MAX_SOURCE_BYTES) || before.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new SourceGatewayError(413, 'invalid_source', 'Registered source is not a bounded regular file');
    const hash = crypto.createHash('sha256');
    let total = 0;
    const stream = before.size === 0n ? Readable.from([])
      : source.file.createReadStream({ autoClose:false, start:0, end:Number(before.size) - 1, highWaterMark:4 * 1024 * 1024 });
    try {
      for await (const part of stream) {
        total += part.byteLength;
        if (total > MAX_SOURCE_BYTES) throw new SourceGatewayError(413, 'invalid_source', 'Registered source exceeds the configured size bound');
        hash.update(part);
      }
    } finally { stream.destroy() }
    const after = await source.file.stat({ bigint: true });
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.mtimeNs !== after.mtimeNs || total !== Number(after.size)) {
      throw new SourceGatewayError(409, 'source_changed', 'Registered source changed while it was being read');
    }
    const contentHash = hash.digest('hex');
    return { handle, size:Number(after.size), contentHash, revision: this.fingerprints.fingerprint(after, contentHash) };
  }

  async createReadStream(handle:string, reserveCapacity = true):Promise<Readable> {
    if (reserveCapacity && !this.requestBudget.reserve()) throw new SourceGatewayError(503, 'gateway_busy', 'Native Files source gateway request limits are reached');
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (reserveCapacity) this.requestBudget.release();
    };
    try {
      const source = await this.requireSource(handle);
      const info = await source.file.stat({ bigint:true });
      if (!info.isFile() || info.size > BigInt(MAX_SOURCE_BYTES) || info.size > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new SourceGatewayError(413, 'invalid_source', 'Registered source is not a bounded regular file');
      }
      const stream = info.size === 0n
        ? Readable.from([])
        : source.file.createReadStream({ autoClose:false, start:0, end:Number(info.size) - 1, highWaterMark:4 * 1024 * 1024 });
      stream.once('end', release);
      stream.once('close', release);
      stream.once('error', release);
      return stream;
    } catch (error) {
      release();
      throw error;
    }
  }

  async write(handle:string, expectedRevision:string, body:Readable, expectedContentHash?:string):Promise<SullaFilesSourceWriteResult> {
    return this.requestBudget.withCapacity(() => this.writePinned(handle, expectedRevision, body, expectedContentHash));
  }

  private async writePinned(handle:string, expectedRevision:string, body:Readable, expectedContentHash?:string):Promise<SullaFilesSourceWriteResult> {
    if (!/^[a-f0-9]{64}$/i.test(expectedRevision)) throw new SourceGatewayError(428, 'revision_required', 'A valid source revision is required');
    const source = await this.requireSource(handle);
    const operationId = crypto.randomUUID();
    const stagedPath = path.join(source.parentPath, `.sulla-source-${ operationId }.staged`);
    const recoveryPath = path.join(source.parentPath, `.sulla-source-${ operationId }.recovery`);
    const originalInfo = await fs.promises.lstat(source.path, { bigint: true });
    const sourceMode = Number(originalInfo.mode & BigInt(0o777));
    let desiredHash = '';
    let ownsStage = false;
    let ownsRecovery = false;
    try {
      const staged = await fs.promises.open(stagedPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, sourceMode || 0o600);
      ownsStage = true;
      const hash = crypto.createHash('sha256');
      let total = 0;
      try {
        for await (const part of body) {
          const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part as Uint8Array);
          total += chunk.byteLength;
          if (total > MAX_SOURCE_BYTES) throw new SourceGatewayError(413, 'source_too_large', 'Source write exceeds the configured size bound');
          hash.update(chunk);
          let offset = 0;
          while (offset < chunk.byteLength) {
            const { bytesWritten } = await staged.write(chunk, offset, chunk.byteLength - offset, total - chunk.byteLength + offset);
            if (!bytesWritten) throw new Error('Native source staging made no write progress');
            offset += bytesWritten;
          }
        }
        await staged.sync();
      } finally { await staged.close() }
      desiredHash = hash.digest('hex');
      if (expectedContentHash && !this.fingerprints.safeEqual(desiredHash, expectedContentHash.toLowerCase())) {
        throw new SourceGatewayError(409, 'source_content_mismatch', 'Files publication bytes do not match their declared hash');
      }
      const current = await this.readPinned(handle);
      if (!this.fingerprints.safeEqual(current.revision.toLowerCase(), expectedRevision.toLowerCase())) {
        const conflictHandle = await this.preserveConflict(source, stagedPath);
        ownsStage = false;
        throw new SourceGatewayError(409, 'source_changed', 'Registered source changed before the conditional write', conflictHandle);
      }
      await fs.promises.link(source.path, recoveryPath);
      ownsRecovery = true;
      const verified = await this.readPinned(handle);
      if (!this.fingerprints.safeEqual(verified.revision.toLowerCase(), expectedRevision.toLowerCase())) {
        const conflictHandle = await this.preserveConflict(source, stagedPath);
        ownsStage = false;
        throw new SourceGatewayError(409, 'source_changed', 'Registered source changed while the conditional write was staged', conflictHandle);
      }
      this.assertActive(handle, source);
      await fs.promises.rename(stagedPath, source.path);
      ownsStage = false;
      await this.fileStore.syncParent(source.parentPath);
      this.assertActive(handle, source);
      const replacement = await this.fileStore.openPinned(source.path);
      await source.file.close();
      source.file = replacement.file;
      source.dev = replacement.info.dev;
      source.ino = replacement.info.ino;
      const result = await this.readPinned(handle);
      if (!this.fingerprints.safeEqual(result.contentHash, desiredHash)) throw new Error('Published source does not match the staged bytes');
      await fs.promises.unlink(recoveryPath);
      ownsRecovery = false;
      await this.fileStore.syncParent(source.parentPath);
      return { handle, size:result.size, contentHash: result.contentHash, revision: result.revision };
    } catch (error) {
      if (error instanceof SourceGatewayError) {
        if (ownsRecovery) {
          await fs.promises.unlink(recoveryPath).catch(() => undefined);
          ownsRecovery = false;
        }
        throw error;
      }
      if (ownsRecovery) {
        const current = await this.readPinned(handle).catch(() => undefined);
        if (current?.contentHash === desiredHash) {
          await fs.promises.rename(recoveryPath, source.path).then(async() => {
            ownsRecovery = false;
            await this.fileStore.syncParent(source.parentPath);
          }).catch(() => undefined);
        }
      }
      throw new SourceGatewayError(503, 'source_write_failed', 'Native source write stopped with recovery state preserved');
    } finally {
      if (ownsStage) await fs.promises.unlink(stagedPath).catch(() => undefined);
      // A recovery link is deliberately retained if rollback could not be proven.
    }
  }

  async start(port = 0):Promise<void> {
    if (this.server) return;
    const server = http.createServer((request, response) => {
      if (!this.requestBudget.reserve()) {
        this.sendError(response, new SourceGatewayError(503, 'gateway_busy', 'Native Files source gateway request limits are reached'));
        request.destroy();
        return;
      }
      this.route(request, response)
        .catch(error => this.sendError(response, error))
        .finally(() => this.requestBudget.release());
    });
    server.headersTimeout = 60_000;
    server.requestTimeout = 15 * 60_000;
    server.timeout = 15 * 60_000;
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, BIND_HOST, () => resolve());
    });
    this.server = server;
    const address = server.address();
    this.port = address && typeof address === 'object' ? address.port : 0;
  }

  async stop():Promise<void> {
    const server = this.server;
    this.server = undefined;
    this.port = 0;
    if (server) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await this.lock();
  }

  private async requireSource(handle:string):Promise<RegisteredSource> {
    const source = this.sources.get(handle);
    if (!(this.sessionsEnabled && source?.epoch === this.epoch)) throw new SourceGatewayError(404, 'unknown_source', 'Source handle is unknown or revoked');
    const parentPath = await fs.promises.realpath(path.dirname(source.path)).catch(() => '');
    if (parentPath !== source.parentPath) throw new SourceGatewayError(409, 'source_parent_changed', 'Registered source parent changed');
    const pathInfo = await fs.promises.lstat(source.path, { bigint: true }).catch(() => undefined);
    if (!pathInfo?.isFile() || pathInfo.isSymbolicLink() || pathInfo.dev !== source.dev || pathInfo.ino !== source.ino) {
      throw new SourceGatewayError(409, 'source_identity_changed', 'Registered source pathname no longer names the selected file identity');
    }
    return source;
  }

  private assertActive(handle:string, source:RegisteredSource):void {
    if (!this.sessionsEnabled || source.epoch !== this.epoch || this.sources.get(handle) !== source) {
      throw new SourceGatewayError(423, 'files_locked', 'Native source session was revoked during publication');
    }
  }

  private async preserveConflict(source:RegisteredSource, stagedPath:string):Promise<string> {
    if (!this.sessionsEnabled || source.epoch !== this.epoch) throw new SourceGatewayError(423, 'files_locked', 'Files locked before conflict preservation');
    const conflictPath = path.join(source.parentPath, `.sulla-source-conflict-${ crypto.randomUUID() }`);
    await fs.promises.rename(stagedPath, conflictPath);
    await this.fileStore.syncParent(source.parentPath);
    const pinned = await this.fileStore.openPinned(conflictPath);
    try {
      if (!this.sessionsEnabled || source.epoch !== this.epoch) throw new SourceGatewayError(423, 'files_locked', 'Files locked while conflict preservation was completing');
      const conflictHandle = crypto.randomBytes(32).toString('base64url');
      this.sources.set(conflictHandle, {
        path: conflictPath, parentPath: source.parentPath, file: pinned.file, dev: pinned.info.dev, ino: pinned.info.ino, epoch: this.epoch,
      });
      return conflictHandle;
    } catch (error) {
      await pinned.file.close().catch(() => undefined);
      throw error;
    }
  }

  private requireCapability(request:http.IncomingMessage, handle:string, permission:SourcePermission):void {
    const token = request.headers['x-sulla-source-capability'];
    const serviceId = request.headers['x-sulla-source-service'];
    if (typeof token !== 'string' || typeof serviceId !== 'string') throw new SourceGatewayError(401, 'unauthorized', 'Native source capability is required');
    const capability = this.capabilities.get(token);
    const allowed = capability?.epoch === this.epoch && capability.expiresAt > Date.now() &&
      capability.handle === handle && capability.serviceId === serviceId && capability.permissions.has(permission);
    if (!allowed) {
      if (capability?.expiresAt && capability.expiresAt <= Date.now()) this.capabilities.delete(token);
      throw new SourceGatewayError(403, 'capability_denied', 'Native source capability is expired, revoked, or outside its exact scope');
    }
  }

  private async route(request:http.IncomingMessage, response:http.ServerResponse):Promise<void> {
    const match = request.url?.match(/^\/v1\/sources\/([A-Za-z0-9_-]+)$/);
    if (!match) throw new SourceGatewayError(404, 'not_found', 'Route not found');
    const handle = match[1];
    const permission:SourcePermission = request.method === 'GET' ? 'read' : request.method === 'PUT' ? 'write' : 'read';
    this.requireCapability(request, handle, permission);
    await this.requireSource(handle);
    if (request.method === 'GET') {
      // The HTTP request already owns one capacity reservation.
      const snapshot = await this.readPinned(handle);
      response.writeHead(200, {
        'cache-control':       'private, no-store',
        'content-length':      String(snapshot.size),
        'content-type':        'application/octet-stream',
        etag:                  `"${ snapshot.revision }"`,
        'x-sulla-source-hash': snapshot.contentHash,
      });
      // This HTTP request already owns a reservation; do not consume a second slot for its body.
      const source = await this.createReadStream(handle, false);
      const hash = crypto.createHash('sha256');
      let total = 0;
      try {
        for await (const part of source) {
          if (response.destroyed) return;
          total += part.byteLength;
          hash.update(part);
          if (!response.write(part)) await this.waitForDrain(response);
        }
        if (total !== snapshot.size || !this.fingerprints.safeEqual(hash.digest('hex'), snapshot.contentHash)) {
          throw new SourceGatewayError(409, 'source_changed', 'Registered source changed while it was being streamed');
        }
      } catch (error) {
        source.destroy();
        throw error;
      }
      response.end();
      return;
    }
    if (request.method === 'PUT') {
      const expectedRevision = request.headers['if-match']?.match(/^"([a-f0-9]{64})"$/i)?.[1] ?? '';
      const expectedContentHash = typeof request.headers['x-sulla-source-hash'] === 'string' ? request.headers['x-sulla-source-hash'] : undefined;
      const result = await this.writePinned(handle, expectedRevision, request, expectedContentHash);
      this.sendJson(response, 200, result);
      return;
    }
    throw new SourceGatewayError(405, 'method_not_allowed', 'Method not allowed');
  }

  private waitForDrain(response:http.ServerResponse):Promise<void> {
    return new Promise((resolve, reject) => {
      const cleanup = () => { response.off('drain', drained); response.off('close', closed); response.off('error', failed) };
      const drained = () => { cleanup(); resolve() };
      const closed = () => { cleanup(); reject(new Error('Native source stream cancelled')) };
      const failed = (error:Error) => { cleanup(); reject(error) };
      response.once('drain', drained);
      response.once('close', closed);
      response.once('error', failed);
    });
  }

  private sendError(response:http.ServerResponse, error:unknown):void {
    if (response.headersSent) {
      response.destroy(error instanceof Error ? error : undefined);
      return;
    }
    const known = error instanceof SourceGatewayError ? error : new SourceGatewayError(500, 'internal_error', 'Files source gateway failed');
    this.sendJson(response, known.status, { error: known.code, ...(known.conflictHandle ? { conflictHandle: known.conflictHandle } : {}) });
  }

  private sendJson(response:http.ServerResponse, status:number, value:unknown):void {
    const body = Buffer.from(JSON.stringify(value));
    response.writeHead(status, { 'cache-control': 'private, no-store', 'content-length': String(body.byteLength), 'content-type': 'application/json' });
    response.end(body);
  }
}

export { SullaFilesSourceGatewayProvider, sullaFilesSourceGatewayProvider, startSullaFilesSourceGateway, getSullaFilesSourceGateway, stopSullaFilesSourceGateway, lockSullaFilesSourceGateway, unlockSullaFilesSourceGateway } from './SullaFilesSourceGatewayProvider';
