// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export const FILES_APP_MANIFEST_FILENAME = '_sulla-app.yaml';
export const FILES_APP_MAX_MANIFEST_BYTES = 16 * 1024;
export const FILES_APP_DEFAULT_MAX_FILE_BYTES = 1024 * 1024;
export const FILES_APP_HARD_MAX_FILE_BYTES = 5 * 1024 * 1024;
export const FILES_APP_MAX_TURNS_PER_MINUTE = 10;
export const FILES_APP_DEFAULT_WRITES_PER_MINUTE = 30;
export const FILES_APP_MAX_MESSAGE_BYTES = 32 * 1024;
export const FILES_APP_MAX_CONTEXT_BYTES = 32 * 1024;
export const FILES_APP_TURN_LOCK_TTL_MS = 10 * 60_000;
export const FILES_APP_MAX_SESSIONS_PER_WEBCONTENTS = 16;

export const FILES_APP_SAFE_DATA_EXTENSIONS = [
  '.json',
  '.md',
  '.txt',
  '.csv',
  '.yaml',
  '.yml',
] as const;

export type FilesAppSafeDataExtension = typeof FILES_APP_SAFE_DATA_EXTENSIONS[number];

export const FILES_APP_IPC_INVOKE_CHANNELS = [
  'files-app:chat-history',
  'files-app:chat-send',
  'files-app:chat-stop',
  'files-app:close-session',
  'files-app:deny',
  'files-app:files-list',
  'files-app:files-read',
  'files-app:files-watch-start',
  'files-app:files-watch-stop',
  'files-app:files-write',
  'files-app:grant',
  'files-app:inspect',
  'files-app:open-session',
  'files-app:revoke',
] as const;

export type FilesAppIpcInvokeChannel = typeof FILES_APP_IPC_INVOKE_CHANNELS[number];

export const FILES_APP_IPC_RENDERER_EVENTS = [
  'files-app:chat-event',
  'files-app:file-changed',
  'files-app:session-revoked',
] as const;

export type FilesAppIpcRendererEvent = typeof FILES_APP_IPC_RENDERER_EVENTS[number];

export type FilesAppErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_MANIFEST'
  | 'FORBIDDEN'
  | 'NOT_GRANTED'
  | 'MANIFEST_CHANGED'
  | 'PATH_DENIED'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'TOO_LARGE'
  | 'RATE_LIMITED'
  | 'TURN_IN_FLIGHT'
  | 'AGENT_UNAVAILABLE'
  | 'SESSION_EXPIRED'
  | 'AUTHORITY_CHANGED'
  | 'INTERNAL_ERROR';

export interface FilesAppSuccess<T> {
  ok:   true;
  data: T;
}

export interface FilesAppFailure {
  ok:                false;
  code:              FilesAppErrorCode;
  error:             string;
  currentVersionId?: string | null;
  retryAfterMs?:     number;
}

export type FilesAppResult<T> = FilesAppSuccess<T> | FilesAppFailure;

export interface FilesAppFilesConfig {
  enabled:      boolean;
  read:         string[];
  write:        string[];
  maxFileBytes: number;
}

export interface FilesAppChatConfig {
  enabled:           boolean;
  agentId:           string | null;
  allowedThreadKeys: string[];
  maxTurnsPerMinute: number;
  maxMessageBytes:   number;
}

export interface FilesAppManifest {
  version:      1;
  name:         string;
  description:  string;
  entry:        string;
  pages:        string[];
  allowedPages: string[];
  files:        FilesAppFilesConfig;
  chat:         FilesAppChatConfig;
}

export type FilesAppGrantStatus = 'none' | 'granted' | 'denied' | 'manifest-changed';

export type FilesAppGrantDecision = 'allow' | 'deny';

export interface FilesAppGrantRecord {
  grantId:        string;
  authorityId:    string;
  collectionId:   string;
  rootFolder:     string;
  manifestSha256: string;
  decision:       FilesAppGrantDecision;
  appName:        string;
  grantedAt:      number;
  updatedAt:      number;
}

export interface FilesAppInspectRequest {
  fileId: string;
}

export interface FilesAppInspectResult {
  hasManifest:              boolean;
  valid:                    boolean;
  collectionId:             string;
  rootFolder:               string;
  requestedPage:            string;
  pageAllowed:              boolean;
  grantStatus:              FilesAppGrantStatus;
  grantId?:                 string;
  manifestSha256?:          string;
  manifest?:                FilesAppManifest;
  validationError?:         string;
  rootFolderRejectedReason?: string;
  agentAvailable?:          boolean;
  agentUnavailableReason?:  string;
}

