// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface UseCaseFilesStateSqlClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = any>(sql: string, params?: unknown[]): Promise<T | null>;
  getClient(): Promise<UseCaseFilesStateLockClient>;
}

export interface UseCaseFilesStateLockClient {
  query<T = any>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>;
  release(error?: Error): void;
}

export interface UseCaseFilesMarker {
  initial_export_completed_at: string | null;
}

/** Owns durable scan and legacy-export state for the Files projection. */
export class UseCaseFilesStateRepository {
  private static readonly LOCK_SQL = `hashtext('sulla-use-case-files'), hashtext('migration-scan')`;

  constructor(private readonly db: UseCaseFilesStateSqlClient) {}

  /** Run one scan while holding a session advisory lock across Files I/O and DB projection. */
  async withMigrationScanLock(work: () => Promise<void>): Promise<boolean> {
    const client = await this.db.getClient();
    if (process.env.SULLA_DATABASE_POOL_MAX === '2') console.warn(`[pool-diag] use-case-lock-checkout pid=${ (client as UseCaseFilesStateLockClient & { processID?:number }).processID ?? '-' }`);
    let acquired = false;
    let operationError: unknown;
    let unlockError: unknown;

    try {
      const { rows: [lock] } = await client.query<{ locked: boolean }>(
        `SELECT pg_catalog.pg_try_advisory_lock(${ UseCaseFilesStateRepository.LOCK_SQL }) AS locked`,
      );
      acquired = lock?.locked === true;
      if (!acquired) return false;
      await work();
    } catch (error) {
      operationError = error;
    } finally {
      if (acquired) {
        try {
          await client.query(`SELECT pg_catalog.pg_advisory_unlock(${ UseCaseFilesStateRepository.LOCK_SQL }) AS unlocked`);
        } catch (error) {
          unlockError = error;
        }
      }
      // A package/projection error does not poison the lock session. Destroy it only when lock
      // acquisition or release itself was uncertain, so ordinary retries do not drain the pool.
      const releaseError = unlockError ?? (acquired ? undefined : operationError);
      if (process.env.SULLA_DATABASE_POOL_MAX === '2') console.warn(`[pool-diag] use-case-lock-release pid=${ (client as UseCaseFilesStateLockClient & { processID?:number }).processID ?? '-' } acquired=${ acquired } operationError=${ operationError instanceof Error ? operationError.message : '-' } unlockError=${ unlockError instanceof Error ? unlockError.message : '-' }`);
      client.release(releaseError instanceof Error ? releaseError : undefined);
    }

    if (operationError) throw operationError;
    if (unlockError) throw unlockError;
    return acquired;
  }

  readMarker(): Promise<UseCaseFilesMarker | null> {
    return this.db.queryOne<UseCaseFilesMarker>(
      'SELECT initial_export_completed_at FROM use_case_files_state WHERE singleton=TRUE',
    );
  }

  async recordInitialExportCompleted(): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET initial_export_completed_at=COALESCE(initial_export_completed_at,NOW()),last_error=NULL WHERE singleton=TRUE');
  }

  async recordScanSuccess(): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET last_scan_at=NOW(),last_error=NULL WHERE singleton=TRUE');
  }

  async recordScanError(message: string): Promise<void> {
    await this.db.query('UPDATE use_case_files_state SET last_error=$1 WHERE singleton=TRUE', [message]);
  }
}
