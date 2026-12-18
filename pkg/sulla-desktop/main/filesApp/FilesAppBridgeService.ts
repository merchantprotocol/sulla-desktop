// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { FilesPreviewTokenRegistry } from '../FilesPreviewTokenRegistry';
import type { FilesPreviewFolderIndexCache } from '../FilesPreviewFolderIndexCache';
import type { SullaFilesIpcApi } from '../SullaFilesIpcSupport';

import { FilesAppChatRelay } from './FilesAppChatRelay';
import { FilesAppFilesService } from './FilesAppFilesService';
import { FilesAppGrantStore } from './FilesAppGrantStore';
import { FilesAppManifestParser } from './FilesAppManifestParser';
import { FilesAppPathPolicy } from './FilesAppPathPolicy';
import { FilesAppRateLimiter } from './FilesAppRateLimiter';
import { FilesAppSessionRegistry, type FilesAppSessionRecord } from './FilesAppSessionRegistry';
import { FilesAppTeardownBus, type FilesAppTeardownReason } from './FilesAppTeardownBus';

import {
  FILES_APP_MANIFEST_FILENAME,
  type FilesAppChatEvent,
  type FilesAppChatHistoryRequest,
  type FilesAppChatHistoryResponse,
  type FilesAppChatSendRequest,
  type FilesAppChatSendResponse,
  type FilesAppChatStopRequest,
  type FilesAppChatStopResponse,
  type FilesAppCloseSessionRequest,
  type FilesAppCloseSessionResponse,
  type FilesAppErrorCode,
  type FilesAppFileChangedEvent,
  type FilesAppGrantRecord,
  type FilesAppGrantRequest,
  type FilesAppInspectRequest,
  type FilesAppInspectResult,
  type FilesAppListRequest,
  type FilesAppListResponse,
  type FilesAppManifest,
  type FilesAppOpenSessionRequest,
  type FilesAppReadRequest,
  type FilesAppReadResponse,
  type FilesAppResult,
  type FilesAppRevokeRequest,
  type FilesAppRevokeResponse,
  type FilesAppSessionInfo,
  type FilesAppSessionRevokedEvent,
  type FilesAppWatchRequest,
  type FilesAppWatchResponse,
  type FilesAppWriteRequest,
  type FilesAppWriteResponse,
} from '@pkg/shared/filesAppBridge';

export interface FilesAppBridgeEventSink {
  onSessionRevoked?(ownerWebContentsId: number, event: FilesAppSessionRevokedEvent): void;
  onFileChanged?(ownerWebContentsId: number, event: FilesAppFileChangedEvent): void;
  onChatEvent?(ownerWebContentsId: number, event: FilesAppChatEvent): void;
}

export interface FilesAppBridgeServiceDependencies extends FilesAppBridgeEventSink {
  api:                 SullaFilesIpcApi;
  previewTokens:       FilesPreviewTokenRegistry;
  previewFolderCache?: FilesPreviewFolderIndexCache;
  grantStore:          FilesAppGrantStore;
  sessions:            FilesAppSessionRegistry;
  manifestParser?:     FilesAppManifestParser;
  pathPolicy?:         FilesAppPathPolicy;
  rateLimiter?:        FilesAppRateLimiter;
  filesService?:       FilesAppFilesService;
  chatRelay?:          FilesAppChatRelay;
  authorityProvider?:  () => Promise<string>;
}

const MANIFEST_STREAM_READ_LIMIT_BYTES = 32 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

type ManifestLoadResult =
  | { state: 'missing' }
  | { state: 'invalid'; error: string }
  | { state: 'ok'; manifest: FilesAppManifest; manifestSha256: string };

/**
 * Main-process orchestrator for Sulla Files Apps. Enforces manifest parsing,
 * hash-pinned trust grants, composite authority re-verification on every
 * session-scoped RPC, atomic preview-token/session lifecycle, and teardown.
 */
