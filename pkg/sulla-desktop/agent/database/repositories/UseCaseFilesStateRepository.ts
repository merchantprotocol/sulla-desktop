// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface UseCaseFilesStateSqlClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
}

export interface UseCaseFilesMarker {
  initial_export_completed_at: string | null;
}

/** Owns durable scan and legacy-export state for the Files projection. */
export class UseCaseFilesStateRepository {
  constructor(private readonly db: UseCaseFilesStateSqlClient) {}

  readMarker(): Promise<UseCaseFilesMarker | null> {
    return this.db.queryOne<UseCaseFilesMarker>(
      'SELECT initial_export_completed_at FROM use_case_files_state WHERE singleton=TRUE',
    );
  }

  async recordInitialExportCompleted(): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET initial_export_completed_at=NOW(),last_error=NULL WHERE singleton=TRUE');
  }

  async recordScanSuccess(): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET last_scan_at=NOW(),last_error=NULL WHERE singleton=TRUE');
  }

  async recordScanError(message: string): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET last_error=$1 WHERE singleton=TRUE', [message]);
  }
}
