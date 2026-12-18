// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import yazl from 'yazl';
import { app } from 'electron';

import { supportCloudRequest, supportJson } from '@pkg/main/support/supportCloud';
import { SupportStateStore, type SupportAttachment, type SupportState } from '@pkg/main/supportState';
import paths from '@pkg/utils/paths';

export type SupportFeedbackCategory = 'bug' | 'idea' | 'praise' | 'other';
export type SupportSubmissionSource = 'desktop_ui' | 'cli' | 'agent';

export interface SupportCloudResponseLike {
  ok:     boolean;
  status: number;
  json(): Promise<unknown>;
}

export type SupportCloudRequestFn = (
  method: string,
  pathname: string,
  init?: RequestInit,
  exactDeviceId?: string,
) => Promise<SupportCloudResponseLike>;

export type SupportCloudJsonFn = (
  method: string,
  pathname: string,
  body?: unknown,
  headers?: Record<string, string>,
) => Promise<any>;

export interface SupportFeedbackStateStore {
  read(): SupportState;
  update(mutator: (state: SupportState) => void): SupportState;
}

export interface SupportFeedbackFileSystem {
  statSync(filePath: string): { isFile(): boolean; size: number };
  readFile(filePath: string): Promise<Buffer>;
  openSync?(filePath: string, flags: string): number;
  readSync?(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
  closeSync?(fd: number): void;
}

export interface SupportFeedbackServiceDeps {
  cloudRequest?:     SupportCloudRequestFn;
  cloudJson?:        SupportCloudJsonFn;
  stateStore?:       SupportFeedbackStateStore | (() => SupportFeedbackStateStore);
  collectLogBundle?: (state: SupportState) => Promise<Buffer>;
  files?:            SupportFeedbackFileSystem;
  logsDir?:          () => string;
  now?:              () => Date;
}

export interface SendFeedbackInput {
  message:          string;
  category?:        SupportFeedbackCategory;
  source?:          SupportSubmissionSource;
  attachmentPaths?: readonly string[];
  attachments?:     readonly SupportAttachment[];
  attachLogs?:      boolean;
}

export interface SendFeedbackResult {
  id:               string;
  category:         SupportFeedbackCategory;
  source:           SupportSubmissionSource;
  attachmentsCount: number;
  createdAt:        string;
  cloudSynced:      boolean;
  state:            SupportState;
}

export class SupportFeedbackError extends Error {
  constructor(message: string, public readonly status?: number, public readonly code?: string) {
    super(message);
    this.name = 'SupportFeedbackError';
  }
}

const MAX_MESSAGE_LENGTH = 10_000;
const MAX_ATTACHMENTS = 10;
const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
const MAX_LOG_TAIL_BYTES = 2 * 1024 * 1024;
const ALLOWED_CATEGORIES: readonly SupportFeedbackCategory[] = ['bug', 'idea', 'praise', 'other'];
const ALLOWED_SOURCES: readonly SupportSubmissionSource[] = ['desktop_ui', 'cli', 'agent'];
const ATTACHMENT_MIME_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp',
  '.txt': 'text/plain', '.log': 'text/plain', '.pdf': 'application/pdf', '.zip': 'application/zip',
};
const LOG_TOPICS: Readonly<Record<string, readonly string[]>> = {
  desktop:    ['background.log', 'main.log', 'mainmenu.log'],
  runtime:    ['lima.log', 'sullaRuntime.log', 'backend.log'],
  containers: ['docker.log', 'kubernetes.log'],
  ai:         ['agent.log', 'claude.log', 'codex.log'],
};
const DEFAULT_FS: SupportFeedbackFileSystem = {
  statSync:  (filePath) => fs.statSync(filePath),
  readFile:  (filePath) => fs.promises.readFile(filePath),
  openSync:  (filePath, flags) => fs.openSync(filePath, flags),
  readSync:  (fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, length, position),
  closeSync: (fd) => fs.closeSync(fd),
};

/**
 * Shared OOP service for submitting product feedback to Sulla Cloud
 * and recording local feedback history in SupportStateStore.
 */
