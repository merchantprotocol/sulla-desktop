// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BoundedJsonOutput, type FieldSlice, type TruncatedField } from '../Formatters/BoundedJsonOutput';
import type { TranscriptReadInput, TranscriptReadRow, TranscriptReadService } from './TranscriptReadService';

export interface BoundedTranscriptReadInput extends TranscriptReadInput {
  /** Response byte budget (default 256 KiB, clamped to 16–768 KiB). */
  maxBytes?: number;
  /** Read one stored row's field in byte windows instead of a page; a positive decimal string or safe integer. */
  rowId?: string | number;
  /** JSON Pointer within the row, e.g. `/rawLine` (default) or `/rawEvent/message/content/0/text`. */
  fieldPath?: string;
  fieldOffset?: number;
}

export interface BoundedTranscriptPage {
  rows: TranscriptReadRow[];
  /** Cursor for the next page (pass as afterId); unchanged meaning from the unbounded reader. */
  nextAfterId: string | null;
  done: boolean;
  hasMore: boolean;
  nextCursor: string | null;
  maxBytes: number;
  truncatedFields?: TruncatedField[];
  truncatedFieldCount?: number;
}

export type BoundedTranscriptFieldRead = FieldSlice & { rowId: string; maxBytes: number };

/**
 * Pages transcript rows under a byte budget so a read can never exceed the relay's 1 MiB
 * per-result cap. `limit` still caps the row count; the budget may end a page earlier.
 * A row too large on its own is returned with shortened fields that name how to read them in full.
 */
export class BoundedTranscriptReadService {
  /** Room for the page's own metadata (cursors, truncation list). */
  private static readonly PAGE_RESERVE_BYTES = 8 * 1024;

  constructor(
    private readonly transcripts: TranscriptReadService,
    private readonly output: BoundedJsonOutput = new BoundedJsonOutput(),
  ) {}

  async read(input: BoundedTranscriptReadInput): Promise<BoundedTranscriptPage | BoundedTranscriptFieldRead> {
    const maxBytes = this.output.budget(input.maxBytes);
    if (input.rowId !== undefined || input.fieldPath !== undefined) return this.readField(input, maxBytes);

    const page = await this.transcripts.read(input);
    const source = this.sourceArgs(input);
    const packed = this.output.pack(
      page.rows,
      maxBytes - BoundedTranscriptReadService.PAGE_RESERVE_BYTES,
      (index, path) => `read in full with read_transcript ${ JSON.stringify({ ...source, rowId: page.rows[index].id, fieldPath: path }) }`,
      index => `/rows/${ index }`,
    );
    const done = page.done && packed.count === page.rows.length;
    const nextAfterId = packed.count > 0 ? page.rows[packed.count - 1].id : page.nextAfterId;
    return this.output.attachSummary({
      rows: packed.items,
      nextAfterId,
      done,
      hasMore: !done,
      nextCursor: done ? null : nextAfterId,
      maxBytes,
    }, packed.truncated, maxBytes);
  }

  private async readField(input: BoundedTranscriptReadInput, maxBytes: number): Promise<BoundedTranscriptFieldRead> {
    const raw = this.rawRowId(input.rowId);
    if (!/^\d+$/.test(raw) || BigInt(raw) < BigInt(1)) throw new Error('rowId must be a positive transcript row id; fieldPath reads one row\'s field.');
    const rowId = BigInt(raw).toString();
    const page = await this.transcripts.read({ ...input, afterId: (BigInt(rowId) - BigInt(1)).toString(), limit: 1 });
    const row = page.rows[0];
    if (!row || row.id !== rowId) throw new Error(`Row ${ rowId } is not in this transcript.`);
    return { rowId, maxBytes, ...this.output.slice(row, input.fieldPath ?? '/rawLine', input.fieldOffset, maxBytes) };
  }

  /** Models may send the row id as a number: accept positive safe integers as well as decimal strings. */
  private rawRowId(rowId: unknown): string {
    if (typeof rowId === 'number') return Number.isSafeInteger(rowId) && rowId > 0 ? String(rowId) : '';
    return typeof rowId === 'string' ? rowId.trim() : '';
  }

  /** The lookup keys the caller used, echoed into fetch hints. */
  private sourceArgs(input: TranscriptReadInput): Record<string, unknown> {
    const threadId = typeof input.threadId === 'string' ? input.threadId.trim() : '';
    if (threadId) return { threadId };
    return { jobId: String(input.jobId ?? '').trim(), taskIndex: input.taskIndex === undefined ? 0 : Number(input.taskIndex) };
  }
}
