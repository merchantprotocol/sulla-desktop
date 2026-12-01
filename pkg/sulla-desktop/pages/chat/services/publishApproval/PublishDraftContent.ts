// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type PublishDraftTextKind = 'markdown' | 'code' | 'csv' | 'html';
export type PublishDraftBinaryKind = 'image' | 'pdf';

export type PublishUnsupportedReason = 'file-type' | 'binary' | 'too-large' | 'outside-use-cases';

/**
 * A loaded draft. Every variant except `unavailable` means Files confirmed this exact version exists and
 * returned its real path; `path` is that path, never the one the request claimed.
 */
export type PublishDraftDocument =
  | { state: 'ready'; path: string; kind: PublishDraftTextKind; text: string; truncated: boolean; lineCount: number }
  | { state: 'ready'; path: string; kind: PublishDraftBinaryKind; bytes: Uint8Array; mime: string }
  | { state: 'unsupported'; path: string; reason: PublishUnsupportedReason }
  | { state: 'unavailable'; reason: 'missing' | 'failed'; message: string };

export interface PublishDraftVersionRef { fileId: string; versionId: string }

export interface PublishDraftFileRecord { id: string; path: string; deleted: boolean }

/** Reads one file's record, its version list and the bytes of one exact version from Files. */
export interface PublishDraftContentReader {
  file(fileId: string): Promise<PublishDraftFileRecord>;
  versionIds(fileId: string): Promise<string[]>;
  read(fileId: string, versionId: string): Promise<{ mime: string; data: Uint8Array }>;
}

export interface PublishDraftIpc {
  invoke(channel: 'files-ui:reference-content', input: { fileId: string; versionId: string }): Promise<unknown>;
  invoke(channel: 'sulla-files:metadata' | 'sulla-files:history', input: { fileId: string }): Promise<unknown>;
}

/** Reads through the existing renderer Files IPC: metadata for the path, history for the version, then the bytes. */
export class IpcPublishDraftContentReader implements PublishDraftContentReader {
  constructor(private readonly ipc: PublishDraftIpc) {}

  async file(fileId: string): Promise<PublishDraftFileRecord> {
    const record = await this.ipc.invoke('sulla-files:metadata', { fileId }) as { id?: unknown; path?: unknown; deleted_at?: unknown; deletedAt?: unknown } | undefined;
    return {
      id:      typeof record?.id === 'string' ? record.id : '',
      path:    typeof record?.path === 'string' ? record.path : '',
      deleted: Boolean(record?.deleted_at ?? record?.deletedAt),
    };
  }

  async versionIds(fileId: string): Promise<string[]> {
    const versions = await this.ipc.invoke('sulla-files:history', { fileId });
    if (!Array.isArray(versions)) return [];
    return versions
      .filter((version: { id?: unknown; deleted?: unknown }) => typeof version?.id === 'string' && !version.deleted)
      .map((version: { id: string }) => version.id);
  }

  async read(fileId: string, versionId: string): Promise<{ mime: string; data: Uint8Array }> {
    const result = await this.ipc.invoke('files-ui:reference-content', { fileId, versionId }) as { mime?: unknown; data?: unknown } | undefined;
    return { mime: typeof result?.mime === 'string' ? result.mime : 'application/octet-stream', data: this.bytes(result?.data) };
  }

  private bytes(value: unknown): Uint8Array {
    if (value instanceof Uint8Array) return value;
    if (value instanceof ArrayBuffer) return new Uint8Array(value);
    if (Array.isArray(value)) return Uint8Array.from(value);
    if (value && typeof value === 'object' && Array.isArray((value as { data?: unknown }).data)) return Uint8Array.from((value as { data: number[] }).data);
    return new Uint8Array();
  }
}

/** Decides how a draft may be shown. Only Use Case files are ever rendered inline. */
export class PublishDraftClassifier {
  private readonly imageExtensions: ReadonlySet<string> = new Set(['.avif', '.gif', '.jpeg', '.jpg', '.png', '.webp']);
  private readonly codeExtensions: ReadonlySet<string> = new Set([
    '.c', '.cc', '.cpp', '.cs', '.css', '.go', '.h', '.hpp', '.ini', '.java', '.js', '.jsx', '.json', '.log', '.mjs', '.cjs',
    '.mdx', '.php', '.py', '.rb', '.rs', '.scss', '.sh', '.sql', '.swift', '.toml', '.ts', '.tsx', '.txt', '.vue', '.xml', '.yaml', '.yml',
  ]);

  inlineAllowed(path: string): boolean {
    return /^\/?(?:Sulla\/)?Use Cases\//.test(path) && !path.split('/').includes('..');
  }

  extension(path: string): string {
    const name = path.split('/').pop() ?? '';
    const dot = name.lastIndexOf('.');
    return dot > 0 ? name.slice(dot).toLowerCase() : '';
  }