export class SupportFeedbackService {
  private readonly cloudRequestFn: SupportCloudRequestFn;
  private readonly cloudJsonFn: SupportCloudJsonFn;
  private readonly storeFactory: () => SupportFeedbackStateStore;
  private readonly collectLogBundleFn?: (state: SupportState) => Promise<Buffer>;
  private readonly files: SupportFeedbackFileSystem;
  private readonly logsDirFn: () => string;
  private readonly nowFn: () => Date;

  constructor(deps: SupportFeedbackServiceDeps = {}) {
    this.cloudRequestFn = deps.cloudRequest ?? supportCloudRequest;
    this.cloudJsonFn = deps.cloudJson ?? (deps.cloudRequest ? this.createJsonClient(deps.cloudRequest) : supportJson);
    this.storeFactory = typeof deps.stateStore === 'function'
      ? deps.stateStore
      : deps.stateStore
        ? () => deps.stateStore as SupportFeedbackStateStore
        : () => new SupportStateStore(app.getPath('userData'));
    this.collectLogBundleFn = deps.collectLogBundle;
    this.files = deps.files ?? DEFAULT_FS;
    this.logsDirFn = deps.logsDir ?? (() => paths.logs);
    this.nowFn = deps.now ?? (() => new Date());
  }

  async sendFeedback(input: SendFeedbackInput): Promise<SendFeedbackResult> {
    const message = this.validateMessage(input?.message);
    const category = this.validateCategory(input?.category);
    const source = this.validateSource(input?.source);
    const attachLogs = this.validateAttachLogs(input?.attachLogs);

    const preparedFromUi = input?.attachments !== undefined ? this.validateAttachments(input.attachments) : [];
    const preparedFromPaths = input?.attachmentPaths !== undefined ? this.resolveAttachmentPaths(input.attachmentPaths) : [];
    const combinedAttachments = [...preparedFromUi, ...preparedFromPaths];
    if (combinedAttachments.length > MAX_ATTACHMENTS) {
      throw new SupportFeedbackError(`Choose up to ${ MAX_ATTACHMENTS } attachments.`, 400, 'too_many_attachments');
    }

    const uploadedAttachments = await this.uploadAttachments(combinedAttachments);
    const localAttachments: SupportAttachment[] = [...combinedAttachments];
    if (attachLogs) {
      const { remote, local } = await this.uploadLogAttachment();
      uploadedAttachments.push(remote);
      localAttachments.push(local);
    }

    const requestBody: Record<string, unknown> = { message, source, attachments: uploadedAttachments };
    if (category !== undefined) requestBody.category = category;

    let payload: any;
    try {
      payload = await this.cloudJsonFn('POST', '/support/feedback', requestBody);
    } catch (error) {
      throw this.translateCloudError(error);
    }

    const now = this.nowFn();
    const id = typeof payload?.id === 'string' && payload.id.trim()
      ? payload.id.trim()
      : `FB-${ now.getTime().toString(36).toUpperCase() }`;
    const resolvedCategory = this.isValidCategory(payload?.category) ? payload.category : (category ?? 'other');
    const resolvedSource = this.isValidSource(payload?.source) ? payload.source : source;
    const createdAt = typeof payload?.createdAt === 'string' && payload.createdAt.trim()
      ? payload.createdAt.trim()
      : now.toISOString();

    const state = this.storeFactory().update((draft) => {
      draft.feedback.unshift({ id, createdAt, body: message, attachments: localAttachments });
    });

    return {
      id,
      category:         resolvedCategory,
      source:           resolvedSource,
      attachmentsCount: uploadedAttachments.length,
      createdAt,
      cloudSynced:      true,
      state,
    };
  }

  validateAttachments(input: unknown): SupportAttachment[] {
    if (!Array.isArray(input) || input.length > MAX_ATTACHMENTS) {
      throw new SupportFeedbackError(`Choose up to ${ MAX_ATTACHMENTS } attachments.`, 400, 'invalid_attachments');
    }
    return input.map((item) => {
      const raw = item as Partial<SupportAttachment> | null;
      if (!raw || typeof raw !== 'object' || typeof raw.path !== 'string' || typeof raw.name !== 'string' ||
          typeof raw.size !== 'number' || !Number.isFinite(raw.size)) {
        throw new SupportFeedbackError('Invalid attachment.', 400, 'invalid_attachment');
      }
      const filePath = raw.path.trim();
      const name = path.basename(raw.name).slice(0, 255);
      const size = Math.max(0, raw.size);
      if (!filePath || !name) throw new SupportFeedbackError('Invalid attachment.', 400, 'invalid_attachment');
      this.assertAttachmentAllowed(name, size);
      return { path: filePath, name, size };
    });
  }

