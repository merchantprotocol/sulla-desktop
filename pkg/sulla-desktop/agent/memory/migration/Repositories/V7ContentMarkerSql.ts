// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { V7ItemLabelMap, type V7ItemLabel } from '../V7ItemLabelMap';

/**
 * SQL for the label marker written in front of a migrated item's text (V7ItemLabelMap.contentMarkers, e.g.
 * "DON'T: "), shared by the @1/@2 renderers (fresh rendering) and v7-subject-memory@3 (correction of rows
 * rendered without it). A text that already starts with its own marker ("DON'T: ...") is not marked twice.
 */
export class V7ContentMarkerSql {
  constructor(private readonly labels: V7ItemLabelMap = new V7ItemLabelMap()) {}

  /** `CASE ... END || ` to put in front of `textSql`; '' when the map has no markers (the legacy rendering). */
  prefixFor(labelSql: string, textSql: string): string {
    const branches = this.labels.contentMarkers.map(label =>
      `WHEN ${ labelSql } = ${ this.literal(label) } AND NOT ${ this.alreadyMarked(label, textSql) } THEN ${ this.literal(this.labels.textMarkerOf(label)) }`);
    return branches.length === 0 ? '' : `CASE ${ branches.join(' ') } ELSE '' END || `;
  }

  /** Boolean SQL: the text already starts with "<label>:" (any case, optional spaces before the colon). */
  alreadyMarked(label: V7ItemLabel, textSql: string): string {
    return `(${ textSql } ~* ${ this.literal(`^${ label.replace(/[^A-Za-z0-9]/g, '.') }\\s*:`) })`;
  }

  private literal(value: string): string {
    return `'${ value.replace(/'/g, "''") }'`;
  }
}
