// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Agent-controlled text (manifest versions, file names, titles) reaches the
 * approval card title and the [Human decision] message the requester reads.
 * Keep it to one short line so it can never impersonate a decision.
 */
export class PublishApprovalLabels {
  static readonly DRAFT = 'draft';
  private static readonly VERSION = /^[\w.+-]{1,32}$/;
  private static readonly ITEM_NAME_MAX = 80;
  private static readonly TITLE_MAX = 160;
  private static readonly MESSAGE_MAX = 300;

  /** A version label such as v1.3, or null when it is not a plain version token. */
  version(value: unknown): string | null {
    return typeof value === 'string' && PublishApprovalLabels.VERSION.test(value) ? value : null;
  }

  draftVersion(value: unknown): string {
    return this.version(value) ?? PublishApprovalLabels.DRAFT;
  }

  itemName(value: string): string {
    const singleLine = String(value ?? '')
      .replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    // Labels can contain URLs; dropping the whole query avoids encoded or newly named secrets.
    const safeText = singleLine
      .replace(/<[^>]*(?:>|$)/g, ' ')
      .replace(/\?(?=[^#\s]*=)[^#\s]*/g, '');
    return this.line(safeText, PublishApprovalLabels.ITEM_NAME_MAX);
  }

  title(value: string): string {
    return this.line(value, PublishApprovalLabels.TITLE_MAX);
  }

  message(value: string): string {
    return this.line(value, PublishApprovalLabels.MESSAGE_MAX);
  }

  private line(value: string, max: number): string {
    const single = String(value ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ').replace(/\s+/g, ' ').trim();
    return single.length > max ? `${ single.slice(0, max - 1).trimEnd() }…` : single;
  }
}
