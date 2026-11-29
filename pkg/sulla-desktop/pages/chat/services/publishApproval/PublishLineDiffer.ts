// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type PublishDiffMark = ' ' | '+' | '-';

export interface PublishDiffRow {
  mark: PublishDiffMark;
  /** Line number in the published version; undefined for added lines. */
  oldNumber?: number;
  /** Line number in the draft; undefined for removed lines. */
  newNumber?: number;
  text: string;
}

export interface PublishLineDiff {
  rows: PublishDiffRow[];
  added: number;
  removed: number;
}

export type PublishDiffSegment =
  | { type: 'row'; row: PublishDiffRow }
  | { type: 'gap'; rows: PublishDiffRow[] };

/**
 * Line diff between the published version and the draft. Common prefix and suffix are trimmed first,
 * then the middle is compared with an LCS table bounded by `maxCells`; beyond that the middle is shown
 * as one removed block and one added block, so a huge file can never freeze the renderer.
 */
export class PublishLineDiffer {
  constructor(private readonly maxCells = 4_000_000) {}

  diff(published: string, draft: string): PublishLineDiff {
    const a = this.lines(published);
    const b = this.lines(draft);
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let endA = a.length;
    let endB = b.length;
    while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

    const rows: PublishDiffRow[] = [];
    for (let i = 0; i < start; i++) rows.push({ mark: ' ', oldNumber: i + 1, newNumber: i + 1, text: a[i] });
    // Appended one by one: spreading a huge array into push() exceeds the engine's argument limit.
    for (const row of this.middle(a, b, start, endA, endB)) rows.push(row);
    for (let i = endA, j = endB; i < a.length; i++, j++) rows.push({ mark: ' ', oldNumber: i + 1, newNumber: j + 1, text: a[i] });

    let added = 0;
    let removed = 0;
    for (const row of rows) {
      if (row.mark === '+') added++;
      else if (row.mark === '-') removed++;
    }
    return { rows, added, removed };
  }

  private middle(a: string[], b: string[], start: number, endA: number, endB: number): PublishDiffRow[] {
    const n = endA - start;
    const m = endB - start;
    const rows: PublishDiffRow[] = [];
    if (n === 0 || m === 0 || n * m > this.maxCells) {
      for (let i = start; i < endA; i++) rows.push({ mark: '-', oldNumber: i + 1, text: a[i] });
      for (let j = start; j < endB; j++) rows.push({ mark: '+', newNumber: j + 1, text: b[j] });
      return rows;
    }
    const width = m + 1;
    const table = new Uint32Array((n + 1) * width);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        table[i * width + j] = a[start + i] === b[start + j]
          ? table[(i + 1) * width + j + 1] + 1
          : Math.max(table[(i + 1) * width + j], table[i * width + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        rows.push({ mark: ' ', oldNumber: start + i + 1, newNumber: start + j + 1, text: a[start + i] });
        i++; j++;
      } else if (table[(i + 1) * width + j] >= table[i * width + j + 1]) {
        rows.push({ mark: '-', oldNumber: start + i + 1, text: a[start + i] });
        i++;
      } else {
        rows.push({ mark: '+', newNumber: start + j + 1, text: b[start + j] });
        j++;
      }
    }
    for (; i < n; i++) rows.push({ mark: '-', oldNumber: start + i + 1, text: a[start + i] });
    for (; j < m; j++) rows.push({ mark: '+', newNumber: start + j + 1, text: b[start + j] });
    return rows;
  }

  private lines(text: string): string[] {
    return text.replace(/\r\n?/g, '\n').replace(/\n$/, '').split('\n');
  }
}

/** Folds unchanged runs into expandable gaps, keeping `context` lines around every change. */
export class PublishDiffFolder {
  constructor(private readonly context = 2, private readonly minimumGap = 3) {}

  fold(rows: readonly PublishDiffRow[]): PublishDiffSegment[] {
    const keep = rows.map(() => false);
    rows.forEach((row, index) => {
      if (row.mark === ' ') return;
      for (let k = Math.max(0, index - this.context); k <= Math.min(rows.length - 1, index + this.context); k++) keep[k] = true;
    });
    const segments: PublishDiffSegment[] = [];
    let index = 0;
    while (index < rows.length) {
      if (keep[index]) { segments.push({ type: 'row', row: rows[index] }); index++; continue; }
      const from = index;
      while (index < rows.length && !keep[index]) index++;
      const hidden = rows.slice(from, index);
      if (hidden.length < this.minimumGap) hidden.forEach(row => segments.push({ type: 'row', row }));
      else segments.push({ type: 'gap', rows: hidden });
    }
    return segments;
  }

  /** Keeps the first `maxRows` rendered rows (a folded gap counts as one) and counts what was left out. */
  cap(segments: readonly PublishDiffSegment[], maxRows: number): { segments: PublishDiffSegment[]; moreRows: number; moreChanges: number } {
    if (segments.length <= maxRows) return { segments: [...segments], moreRows: 0, moreChanges: 0 };
    let moreRows = 0;
    let moreChanges = 0;
    for (let index = maxRows; index < segments.length; index++) {
      const segment = segments[index];
      if (segment.type === 'gap') { moreRows += segment.rows.length; continue; }
      moreRows++;
      if (segment.row.mark !== ' ') moreChanges++;
    }
    return { segments: segments.slice(0, maxRows), moreRows, moreChanges };
  }
}