  resolveAttachmentPaths(input: unknown): SupportAttachment[] {
    if (!Array.isArray(input) || input.length > MAX_ATTACHMENTS) {
      throw new SupportFeedbackError(`Choose up to ${ MAX_ATTACHMENTS } attachment paths.`, 400, 'invalid_attachment_paths');
    }
    return input.map((item) => {
      if (typeof item !== 'string' || !item.trim()) {
        throw new SupportFeedbackError('Each attachment path must be a non-empty file path.', 400, 'invalid_attachment_path');
      }
      const filePath = item.trim();
      let stat: { isFile(): boolean; size: number };
      try {
        stat = this.files.statSync(filePath);
      } catch {
        throw new SupportFeedbackError(`Attachment file does not exist: ${ filePath }`, 400, 'attachment_not_found');
      }
      const name = path.basename(filePath).slice(0, 255);
      if (!stat.isFile()) throw new SupportFeedbackError(`${ name } is not a file.`, 400, 'invalid_attachment_path');
      const size = Math.max(0, stat.size);
      this.assertAttachmentAllowed(name, size);
      return { path: filePath, name, size };
    });
  }

  private assertAttachmentAllowed(name: string, size: number): void {
    if (size > MAX_ATTACHMENT_BYTES) {
      throw new SupportFeedbackError(`${ name } is larger than 25 MB.`, 400, 'attachment_too_large');
    }
    if (!ATTACHMENT_MIME_TYPES[path.extname(name).toLowerCase()]) {
      throw new SupportFeedbackError(`${ name } is not a supported file type.`, 400, 'unsupported_attachment_type');
    }
  }

  private validateMessage(input: unknown): string {
    if (typeof input !== 'string') throw new SupportFeedbackError('Feedback message is required.', 400, 'invalid_message');
    const trimmed = input.trim();
    if (trimmed.length < 1 || trimmed.length > MAX_MESSAGE_LENGTH) {
      throw new SupportFeedbackError(`Feedback message must be between 1 and ${ MAX_MESSAGE_LENGTH } characters.`, 400, 'invalid_message');
    }
    return trimmed;
  }

  private validateCategory(input: unknown): SupportFeedbackCategory | undefined {
    if (input === undefined || input === null) return undefined;
    if (!this.isValidCategory(input)) {
      throw new SupportFeedbackError(`Feedback category must be one of: ${ ALLOWED_CATEGORIES.join(', ') }.`, 400, 'invalid_category');
    }
    return input;
  }

  private validateSource(input: unknown): SupportSubmissionSource {
    if (input === undefined || input === null) return 'desktop_ui';
    if (!this.isValidSource(input)) {
      throw new SupportFeedbackError(`Feedback source must be one of: ${ ALLOWED_SOURCES.join(', ') }.`, 400, 'invalid_source');
    }
    return input;
  }

  private validateAttachLogs(input: unknown): boolean {
    if (input === undefined || input === null) return false;
    if (typeof input !== 'boolean') throw new SupportFeedbackError('attachLogs must be a boolean.', 400, 'invalid_attach_logs');
    return input;
  }

  private isValidCategory(value: unknown): value is SupportFeedbackCategory {
    return typeof value === 'string' && (ALLOWED_CATEGORIES as readonly string[]).includes(value);
  }

  private isValidSource(value: unknown): value is SupportSubmissionSource {
    return typeof value === 'string' && (ALLOWED_SOURCES as readonly string[]).includes(value);
  }