export class FilesAppBridgeService {
  private readonly api: SullaFilesIpcApi;
  private readonly previewTokens: FilesPreviewTokenRegistry;
  private readonly previewFolderCache?: FilesPreviewFolderIndexCache;
  private readonly grantStore: FilesAppGrantStore;
  private readonly sessions: FilesAppSessionRegistry;
  private readonly pathPolicy: FilesAppPathPolicy;
  private readonly manifestParser: FilesAppManifestParser;
  private readonly rateLimiter: FilesAppRateLimiter;
  private readonly filesService: FilesAppFilesService;
  private readonly chatRelay: FilesAppChatRelay;
  private readonly authorityProvider: () => Promise<string>;
  private eventSink: FilesAppBridgeEventSink;

  constructor(deps: FilesAppBridgeServiceDependencies) {
    this.api = deps.api;
    this.previewTokens = deps.previewTokens;
    this.previewFolderCache = deps.previewFolderCache;
    this.grantStore = deps.grantStore;
    this.sessions = deps.sessions;
    this.pathPolicy = deps.pathPolicy ?? new FilesAppPathPolicy();
    this.manifestParser = deps.manifestParser ?? new FilesAppManifestParser(this.pathPolicy);
    this.rateLimiter = deps.rateLimiter ?? new FilesAppRateLimiter();
    this.filesService = deps.filesService ?? new FilesAppFilesService(
      this.api,
      this.pathPolicy,
      this.rateLimiter,
      undefined,
      undefined,
      this.previewFolderCache,
    );
    this.chatRelay = deps.chatRelay ?? new FilesAppChatRelay({ rateLimiter: this.rateLimiter });
    this.authorityProvider = deps.authorityProvider ?? (() => this.api.client.currentAuthorityId());
    this.eventSink = {
      onSessionRevoked: deps.onSessionRevoked,
      onFileChanged:    deps.onFileChanged,
      onChatEvent:      deps.onChatEvent,
    };
  }

  setEventSink(sink: FilesAppBridgeEventSink): void {
    this.eventSink = sink;
  }

  countSessionsForWebContents(ownerWebContentsId: number): number {
    return this.sessions.listByWebContents(ownerWebContentsId).length;
  }

  async inspect(request: FilesAppInspectRequest): Promise<FilesAppResult<FilesAppInspectResult>> {
    try {
      if (!request || typeof request.fileId !== 'string' || !request.fileId.trim()) {
        return this.fail('INVALID_REQUEST', 'fileId is required.');
      }

      const authorityId = await this.resolveAuthorityId();

      if (!authorityId) {
        return this.fail('AUTHORITY_CHANGED', 'Files authority is currently unavailable.');
      }

      const file = await this.api.json(`/v1/files/${ encodeURIComponent(request.fileId.trim()) }`);
      const collectionId = typeof file?.collection_id === 'string' ? file.collection_id.trim() : '';
      const filePath = typeof file?.path === 'string' ? file.path.trim() : '';

      if (!collectionId || !filePath) {
        return this.fail('NOT_FOUND', 'File metadata is unavailable.');
      }

      const rootFolder = this.parentFolder(filePath);
      const requestedPage = path.posix.basename(filePath);
      const rootCheck = this.pathPolicy.validateRootFolder(rootFolder);

      if (!rootCheck.ok) {
        return {
          ok:   true,
          data: {
            hasManifest:              false,
            valid:                    false,
            collectionId,
            rootFolder,
            requestedPage,
            pageAllowed:              false,
            grantStatus:              'none',
            rootFolderRejectedReason: rootCheck.error,
          },
        };
      }

      const loaded = await this.loadManifest(collectionId, rootCheck.rootFolder);

      if (loaded.state === 'missing') {
        return {
          ok:   true,
          data: {
            hasManifest:   false,
            valid:         false,
            collectionId,
            rootFolder:    rootCheck.rootFolder,
            requestedPage,
            pageAllowed:   false,
            grantStatus:   'none',
          },
        };
      }

      if (loaded.state === 'invalid') {
        return {
          ok:   true,
          data: {
            hasManifest:     true,
            valid:           false,
            collectionId,
            rootFolder:      rootCheck.rootFolder,
            requestedPage,
            pageAllowed:     false,
            grantStatus:     'none',
            validationError: loaded.error,
          },
        };
      }

      const pageAllowed = this.pathPolicy.resolveAllowedPage(
        rootCheck.rootFolder,
        requestedPage,
        loaded.manifest.allowedPages,
      ).ok;
      const grantStatus = this.grantStore.inspectStatus(
        authorityId,
        collectionId,
        rootCheck.rootFolder,
        loaded.manifestSha256,
      );
      const existingGrant = this.grantStore.getGrant(authorityId, collectionId, rootCheck.rootFolder);

      let agentAvailable: boolean | undefined;
      let agentUnavailableReason: string | undefined;

      if (loaded.manifest.chat.enabled) {
        const agentCheck = await this.chatRelay.checkAgentAvailable(loaded.manifest.chat.agentId);

        agentAvailable = agentCheck.ok;

        if (!agentCheck.ok) {
          agentUnavailableReason = agentCheck.error;
        }
      }

      return {
        ok:   true,
        data: {
          hasManifest:    true,
          valid:          true,
          collectionId,
          rootFolder:     rootCheck.rootFolder,
          requestedPage,
          pageAllowed,
          grantStatus,
          ...(existingGrant ? { grantId: existingGrant.grantId } : {}),
          manifestSha256: loaded.manifestSha256,
          manifest:       loaded.manifest,
          ...(agentAvailable !== undefined ? { agentAvailable } : {}),
          ...(agentUnavailableReason ? { agentUnavailableReason } : {}),
        },
      };
    } catch (error: unknown) {
      return this.fail(this.errorCode(error), this.errorMessage(error, 'Failed to inspect Files App.'));
    }
  }

