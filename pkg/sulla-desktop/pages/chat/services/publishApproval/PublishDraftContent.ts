// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type PublishDraftTextKind = 'markdown' | 'code' | 'csv' | 'html';
export type PublishDraftBinaryKind = 'image' | 'pdf';

export type PublishDraftDocument =
  | { state: 'ready'; kind: PublishDraftTextKind; text: string; truncated: boolean; lineCount: number }
  | { state: 'ready'; kind: PublishDraftBinaryKind; bytes: Uint8Array; mime: string }
  | { state: 'unsupported'; reason: 'file-type' | 'binary' | 'too-large' | 'outside-use-cases' }
  | { state: 'unavailable'; reason: 'missing' | 'failed'; message: string };

export interface PublishDraftVersionRef { fileId: string; versionId: string; path: string }

/** Reads the bytes of one exact Files version. */
export interface PublishDraftContentReader {
  read(fileId: string, versionId: string): Promise<{ mime: string; data: Uint8Array }>;
}

export interface PublishDraftIpc {
  invoke(channel: 'files-ui:reference-content', input: { fileId: string; versionId: string }): Promise<unknown>;
}

/** Reads an exact version through the existing renderer Files IPC (`files-ui:reference-content`). */
export class IpcPublishDraftContentReader implements PublishDraftContentReader {
  constructor(private readonly ipc: PublishDraftIpc) {}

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

  async load(ref: PublishDraftVersionRef): Promise<PublishDraftDocument> {
    if (!ref.fileId || !ref.versionId) return { state: 'unavailable', reason: 'missing', message: 'This request does not name a draft version, so it can\'t be published.' };
    if (!this.classifier.inlineAllowed(ref.path)) return { state: 'unsupported', reason: 'outside-use-cases' };
    const kind = this.classifier.classify(ref.path, '');
    if (kind === undefined) return { state: 'unsupported', reason: 'file-type' };
    let content: { mime: string; data: Uint8Array };
    try {
      content = await this.reader.read(ref.fileId, ref.versionId);
    } catch (error) {
      return this.failure(error);
    }
    const resolved = this.classifier.classify(ref.path, content.mime) ?? kind;
    if (resolved === 'image' || resolved === 'pdf') {
      const max = resolved === 'image' ? this.limits.imageBytes : this.limits.pdfBytes;
      if (content.data.byteLength > max) return { state: 'unsupported', reason: 'too-large' };
      return { state: 'ready', kind: resolved, bytes: content.data, mime: content.mime };
    }
    const truncated = content.data.byteLength > this.limits.textBytes;
    const text = this.decode(truncated ? content.data.subarray(0, this.limits.textBytes) : content.data, truncated);
    if (text === undefined || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return { state: 'unsupported', reason: 'binary' };
    const textKind: PublishDraftTextKind = resolved === 'text' ? 'code' : resolved;
    return { state: 'ready', kind: textKind, text, truncated, lineCount: text.replace(/\n$/, '').split(/\r\n|\n|\r/).length };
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
    if (/\b(404|410)\b|not.?found|deleted/i.test(message)) {
      return { state: 'unavailable', reason: 'missing', message: 'This draft version is no longer in Files. It was deleted or moved, so it can\'t be published.' };
    }
    return { state: 'unavailable', reason: 'failed', message: 'The draft could not be loaded. Check your connection and try again.' };
  }
}
