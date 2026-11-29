/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

export type InlineFileStatus = 'ready' | 'loading' | 'error' | 'access-denied';

export interface InlineArchiveEntryPreview {
  name: string;
  sizeLabel?: string;
}

export type InlineFilePreview =
  | { kind: 'html'; source: string; assetBaseUrl?: string }
  | { kind: 'image'; bytes: Uint8Array; mimeType: string; altText?: string }
  | { kind: 'media'; mediaType: 'audio' | 'video'; source: string }
  | { kind: 'pdf'; bytes: Uint8Array }
  | { kind: 'archive'; entries: readonly InlineArchiveEntryPreview[]; totalEntries: number }
  | { kind: 'custom' };

export interface InlineFilePreviewCap {
  label: string;
  canOpenInTab?: boolean;
}

/**
 * Parent-supplied, already-authorized data for the inline card.
 *
 * The preview shell deliberately owns no Files lookup, transport, persistence,
 * or authorization logic. The chat parent supplies bytes and metadata only
 * after its existing permission checks succeed.
 */
export interface InlineFileCardViewModel {
  fileId: string;
  name: string;
  path: string;
  sizeLabel?: string;
  mimeType?: string;
  status?: InlineFileStatus;
  message?: string;
  cap?: InlineFilePreviewCap;
  preview?: InlineFilePreview;
  canOpenInTab?: boolean;
}

export interface InlineFileActionReference {
  fileId: string;
  name: string;
  path: string;
}

export const MAX_INLINE_HTML_SOURCE_CHARACTERS = 256 * 1024;

export const INLINE_HTML_PREVIEW_READINESS_TIMEOUT_MS = 8_000;

export interface InlineHtmlPreviewReadinessTimer {
  now(): number;
  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

class InlineHtmlPreviewSystemTimer implements InlineHtmlPreviewReadinessTimer {
  now(): number {
    return Date.now();
  }

  setTimeout(callback: () => void, delayMs: number): ReturnType<typeof setTimeout> {
    return globalThis.setTimeout(callback, delayMs);
  }

  clearTimeout(handle: ReturnType<typeof setTimeout>): void {
    globalThis.clearTimeout(handle);
  }
}

interface InlineHtmlPreviewGuestReadiness {
  generation: number;
  deadline: number;
  ready: boolean;
}

/** Owns one readiness watchdog shared by every mounted guest in a preview. */
export class InlineHtmlPreviewReadiness {
  private readonly guests = new Map<string, InlineHtmlPreviewGuestReadiness>();
  private currentGeneration = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private timerDeadline: number | undefined;

  constructor(
    private readonly onTimeout: () => void,
    private readonly timeoutMs = INLINE_HTML_PREVIEW_READINESS_TIMEOUT_MS,
    private readonly timers: InlineHtmlPreviewReadinessTimer = new InlineHtmlPreviewSystemTimer(),
  ) {}

  reset(generation: number): void {
    this.stop();
    this.currentGeneration = generation;
  }

  mountGuest(guestId: string, generation: number): void {
    if (generation !== this.currentGeneration || this.guests.has(guestId)) return;

    this.guests.set(guestId, {
      generation,
      deadline: this.timers.now() + Math.max(0, this.timeoutMs),
      ready: false,
    });
    this.scheduleNextDeadline();
  }

  unmountGuest(guestId: string, generation: number): void {
    const guest = this.guests.get(guestId);
    if (!guest || guest.generation !== generation) return;

    this.guests.delete(guestId);
    this.scheduleNextDeadline();
  }

  markReady(guestId: string, generation: number): void {
    if (generation !== this.currentGeneration) return;
    if (!this.guests.has(guestId)) this.mountGuest(guestId, generation);

    const guest = this.guests.get(guestId);
    if (!guest || guest.ready) return;

    guest.ready = true;
    this.scheduleNextDeadline();
  }

  stop(): void {
    this.clearTimer();
    this.guests.clear();
  }

  dispose(): void {
    this.stop();
  }

  private scheduleNextDeadline(): void {
    const deadline = [...this.guests.values()]
      .filter(guest => guest.generation === this.currentGeneration && !guest.ready)
      .reduce<number | undefined>((earliest, guest) => earliest === undefined
        ? guest.deadline
        : Math.min(earliest, guest.deadline), undefined);

    if (deadline === undefined) {
      this.clearTimer();
      return;
    }
    if (this.timer !== undefined && this.timerDeadline !== undefined && this.timerDeadline <= deadline) return;

    this.clearTimer();
    this.timerDeadline = deadline;
    this.timer = this.timers.setTimeout(() => this.handleTimeout(), Math.max(0, deadline - this.timers.now()));
  }