  async grant(request: FilesAppGrantRequest): Promise<FilesAppResult<FilesAppGrantRecord>> {
    return this.persistGrantDecision(request, 'allow');
  }

  async deny(request: FilesAppGrantRequest): Promise<FilesAppResult<FilesAppGrantRecord>> {
    return this.persistGrantDecision(request, 'deny');
  }

  async revoke(request: FilesAppRevokeRequest): Promise<FilesAppResult<FilesAppRevokeResponse>> {
    try {
      if (!request || typeof request.collectionId !== 'string' || !request.collectionId.trim()) {
        return this.fail('INVALID_REQUEST', 'collectionId is required.');
      }

      const rootCheck = this.pathPolicy.validateRootFolder(request.rootFolder);

      if (!rootCheck.ok) {
        return this.fail('PATH_DENIED', rootCheck.error);
      }

      const authorityId = await this.resolveAuthorityId();

      if (!authorityId) {
        return this.fail('AUTHORITY_CHANGED', 'Files authority is currently unavailable.');
      }

      const collectionId = request.collectionId.trim();
      const grantId = this.grantStore.computeGrantId(authorityId, collectionId, rootCheck.rootFolder);
      const revoked = this.grantStore.revoke(authorityId, collectionId, rootCheck.rootFolder);

      this.rateLimiter.resetGrant(grantId);
      this.chatRelay.clearGrantBuffers(grantId);
      this.revokeGrantSessions(authorityId, collectionId, rootCheck.rootFolder, 'revoked');

      return {
        ok:   true,
        data: { revoked },
      };
    } catch (error: unknown) {
      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed to revoke Files App grant.'));
    }
  }