  classify(path: string, mime: string): PublishDraftTextKind | PublishDraftBinaryKind | 'text' | undefined {
    const type = mime.split(';', 1)[0].trim().toLowerCase();
    const ext = this.extension(path);
    if (ext === '.svg' || type === 'image/svg+xml') return undefined;
    if (ext === '.md' || ext === '.markdown' || type === 'text/markdown') return 'markdown';
    if (ext === '.html' || ext === '.htm') return 'html';
    if (ext === '.csv' || ext === '.tsv' || type === 'text/csv') return 'csv';
    if (ext === '.pdf' || type === 'application/pdf') return 'pdf';
    if (this.imageExtensions.has(ext)) return 'image';
    if (this.codeExtensions.has(ext) || type.startsWith('text/') || type === 'application/json' || type.endsWith('yaml')) return 'code';
    if (!ext || type === 'application/octet-stream') return 'text';
    return undefined;
  }
}

export interface PublishDraftLimits { textBytes: number; imageBytes: number; pdfBytes: number }

/** Loads one exact version and turns it into something a viewer can render, or a reason it can't. */
export class PublishDraftLoader {
  constructor(
    private readonly reader: PublishDraftContentReader,
    private readonly classifier = new PublishDraftClassifier(),
    private readonly limits: PublishDraftLimits = { textBytes: 512 * 1024, imageBytes: 5 * 1024 * 1024, pdfBytes: 20 * 1024 * 1024 },
  ) {}

  /**
   * Resolves the exact version from Files before anything is shown. The request's own path is never trusted:
   * a draft is classified by the path Files returns, and a version Files doesn't list is missing.
   */
  async load(ref: PublishDraftVersionRef): Promise<PublishDraftDocument> {
    if (!ref.fileId || !ref.versionId) return { state: 'unavailable', reason: 'missing', message: 'This request does not name a draft version, so it can\'t be published.' };
    let path: string;
    try {
      const file = await this.reader.file(ref.fileId);
      if (file.deleted || !file.path || (file.id && file.id !== ref.fileId)) return this.missing();
      if (!(await this.reader.versionIds(ref.fileId)).includes(ref.versionId)) return this.missing();
      path = file.path;
    } catch (error) {
      return this.failure(error);
    }
    if (!this.classifier.inlineAllowed(path)) return { state: 'unsupported', path, reason: 'outside-use-cases' };
    const kind = this.classifier.classify(path, '');
    if (kind === undefined) return { state: 'unsupported', path, reason: 'file-type' };
    let content: { mime: string; data: Uint8Array };
    try {
      content = await this.reader.read(ref.fileId, ref.versionId);
    } catch (error) {
      return this.failure(error);
    }
    const resolved = this.classifier.classify(path, content.mime) ?? kind;
    if (resolved === 'image' || resolved === 'pdf') {
      const max = resolved === 'image' ? this.limits.imageBytes : this.limits.pdfBytes;
      if (content.data.byteLength > max) return { state: 'unsupported', path, reason: 'too-large' };
      return { state: 'ready', path, kind: resolved, bytes: content.data, mime: content.mime };
    }
    const truncated = content.data.byteLength > this.limits.textBytes;
    const text = this.decode(truncated ? content.data.subarray(0, this.limits.textBytes) : content.data, truncated);
    if (text === undefined || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { state: 'unsupported', path, reason: 'binary' };
    const textKind: PublishDraftTextKind = resolved === 'text' ? 'code' : resolved;
    return { state: 'ready', path, kind: textKind, text, truncated, lineCount: text.replace(/\n$/, '').split(/\r\n|\n|\r/).length };
  }

  /**
   * Approve needs proof of what is being published: the exact version rendered, or for a file type the card
   * can't render, Files confirming that version (chip + Open). Outside Use Cases and anything unloaded never qualify.
   */
  approvable(draft: PublishDraftDocument | null): boolean {
    if (!draft) return false;
    if (draft.state === 'ready') return true;
    return draft.state === 'unsupported' && draft.reason !== 'outside-use-cases';
  }

  private missing(): PublishDraftDocument {
    return { state: 'unavailable', reason: 'missing', message: 'This draft version is no longer in Files. It was deleted or moved, so it can\'t be published.' };
  }

  private decode(bytes: Uint8Array, truncated: boolean): string | undefined {
    try {
      const decoder = new TextDecoder('utf-8', { fatal: true });
      return truncated ? decoder.decode(bytes, { stream: true }) : decoder.decode(bytes);
    } catch {
      return undefined;
    }
  }

  private failure(error: unknown): PublishDraftDocument {
    const message = error instanceof Error ? error.message : String(error);
    if (/\b(404|410)\b|not.?found|deleted/i.test(message)) return this.missing();
    return { state: 'unavailable', reason: 'failed', message: 'The draft could not be loaded. Check your connection and try again.' };
  }
}