  private handleTimeout(): void {
    this.timer = undefined;
    this.timerDeadline = undefined;
    const now = this.timers.now();
    const expired = [...this.guests.values()].some(guest => guest.generation === this.currentGeneration
      && !guest.ready
      && guest.deadline <= now);
    if (!expired) {
      this.scheduleNextDeadline();
      return;
    }

    this.stop();
    this.onTimeout();
  }

  private clearTimer(): void {
    if (this.timer === undefined) return;
    this.timers.clearTimeout(this.timer);
    this.timer = undefined;
    this.timerDeadline = undefined;
  }
}

/** Keeps an HTML page intact for an isolated Electron guest and gives relative
 * resources the same Files preview URL base as the HTML editor. */
export class InlineHtmlPreviewDocument {
  constructor(private readonly maxCharacters = MAX_INLINE_HTML_SOURCE_CHARACTERS) {}

  toHtml(source: string, assetBaseUrl?: string): string {
    const documentSource = this.capSource(source);
    if (!assetBaseUrl) return documentSource;

    // Match the Files HTML builder: insert its capability URL after an existing
    // head start. If no head exists, keep the doctype and html start tag in
    // front so adding the base element cannot switch a standards document to
    // quirks mode.
    const baseTag = '<base href="' + this.escapeAttribute(assetBaseUrl) + '">';
    const head = /<head(?:\s[^>]*)?>/i.exec(documentSource);
    if (head) {
      return documentSource.slice(0, head.index + head[0].length) + baseTag + documentSource.slice(head.index + head[0].length);
    }

    const doctype = /<!doctype\b[^>]*>/i.exec(documentSource);
    const html = /<html(?:\s[^>]*)?>/i.exec(documentSource);
    const insertionIndex = Math.max(
      doctype ? doctype.index + doctype[0].length : 0,
      html ? html.index + html[0].length : 0,
    );
    return documentSource.slice(0, insertionIndex) + baseTag + documentSource.slice(insertionIndex);
  }

  toDataUrl(source: string, assetBaseUrl?: string): string {
    return 'data:text/html;charset=utf-8,' + encodeURIComponent(this.toHtml(source, assetBaseUrl));
  }

  private escapeAttribute(value: string): string {
    return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  }

  private capSource(source: string): string {
    let end = Math.min(source.length, Math.max(0, this.maxCharacters));
    if (end < source.length) {
      const lastKept = source.charCodeAt(end - 1);
      const next = source.charCodeAt(end);
      if (lastKept >= 0xD800 && lastKept <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) end--;
    }
    return source.slice(0, end);
  }
}

export const MAX_INLINE_IMAGE_BYTES = 5 * 1024 * 1024;

const SAFE_INLINE_IMAGE_MIME_TYPES: readonly string[] = Object.freeze([
  'image/avif',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
]);

export interface ObjectUrlFactory {
  createObjectURL(blob: Blob): string;
  revokeObjectURL(url: string): void;
}

export type BlobFactory = (parts: BlobPart[], options?: BlobPropertyBag) => Blob;

/**
 * Owns one ephemeral local image URL and releases it whenever replaced or
 * unmounted. It accepts only small raster bytes authorized by the parent;
 * SVG and remote URLs never enter this path.
 */
export class InlineImagePreviewSource {
  private currentUrl = '';

  constructor(
    private readonly objectUrls: ObjectUrlFactory = URL,
    private readonly blobFactory: BlobFactory = (parts, options) => new Blob(parts, options),
  ) {}

  replace(bytes: Uint8Array, mimeType: string): string {
    this.release();

    const normalizedMimeType = mimeType.trim().toLowerCase();
    if (!SAFE_INLINE_IMAGE_MIME_TYPES.includes(normalizedMimeType)) {
      throw new Error('This image type cannot be previewed safely.');
    }
    if (bytes.byteLength === 0 || bytes.byteLength > MAX_INLINE_IMAGE_BYTES) {
      throw new Error('This image is outside the inline preview size limit.');
    }

    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const blob = this.blobFactory([copy.buffer as ArrayBuffer], { type: normalizedMimeType });
    this.currentUrl = this.objectUrls.createObjectURL(blob);
    return this.currentUrl;
  }

  release(): void {
    if (!this.currentUrl) return;
    this.objectUrls.revokeObjectURL(this.currentUrl);
    this.currentUrl = '';
  }
}