  async openSession(
    request: FilesAppOpenSessionRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppSessionInfo>> {
    try {
      if (!request || typeof request !== 'object') {
        return this.fail('INVALID_REQUEST', 'openSession request is required.');
      }

      const authorityId = await this.resolveAuthorityId();

      if (!authorityId) {
        return this.fail('AUTHORITY_CHANGED', 'Files authority is currently unavailable.');
      }

      let collectionId = typeof request.collectionId === 'string' ? request.collectionId.trim() : '';
      let rootFolder = typeof request.rootFolder === 'string' ? request.rootFolder.trim() : '';
      let rawPage = typeof request.page === 'string' ? request.page.trim() : '';
      let requestedFileId: string | undefined;

      if (typeof request.fileId === 'string' && request.fileId.trim()) {
        requestedFileId = request.fileId.trim();
        const file = await this.api.json(`/v1/files/${ encodeURIComponent(requestedFileId) }`);
        const metaCollection = typeof file?.collection_id === 'string' ? file.collection_id.trim() : '';
        const metaPath = typeof file?.path === 'string' ? file.path.trim() : '';

        if (!metaCollection || !metaPath) {
          return this.fail('NOT_FOUND', 'Requested Files App document was not found.');
        }

        collectionId = metaCollection;
        rootFolder = this.parentFolder(metaPath);

        if (!rawPage) {
          rawPage = path.posix.basename(metaPath);
        }
      }

      if (!collectionId) {
        return this.fail('INVALID_REQUEST', 'collectionId or fileId is required.');
      }

      const rootCheck = this.pathPolicy.validateRootFolder(rootFolder);

      if (!rootCheck.ok) {
        return this.fail('PATH_DENIED', rootCheck.error);
      }

      const loaded = await this.loadManifest(collectionId, rootCheck.rootFolder);

      if (loaded.state === 'missing') {
        return this.fail('NOT_FOUND', `Manifest "${ FILES_APP_MANIFEST_FILENAME }" was not found.`);
      }

      if (loaded.state === 'invalid') {
        return this.fail('INVALID_MANIFEST', loaded.error);
      }

      const grantStatus = this.grantStore.inspectStatus(
        authorityId,
        collectionId,
        rootCheck.rootFolder,
        loaded.manifestSha256,
      );

      if (grantStatus === 'manifest-changed') {
        this.revokeGrantSessions(authorityId, collectionId, rootCheck.rootFolder, 'manifest-changed');

        return this.fail('MANIFEST_CHANGED', 'Files App manifest changed since approval; re-approval is required.');
      }

      if (grantStatus !== 'granted') {
        return this.fail('NOT_GRANTED', 'Files App has not been approved by the user.');
      }

      const grantRecord = this.grantStore.getGrant(authorityId, collectionId, rootCheck.rootFolder);

      if (!grantRecord || grantRecord.decision !== 'allow' || grantRecord.manifestSha256 !== loaded.manifestSha256) {
        return this.fail('NOT_GRANTED', 'Files App grant record is not active.');
      }

      const split = rawPage ? this.splitPageTarget(rawPage) : { page: loaded.manifest.entry, query: '', hash: '' };
      const targetPageName = split.page || loaded.manifest.entry;
      const pageCheck = this.pathPolicy.resolveAllowedPage(
        rootCheck.rootFolder,
        targetPageName,
        loaded.manifest.allowedPages,
      );

      if (!pageCheck.ok) {
        return this.fail('PATH_DENIED', pageCheck.error);
      }

      const targetFolder = this.parentFolder(pageCheck.fullPath);

      this.previewFolderCache?.invalidateFolder(collectionId, targetFolder);
      const rootCacheEpoch = this.previewFolderCache?.currentEpoch(collectionId, targetFolder);

      const targetFile = await this.filesService.findFileInFolder(
        collectionId,
        rootCheck.rootFolder,
        pageCheck.fullPath,
      );

      if (!targetFile?.id) {
        return this.fail('NOT_FOUND', `Files App page not found: ${ pageCheck.page }`);
      }

      if (requestedFileId && !request.page && String(targetFile.id) !== requestedFileId) {
        return this.fail('NOT_FOUND', 'Requested file does not match the folder entry in this collection.');
      }

      const previousSession = typeof request.previousSessionId === 'string' && request.previousSessionId.trim()
        ? this.sessions.getOwned(request.previousSessionId.trim(), ownerWebContentsId)
        : null;

      const previewToken = this.previewTokens.issue(
        collectionId,
        rootCheck.rootFolder,
        pageCheck.page,
        true,
        rootCacheEpoch !== undefined
          ? { rootFileId: String(targetFile.id), rootCacheEpoch }
          : undefined,
      );

      let session: FilesAppSessionRecord;

      try {
        session = this.sessions.create({
          ownerWebContentsId,
          authorityId,
          grantId:        grantRecord.grantId,
          collectionId,
          rootFolder:     rootCheck.rootFolder,
          manifestSha256: loaded.manifestSha256,
          manifest:       loaded.manifest,
          activePage:     pageCheck.page,
          resolvedFileId: String(targetFile.id),
          previewToken,
          ...(previousSession ? { replaceSessionId: previousSession.sessionId } : {}),
        });
      } catch (error: unknown) {
        this.previewTokens.revoke(previewToken);

        return this.fail('FORBIDDEN', this.errorMessage(error, 'Failed to register Files App session.'));
      }

      this.sessions.addCleanup(session.sessionId, () => {
        this.previewTokens.revoke(previewToken);
        this.previewFolderCache?.invalidateFolder(collectionId, targetFolder);
        this.filesService.stopWatch(session.sessionId);
        this.chatRelay.abortSessionTurns(session.sessionId);
      });

      if (previousSession && previousSession.sessionId !== session.sessionId) {
        this.sessions.close(previousSession.sessionId);
      }

      const encodedPage = pageCheck.page.split('/').map(encodeURIComponent).join('/');
      const previewUrl = `sulla-files-preview://${ previewToken }/${ encodedPage }${ split.query }${ split.hash }`;

      return {
        ok:   true,
        data: {
          sessionId:      session.sessionId,
          grantId:        session.grantId,
          collectionId:   session.collectionId,
          rootFolder:     session.rootFolder,
          activePage:     session.activePage,
          resolvedFileId: session.resolvedFileId,
          previewUrl,
          nonce:          session.nonce,
          manifest:       session.manifest,
          manifestSha256: session.manifestSha256,
          allowedPages:   [...session.manifest.allowedPages],
          ...(split.query ? { query: split.query } : {}),
          ...(split.hash ? { hash: split.hash } : {}),
        },
      };
    } catch (error: unknown) {
      return this.fail(this.errorCode(error), this.errorMessage(error, 'Failed to open Files App session.'));
    }
  }

  closeSession(
    request: FilesAppCloseSessionRequest,
    ownerWebContentsId: number,
  ): FilesAppResult<FilesAppCloseSessionResponse> {
    if (!request || typeof request.sessionId !== 'string' || !request.sessionId.trim()) {
      return this.fail('INVALID_REQUEST', 'sessionId is required.');
    }

    const owned = this.sessions.getOwned(request.sessionId.trim(), ownerWebContentsId);

    if (!owned) {
      return { ok: true, data: { closed: false } };
    }

    const removed = this.sessions.close(owned.sessionId);

    return { ok: true, data: { closed: Boolean(removed) } };
  }

  async readFile(
    request: FilesAppReadRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppReadResponse>> {
    if (!request || typeof request.sessionId !== 'string' || typeof request.path !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId and path are required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.filesService.read(resolved.session, request.path);
  }

  async writeFile(
    request: FilesAppWriteRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppWriteResponse>> {
    if (
      !request ||
      typeof request.sessionId !== 'string' ||
      typeof request.path !== 'string' ||
      typeof request.content !== 'string' ||
      !(request.expectedVersionId === null || typeof request.expectedVersionId === 'string')
    ) {
      return this.fail('INVALID_REQUEST', 'sessionId, path, content, and expectedVersionId are required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.filesService.write(
      resolved.session,
      request.path,
      request.content,
      request.expectedVersionId,
    );
  }

  async listFiles(
    request: FilesAppListRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppListResponse>> {
    if (!request || typeof request.sessionId !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId is required.');
    }

    if (request.subpath !== undefined && typeof request.subpath !== 'string') {
      return this.fail('INVALID_REQUEST', 'subpath must be a string when provided.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.filesService.list(resolved.session, request.subpath);
  }

  async startWatch(
    request: FilesAppWatchRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppWatchResponse>> {
    if (!request || typeof request.sessionId !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId is required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    const session = this.sessions.getOwned(resolved.session.sessionId, ownerWebContentsId);

    if (!session) {
      return this.fail('SESSION_EXPIRED', 'Files App session is no longer active.');
    }

    return this.filesService.startWatch(session, (event) => {
      if (!this.sessions.getOwned(session.sessionId, session.ownerWebContentsId)) {
        return;
      }

      this.emitFileChanged(session.ownerWebContentsId, event);
    });
  }

  async stopWatch(
    request: FilesAppWatchRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppWatchResponse>> {
    if (!request || typeof request.sessionId !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId is required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.filesService.stopWatch(resolved.session.sessionId);
  }

  async sendChat(
    request: FilesAppChatSendRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppChatSendResponse>> {
    if (
      !request ||
      typeof request.sessionId !== 'string' ||
      typeof request.threadKey !== 'string' ||
      typeof request.text !== 'string'
    ) {
      return this.fail('INVALID_REQUEST', 'sessionId, threadKey, and text are required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    const session = resolved.session;

    return this.chatRelay.send(
      session,
      {
        threadKey: request.threadKey,
        text:      request.text,
        ...(request.context !== undefined ? { context: request.context } : {}),
      },
      (event) => {
        if (!this.sessions.getOwned(session.sessionId, session.ownerWebContentsId)) {
          return;
        }

        this.emitChatEvent(session.ownerWebContentsId, event);
      },
      () => Boolean(
        this.sessions.getOwned(session.sessionId, ownerWebContentsId) &&
        this.grantStore.inspectStatus(
          session.authorityId,
          session.collectionId,
          session.rootFolder,
          session.manifestSha256,
        ) === 'granted',
      ),
    );
  }

  async stopChat(
    request: FilesAppChatStopRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppChatStopResponse>> {
    if (!request || typeof request.sessionId !== 'string' || typeof request.threadKey !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId and threadKey are required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.chatRelay.stop(resolved.session, request.threadKey);
  }

  async chatHistory(
    request: FilesAppChatHistoryRequest,
    ownerWebContentsId: number,
  ): Promise<FilesAppResult<FilesAppChatHistoryResponse>> {
    if (!request || typeof request.sessionId !== 'string' || typeof request.threadKey !== 'string') {
      return this.fail('INVALID_REQUEST', 'sessionId and threadKey are required.');
    }

    const resolved = await this.resolveOwnedSession(request.sessionId, ownerWebContentsId);

    if (!resolved.ok) {
      return resolved;
    }

    return this.chatRelay.history(resolved.session, request.threadKey, request.limit);
  }

  teardownWebContents(
    ownerWebContentsId: number,
    reason: FilesAppTeardownReason = 'closed',
  ): void {
    const revokeReason = FilesAppTeardownBus.toSessionRevokeReason(reason);
    const revoked = this.sessions.revokeByWebContents(ownerWebContentsId);

    for (const record of revoked) {
      this.emitSessionRevoked(record.ownerWebContentsId, {
        sessionId: record.sessionId,
        reason:    revokeReason,
      });
    }
  }

  teardownAll(reason: FilesAppTeardownReason): void {
    const revokeReason = FilesAppTeardownBus.toSessionRevokeReason(reason);
    const revoked = this.sessions.revokeAll();

    this.chatRelay.clearAllBuffers();

    for (const record of revoked) {
      this.emitSessionRevoked(record.ownerWebContentsId, {
        sessionId: record.sessionId,
        reason:    revokeReason,
      });
    }
  }

  dispose(): void {
    this.teardownAll('shutdown');
    this.filesService.dispose();
    this.chatRelay.dispose();
  }

  private async persistGrantDecision(
    request: FilesAppGrantRequest,
    decision: 'allow' | 'deny',
  ): Promise<FilesAppResult<FilesAppGrantRecord>> {
    try {
      if (
        !request ||
        typeof request.collectionId !== 'string' ||
        !request.collectionId.trim() ||
        typeof request.manifestSha256 !== 'string' ||
        !SHA256_HEX_RE.test(request.manifestSha256.trim())
      ) {
        return this.fail('INVALID_REQUEST', 'collectionId, rootFolder, and valid manifestSha256 are required.');
      }

      const rootCheck = this.pathPolicy.validateRootFolder(request.rootFolder);

      if (!rootCheck.ok) {
        return this.fail('PATH_DENIED', rootCheck.error);
      }

      const authorityId = await this.resolveAuthorityId();

      if (!authorityId) {
        return this.fail('AUTHORITY_CHANGED', 'Files authority is currently unavailable.');
      }

      const collectionId = request.collectionId.trim();
      const loaded = await this.loadManifest(collectionId, rootCheck.rootFolder);

      if (loaded.state === 'missing') {
        return this.fail('NOT_FOUND', `Manifest "${ FILES_APP_MANIFEST_FILENAME }" was not found.`);
      }

      if (loaded.state === 'invalid') {
        return this.fail('INVALID_MANIFEST', loaded.error);
      }

      const requestedSha = request.manifestSha256.trim().toLowerCase();

      if (loaded.manifestSha256 !== requestedSha) {
        return this.fail(
          'MANIFEST_CHANGED',
          'Files App manifest changed before decision was recorded; inspect again.',
        );
      }

      const previousGrant = this.grantStore.getGrant(authorityId, collectionId, rootCheck.rootFolder);
      const mutation = {
        authorityId,
        collectionId,
        rootFolder:     rootCheck.rootFolder,
        manifestSha256: loaded.manifestSha256,
        appName:        loaded.manifest.name,
      };
      const record = decision === 'allow'
        ? this.grantStore.grant(mutation)
        : this.grantStore.deny(mutation);

      if (decision === 'deny') {
        this.rateLimiter.resetGrant(record.grantId);
        this.chatRelay.clearGrantBuffers(record.grantId);
        this.revokeGrantSessions(authorityId, collectionId, rootCheck.rootFolder, 'revoked');
      } else {
        const staleRevoked = this.sessions.revokeByGrantWithMismatchedManifest(
          authorityId,
          collectionId,
          rootCheck.rootFolder,
          loaded.manifestSha256,
        );

        if (staleRevoked.length > 0 || (previousGrant && previousGrant.manifestSha256 !== loaded.manifestSha256)) {
          this.rateLimiter.resetGrant(record.grantId);
          this.chatRelay.clearGrantBuffers(record.grantId);
        }

        for (const staleRecord of staleRevoked) {
          this.emitSessionRevoked(staleRecord.ownerWebContentsId, {
            sessionId: staleRecord.sessionId,
            reason:    'manifest-changed',
          });
        }
      }

      return { ok: true, data: record };
    } catch (error: unknown) {
      return this.fail('INTERNAL_ERROR', this.errorMessage(error, 'Failed to save Files App grant decision.'));
    }
  }

  private async resolveOwnedSession(
    sessionId: string,
    ownerWebContentsId: number,
  ): Promise<{ ok: true; session: FilesAppSessionRecord } | { ok: false; code: 'SESSION_EXPIRED' | 'AUTHORITY_CHANGED'; error: string }> {
    const trimmedId = sessionId.trim();

    if (!trimmedId) {
      return this.fail('SESSION_EXPIRED', 'Files App session is not active.');
    }

    const initial = this.sessions.getOwned(trimmedId, ownerWebContentsId);

    if (!initial) {
      return this.fail('SESSION_EXPIRED', 'Files App session is not active or not owned by this window.');
    }

    const currentAuthority = await this.resolveAuthorityId();

    const session = this.sessions.getOwned(trimmedId, ownerWebContentsId);

    if (!session) {
      return this.fail('SESSION_EXPIRED', 'Files App session is no longer active.');
    }

    if (!currentAuthority || currentAuthority !== session.authorityId) {
      this.revokeSingleSession(session.sessionId, 'authority-changed');

      return this.fail('AUTHORITY_CHANGED', 'Account or Files authority changed; Files App session was revoked.');
    }

    const grantStatus = this.grantStore.inspectStatus(
      session.authorityId,
      session.collectionId,
      session.rootFolder,
      session.manifestSha256,
    );

    if (grantStatus !== 'granted') {
      const revokeReason = grantStatus === 'manifest-changed' ? 'manifest-changed' : 'revoked';

      this.revokeSingleSession(session.sessionId, revokeReason);

      return this.fail(
        'SESSION_EXPIRED',
        grantStatus === 'manifest-changed'
          ? 'Files App manifest changed; session was revoked.'
          : 'Files App grant is no longer active; session was revoked.',
      );
    }

    return { ok: true, session };
  }

  private revokeSingleSession(
    sessionId: string,
    reason: FilesAppSessionRevokedEvent['reason'],
  ): void {
    const removed = this.sessions.close(sessionId);

    if (removed) {
      this.emitSessionRevoked(removed.ownerWebContentsId, {
        sessionId: removed.sessionId,
        reason,
      });
    }
  }

  private revokeGrantSessions(
    authorityId: string,
    collectionId: string,
    rootFolder: string,
    reason: FilesAppSessionRevokedEvent['reason'],
  ): void {
    const revoked = this.sessions.revokeByGrant(authorityId, collectionId, rootFolder);

    for (const record of revoked) {
      this.emitSessionRevoked(record.ownerWebContentsId, {
        sessionId: record.sessionId,
        reason,
      });
    }
  }

  private async loadManifest(collectionId: string, rootFolder: string): Promise<ManifestLoadResult> {
    const manifestPath = `${ rootFolder }/${ FILES_APP_MANIFEST_FILENAME }`;
    const file = await this.filesService.findFileInFolder(collectionId, rootFolder, manifestPath);

    if (!file?.id) {
      return { state: 'missing' };
    }

    if (typeof file.size === 'number' && Number.isFinite(file.size) && file.size > MANIFEST_STREAM_READ_LIMIT_BYTES) {
      return {
        state: 'invalid',
        error: `Manifest exceeds maximum read limit of ${ MANIFEST_STREAM_READ_LIMIT_BYTES } bytes.`,
      };
    }

    const versionId = typeof file.current_version_id === 'string' && file.current_version_id
      ? file.current_version_id
      : null;
    const query = versionId ? `?versionId=${ encodeURIComponent(versionId) }` : '';
    const response = await this.api.client.stream(
      `/v1/files/${ encodeURIComponent(String(file.id)) }/preview${ query }`,
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);

      return {
        state: 'invalid',
        error: `Unable to read "${ FILES_APP_MANIFEST_FILENAME }" (${ response.status }).`,
      };
    }

    const bounded = await this.filesService.readBoundedStream(response, MANIFEST_STREAM_READ_LIMIT_BYTES);

    if (!bounded.ok) {
      return { state: 'invalid', error: bounded.error };
    }

    const parsed = this.manifestParser.parse(bounded.buffer, rootFolder);

    if (!parsed.ok) {
      return { state: 'invalid', error: parsed.error };
    }

    return {
      state:          'ok',
      manifest:       parsed.manifest,
      manifestSha256: parsed.manifestSha256,
    };
  }

  private async resolveAuthorityId(): Promise<string | null> {
    try {
      const value = await this.authorityProvider();

      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }

  private splitPageTarget(raw: string): { page: string; query: string; hash: string } {
    let rest = raw.trim();
    let hash = '';
    let query = '';
    const hashIdx = rest.indexOf('#');

    if (hashIdx >= 0) {
      hash = rest.slice(hashIdx);
      rest = rest.slice(0, hashIdx);
    }

    const queryIdx = rest.indexOf('?');

    if (queryIdx >= 0) {
      query = rest.slice(queryIdx);
      rest = rest.slice(0, queryIdx);
    }

    if (rest.startsWith('./')) {
      rest = rest.slice(2);
    }

    return { page: rest, query, hash };
  }

  private parentFolder(filePath: string): string {
    const dir = path.posix.dirname(filePath);

    return dir === '.' ? '' : dir;
  }

  private emitSessionRevoked(ownerWebContentsId: number, event: FilesAppSessionRevokedEvent): void {
    try {
      this.eventSink.onSessionRevoked?.(ownerWebContentsId, event);
    } catch {
      // Event sink errors must not interrupt teardown.
    }
  }

  private emitFileChanged(ownerWebContentsId: number, event: FilesAppFileChangedEvent): void {
    try {
      this.eventSink.onFileChanged?.(ownerWebContentsId, event);
    } catch {
      // Event sink errors must not interrupt watchers.
    }
  }

  private emitChatEvent(ownerWebContentsId: number, event: FilesAppChatEvent): void {
    try {
      this.eventSink.onChatEvent?.(ownerWebContentsId, event);
    } catch {
      // Event sink errors must not interrupt chat relays.
    }
  }

  private errorCode(error: unknown): FilesAppErrorCode {
    const status = this.extractHttpStatus(error);

    if (status === 404) {
      return 'NOT_FOUND';
    }

    if (status === 403 || status === 401) {
      return 'FORBIDDEN';
    }

    if (status === 413) {
      return 'TOO_LARGE';
    }

    return 'INTERNAL_ERROR';
  }

  private extractHttpStatus(error: unknown): number | null {
    if (!(error instanceof Error)) {
      return null;
    }

    const candidate = error as Error & { status?: unknown };

    return typeof candidate.status === 'number' && Number.isFinite(candidate.status)
      ? candidate.status
      : null;
  }

  private errorMessage(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
  }

  private fail<C extends FilesAppErrorCode>(code: C, error: string): { ok: false; code: C; error: string } {
    return { ok: false, code, error };
  }
}