  private async uploadAttachments(attachments: readonly SupportAttachment[]): Promise<unknown[]> {
    return Promise.all(attachments.map(async(file) => {
      const bytes = await this.files.readFile(file.path);
      if (bytes.length > MAX_ATTACHMENT_BYTES) {
        throw new SupportFeedbackError(`${ file.name } is larger than 25 MB.`, 400, 'attachment_too_large');
      }
      const mimeType = ATTACHMENT_MIME_TYPES[path.extname(file.name).toLowerCase()];
      const form = new FormData();
      form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), file.name);
      return this.uploadMultipartAttachment(form);
    }));
  }

  private async uploadLogAttachment(): Promise<{ remote: unknown; local: SupportAttachment }> {
    const state = this.storeFactory().read();
    const bytes = this.collectLogBundleFn ? await this.collectLogBundleFn(state) : await this.buildLogBundle(state);
    if (bytes.length > MAX_ATTACHMENT_BYTES) {
      throw new SupportFeedbackError('The selected logs are larger than 25 MB. Turn off sources and try again.', 400, 'logs_too_large');
    }
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(bytes)], { type: 'application/zip' }), 'sulla-support-logs.zip');
    const remote = await this.uploadMultipartAttachment(form);
    return { remote, local: { name: 'sulla-support-logs.zip', path: '', size: bytes.length } };
  }

  private async uploadMultipartAttachment(form: FormData): Promise<unknown> {
    let response: SupportCloudResponseLike;
    try {
      response = await this.cloudRequestFn('POST', '/support/attachments', { method: 'POST', body: form });
    } catch (error) {
      throw this.translateCloudError(error);
    }
    const payload = await response.json().catch(() => ({})) as any;
    if (!response.ok) throw this.buildHttpError(response.status, payload);
    return payload?.attachment ?? payload;
  }

  private async buildLogBundle(state: SupportState): Promise<Buffer> {
    const zip = new yazl.ZipFile();
    const logsDir = this.logsDirFn();
    for (const [source, names] of Object.entries(LOG_TOPICS)) {
      if (!state.logging.sources[source]) continue;
      for (const name of names) {
        const text = this.readRedactedTail(path.join(logsDir, name), MAX_LOG_TAIL_BYTES);
        if (text) zip.addBuffer(Buffer.from(text, 'utf8'), `${ source }/${ name }`);
      }
    }
    zip.end();
    const chunks: Buffer[] = [];
    for await (const chunk of zip.outputStream) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  private readRedactedTail(filePath: string, maxBytes: number): string {
    if (!this.files.openSync || !this.files.readSync || !this.files.closeSync) return '';
    try {
      const stat = this.files.statSync(filePath);
      const start = Math.max(0, stat.size - maxBytes);
      const size = stat.size - start;
      const fd = this.files.openSync(filePath, 'r');
      const buffer = Buffer.alloc(size);
      try {
        this.files.readSync(fd, buffer, 0, size, start);
      } finally {
        this.files.closeSync(fd);
      }
      return buffer.toString('utf8').replace(/(bearer|token|api[_-]?key|password)\s*[:=]\s*\S+/gi, '$1=[redacted]');
    } catch {
      return '';
    }
  }

  private createJsonClient(requestFn: SupportCloudRequestFn): SupportCloudJsonFn {
    return async(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await requestFn(method, pathname, {
        headers: { ...headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body:    body === undefined ? undefined : JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({})) as any;
      if (!response.ok) throw this.buildHttpError(response.status, payload);
      return payload;
    };
  }

  private buildHttpError(status: number, payload: any): SupportFeedbackError {
    const code = typeof payload?.error === 'string' ? payload.error : undefined;
    const message = typeof payload?.message === 'string' && payload.message.trim()
      ? payload.message.trim()
      : (code || `Support request failed (${ status }).`);
    return this.translateCloudError(new SupportFeedbackError(message, status, code));
  }

  private translateCloudError(error: unknown): SupportFeedbackError {
    const err = error as { message?: string; status?: number; code?: string };
    const status = typeof err?.status === 'number' ? err.status : undefined;
    const code = typeof err?.code === 'string' ? err.code : undefined;
    const rawMessage = error instanceof Error ? error.message : String(error);

    if (code === 'guest_support_scope' || (status === 403 && rawMessage.includes('guest_support_scope'))) {
      return new SupportFeedbackError('Sign in to Sulla Cloud to complete this support action.', 403, 'guest_support_scope');
    }
    if (error instanceof SupportFeedbackError) return error;
    return new SupportFeedbackError(rawMessage || 'Support feedback request failed.', status, code);
  }
}
