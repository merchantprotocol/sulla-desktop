// SPDX-License-Identifier: GPL-2.0-or-later
import type { SpreadsheetDocument } from '../../../../../shared/spreadsheet/SpreadsheetContracts';
import type { SheetDatabase, SheetDatabaseOpener } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

/**
 * Finds the Epic C database core by the contract it implements (SheetDatabaseOpener), so the
 * specs never depend on class or file names. No implementation modules means "not built yet"
 * and every core spec skips, the same way the Epic B codec specs did before the codecs landed.
 */
export class SheetDatabaseLocator {
  private found: SheetDatabaseOpener | null = null;

  constructor(private readonly modules: Record<string, Record<string, unknown>>) {}

  get built(): boolean {
    return Object.keys(this.modules).length > 0;
  }

  open(document: SpreadsheetDocument): SheetDatabase {
    return this.opener(document).open(document);
  }

  /** The opener itself, for wiring into the agent tools. */
  opener(probe?: SpreadsheetDocument): SheetDatabaseOpener {
    if (this.found) return this.found;
    const candidates = Object.values(this.modules).flatMap(exports => Object.values(exports))
      .map(value => this.instance(value))
      .filter((value): value is SheetDatabaseOpener => value !== null);

    for (const candidate of candidates) {
      if (!probe) {
        this.found = candidate;

        return candidate;
      }
      try {
        const database = candidate.open(probe) as Partial<SheetDatabase>;

        if (typeof database?.listRows === 'function' && typeof database.apply === 'function') {
          this.found = candidate;

          return candidate;
        }
      } catch {
        // Not the opener; keep looking.
      }
    }
    throw new Error('No exported SheetDatabaseOpener (constructible without arguments) under shared/spreadsheet/database');
  }

  private instance(value: unknown): SheetDatabaseOpener | null {
    if (value && typeof value === 'object' && typeof (value as SheetDatabaseOpener).open === 'function' && !('formats' in value)) {
      return value as SheetDatabaseOpener;
    }
    if (typeof value !== 'function' || typeof value.prototype?.open !== 'function') return null;
    try {
      const made = new (value as new () => SheetDatabaseOpener)();

      return 'formats' in (made as object) ? null : made;
    } catch {
      return null;
    }
  }
}