export interface FilesAppGrantRequest {
  collectionId:   string;
  rootFolder:     string;
  manifestSha256: string;
}

export interface FilesAppRevokeRequest {
  collectionId: string;
  rootFolder:   string;
}

export interface FilesAppRevokeResponse {
  revoked: boolean;
}

export interface FilesAppOpenSessionRequest {
  fileId?:            string;
  collectionId?:      string;
  rootFolder?:        string;
  page?:              string;
  previousSessionId?: string;
}

export interface FilesAppSessionInfo {
  sessionId:      string;
  grantId:        string;
  collectionId:   string;
  rootFolder:     string;
  activePage:     string;
  resolvedFileId: string;
  previewUrl:     string;
  nonce:          string;
  manifest:       FilesAppManifest;
  manifestSha256: string;
  allowedPages:   string[];
  query?:         string;
  hash?:          string;
}

export interface FilesAppCloseSessionRequest {
  sessionId: string;
}

export interface FilesAppCloseSessionResponse {
  closed: boolean;
}

export interface FilesAppFileEntry {
  path:      string;
  name:      string;
  size:      number;
  mime:      string;
  versionId: string | null;
  updatedAt: string | null;
}

export interface FilesAppReadRequest {
  sessionId: string;
  path:      string;
}

export interface FilesAppReadResponse {
  path:      string;
  content:   string;
  versionId: string | null;
  size:      number;
  mime:      string;
  updatedAt: string | null;
}

export interface FilesAppWriteRequest {
  sessionId:         string;
  path:              string;
  content:           string;
  expectedVersionId: string | null;
}

export interface FilesAppWriteResponse {
  path:      string;
  versionId: string;
  size:      number;
  updatedAt: string | null;
}

export interface FilesAppListRequest {
  sessionId: string;
  subpath?:  string;
}

export interface FilesAppListResponse {
  files: FilesAppFileEntry[];
}

export interface FilesAppWatchRequest {
  sessionId: string;
}

export interface FilesAppWatchResponse {
  watching: boolean;
}

export interface FilesAppChatSendRequest {
  sessionId: string;
  threadKey: string;
  text:      string;
  context?:  Record<string, unknown>;
}

export interface FilesAppChatSendResponse {
  turnId:    string;
  threadKey: string;
  threadId:  string;
}

export interface FilesAppChatStopRequest {
  sessionId: string;
  threadKey: string;
}

export interface FilesAppChatStopResponse {
  stopped: boolean;
}

export interface FilesAppChatHistoryRequest {
  sessionId: string;
  threadKey: string;
  limit?:    number;
}

export interface FilesAppChatMessage {
  id:        string;
  role:      'user' | 'assistant';
  content:   string;
  createdAt: number;
}

export interface FilesAppChatHistoryResponse {
  threadKey: string;
  threadId:  string;
  messages:  FilesAppChatMessage[];
}

export interface FilesAppChatEvent {
  sessionId: string;
  threadKey: string;
  kind:      'delta' | 'message' | 'status' | 'done' | 'stopped' | 'error';
  content?:  string;
  turnId?:   string;
  code?:     FilesAppErrorCode;
  error?:    string;
  timestamp: number;
}

export interface FilesAppFileChangedEvent {
  sessionId: string;
  paths:     string[];
  timestamp: number;
}

export interface FilesAppSessionRevokedEvent {
  sessionId: string;
  reason:    'revoked' | 'manifest-changed' | 'authority-changed' | 'closed' | 'shutdown';
}

export type FilesAppHandshakeMessage =
  | { type: 'sulla-app-ping' }
  | { type: 'sulla-app-hello'; nonce: string; sessionId?: string }
  | { type: 'sulla-app-port'; nonce: string; sessionId?: string };

export type FilesAppPortMethod =
  | 'app.info'
  | 'app.navigate'
  | 'files.read'
  | 'files.write'
  | 'files.list'
  | 'files.watch.start'
  | 'files.watch.stop'
  | 'chat.send'
  | 'chat.stop'
  | 'chat.history';

export interface FilesAppPortRequest {
  id:      string;
  method:  FilesAppPortMethod;
  params?: Record<string, unknown>;
}

export interface FilesAppPortResponse {
  id:     string;
  result: FilesAppResult<unknown>;
}

export type FilesAppPortPush =
  | { event: 'chat-event'; payload: FilesAppChatEvent }
  | { event: 'file-changed'; payload: FilesAppFileChangedEvent }
  | { event: 'session-revoked'; payload: FilesAppSessionRevokedEvent };
