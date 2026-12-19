// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type StructuredTableMode = 'stacked' | 'table';

/**
 * Progressively enhances markdown tables in chat replies:
 * - Prose-heavy multi-column tables default to an Editorial Ledger stacked layout.
 * - Compact metric/data tables stay scrollable semantic tables.
 * - Both include a per-table Stacked/Table toggle whose choice persists across re-renders.
 */
export class StructuredTableEnhancer {
  private readonly userModes = new Map<number, StructuredTableMode>();

  enhance(root: ParentNode): void {
    const tables = Array.from(root.querySelectorAll('table'));
    let enhancedIndex = 0;

    for (const table of tables) {
      if (table.closest('.sulla-tbl-scroll, .sulla-tbl-block')) continue;
      if (table.parentElement?.closest('table')) continue;

      const headers = this.headerLabels(table);
      const bodyRows = this.bodyRows(table);
      if (headers.length < 2 || bodyRows.length === 0) {
        this.wrapScrollOnly(table);
        continue;
      }

      const tableIndex = enhancedIndex++;
      const isProseHeavy = this.isProseHeavy(headers.length, bodyRows);
      const defaultMode: StructuredTableMode = isProseHeavy ? 'stacked' : 'table';
      const activeMode = this.userModes.get(tableIndex) ?? defaultMode;

      this.annotateTable(table, headers, bodyRows, isProseHeavy);
      this.wrapEnhancedTable(table, tableIndex, headers.length, bodyRows.length, activeMode);
    }
  }

  handleClick(event: Event): boolean {
    const button = (event.target as Element | null)?.closest<HTMLButtonElement>('button.sulla-tbl-btn[data-sulla-mode]');
    if (!button) return false;

    const mode = button.dataset.sullaMode;
    if (mode !== 'stacked' && mode !== 'table') return false;

    const block = button.closest<HTMLElement>('.sulla-tbl-block');
    if (!block) return false;

    const index = Number(block.dataset.sullaTblIndex);
    if (Number.isFinite(index)) this.userModes.set(index, mode);
    block.dataset.sullaTblMode = mode;

    const toggle = button.closest('.sulla-tbl-toggle');
    toggle?.querySelectorAll<HTMLButtonElement>('button.sulla-tbl-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.sullaMode === mode));
    });
    return true;
  }

  private headerLabels(table: HTMLTableElement): string[] {
    const headRow = table.tHead?.rows[0];
    if (!headRow) return [];
    return Array.from(headRow.cells).map(cell => cell.textContent?.trim() ?? '');
  }

  private bodyRows(table: HTMLTableElement): HTMLTableRowElement[] {
    const rows: HTMLTableRowElement[] = [];
    for (const body of Array.from(table.tBodies)) {
      for (const row of Array.from(body.rows)) rows.push(row);
    }
    return rows;
  }

  private isProseHeavy(columnCount: number, bodyRows: readonly HTMLTableRowElement[]): boolean {
    let maxCellLen = 0;
    let totalChars = 0;
    for (const row of bodyRows) {
      for (const cell of Array.from(row.cells)) {
        const len = cell.textContent?.trim().length ?? 0;
        if (len > maxCellLen) maxCellLen = len;
        totalChars += len;
      }
    }
    const avgRowChars = totalChars / bodyRows.length;
    return (columnCount >= 3 && (maxCellLen >= 75 || avgRowChars >= 140))
      || (columnCount >= 4 && avgRowChars >= 95);
  }

  private annotateTable(
    table: HTMLTableElement,
    headers: readonly string[],
    bodyRows: readonly HTMLTableRowElement[],
    isProseHeavy: boolean,
  ): void {
    table.style.setProperty('--sulla-tbl-cols', String(headers.length));
    table.classList.toggle('sulla-tbl-prose', isProseHeavy);

    for (const row of bodyRows) {
      const cells = Array.from(row.cells);
      cells.forEach((cell, colIndex) => {
        cell.setAttribute('data-col-label', headers[colIndex] ?? '');
        if (colIndex === 0) {
          cell.classList.add('sulla-tbl-lead');
          return;
        }
        const alreadyWrapped = cell.childElementCount === 1
          && cell.firstElementChild?.classList.contains('sulla-tbl-val');
        if (alreadyWrapped) return;

        const doc = table.ownerDocument;
        const valSpan = doc.createElement('span');
        valSpan.className = 'sulla-tbl-val';
        while (cell.firstChild) valSpan.appendChild(cell.firstChild);
        cell.appendChild(valSpan);
      });
    }
  }

  private wrapScrollOnly(table: HTMLTableElement): void {
    const parent = table.parentNode;
    if (!parent) return;
    const doc = table.ownerDocument;
    const scroll = doc.createElement('div');
    scroll.className = 'sulla-tbl-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Structured table');
    parent.insertBefore(scroll, table);
    scroll.appendChild(table);
  }

  private wrapEnhancedTable(
    table: HTMLTableElement,
    tableIndex: number,
    colCount: number,
    rowCount: number,
    activeMode: StructuredTableMode,
  ): void {
    const parent = table.parentNode;
    if (!parent) return;
    const doc = table.ownerDocument;

    const block = doc.createElement('div');
    block.className = 'sulla-tbl-block';
    block.dataset.sullaTblIndex = String(tableIndex);
    block.dataset.sullaTblMode = activeMode;

    const bar = doc.createElement('div');
    bar.className = 'sulla-tbl-bar';

    const meta = doc.createElement('span');
    meta.className = 'sulla-tbl-meta';
    meta.textContent = `${ rowCount } ${ rowCount === 1 ? 'row' : 'rows' } · ${ colCount } columns`;

    const toggle = doc.createElement('div');
    toggle.className = 'sulla-tbl-toggle';
    toggle.setAttribute('role', 'group');
    toggle.setAttribute('aria-label', 'Table layout');

    const modes: readonly { id: StructuredTableMode; label: string }[] = activeMode === 'stacked'
      ? [{ id: 'stacked', label: 'Stacked' }, { id: 'table', label: 'Table' }]
      : [{ id: 'table', label: 'Table' }, { id: 'stacked', label: 'Stacked' }];

    for (const option of modes) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'sulla-tbl-btn';
      btn.dataset.sullaMode = option.id;
      btn.setAttribute('aria-pressed', String(option.id === activeMode));
      btn.textContent = option.label;
      toggle.appendChild(btn);
    }

    bar.appendChild(meta);
    bar.appendChild(toggle);

    const scroll = doc.createElement('div');
    scroll.className = 'sulla-tbl-scroll';
    scroll.tabIndex = 0;
    scroll.setAttribute('role', 'region');
    scroll.setAttribute('aria-label', 'Structured table');

    parent.insertBefore(block, table);
    scroll.appendChild(table);
    block.appendChild(bar);
    block.appendChild(scroll);
  }
}
