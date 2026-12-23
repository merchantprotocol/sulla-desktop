// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesCallerContext } from '../files/containerClient';
import { GoalsRecordFactory } from './GoalsRecord';
import { GoalsRecordFilesClient } from './GoalsRecordFilesClient';
import { GoalsRecordValidator } from './GoalsRecordValidator';

import type { GoalsRecord } from './GoalsRecord';
import type { GoalsRecordFileSnapshot, GoalsRecordFilesPort } from './GoalsRecordFilesClient';

export type GoalsRecordReadResult =
  | { status: 'available' | 'missing'; record: GoalsRecord; snapshot: GoalsRecordFileSnapshot | null }
  | { status: 'unavailable'; reason: string };

export interface GoalsRecordRepositoryOptions {
  files?: GoalsRecordFilesPort;
  validator?: GoalsRecordValidator;
  logger?: Pick<Console, 'warn'>;
  readTimeoutMs?: number;
  maxWriteRetries?: number;
  now?: () => Date;
}

export class GoalsRecordUnavailableError extends Error {}
export class GoalsWriteConflictError extends Error {}

/** Version-aware repository; every conflict reloads and re-applies the operation. */
export class GoalsRecordRepository {
  static readonly DEFAULT_READ_TIMEOUT_MS = 5_000;
  static readonly DEFAULT_MAX_WRITE_RETRIES = 4;
  private readonly files: GoalsRecordFilesPort;
  private readonly validator: GoalsRecordValidator;
  private readonly logger: Pick<Console, 'warn'>;
  private readonly readTimeoutMs: number;
  private readonly maxWriteRetries: number;
  private readonly now: () => Date;

  constructor(options: GoalsRecordRepositoryOptions = {}) {
    this.files = options.files ?? new GoalsRecordFilesClient();
    this.logger = options.logger ?? console;
    this.validator = options.validator ?? new GoalsRecordValidator(this.logger);
    this.readTimeoutMs = this.positiveInteger(options.readTimeoutMs, GoalsRecordRepository.DEFAULT_READ_TIMEOUT_MS);
    this.maxWriteRetries = this.positiveInteger(options.maxWriteRetries, GoalsRecordRepository.DEFAULT_MAX_WRITE_RETRIES);
    this.now = options.now ?? (() => new Date());
  }

  async read(options: { callerContext?: FilesCallerContext; timeoutMs?: number } = {}): Promise<GoalsRecordReadResult> {
    const timeoutMs = this.positiveInteger(options.timeoutMs, this.readTimeoutMs);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        reject(new Error('Goals read timed out'));
      }, timeoutMs);
      timer.unref?.();
    });
    try {
      const snapshot = await Promise.race([this.files.read(options.callerContext ?? {}, controller.signal), timeout]);
      if (!snapshot) return { status: 'missing', record: GoalsRecordFactory.empty(this.now().toISOString()), snapshot: null };
      const validation = this.validator.validateJson(snapshot.content);
      if (!validation.ok || !validation.record) {
        return { status: 'unavailable', reason: validation.reason ?? 'invalid record', };
      }
      return { status: 'available', record: validation.record, snapshot };
    } catch (error) {
      const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
      const message = error instanceof Error ? error.message : '';
      const reason = timedOut || controller.signal.aborted || /timed out|timeout/i.test(message)
        ? 'timeout'
        : status === 403 ? 'access denied'
          : status === 423 || status === 503 || /unreachable/i.test(message) ? 'Files unreachable'
            : 'Files read failed';
      this.logger.warn(`[GoalsRecord] read unavailable (${ reason })`);
      return { status: 'unavailable', reason };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  async update<T>(operation: (record: GoalsRecord) => T, callerContext: FilesCallerContext = {}): Promise<T> {
    for (let attempt = 0; attempt < this.maxWriteRetries; attempt++) {
      const loaded = await this.read({ callerContext });
      if (loaded.status === 'unavailable') throw new GoalsRecordUnavailableError(`Goals record unavailable: ${ loaded.reason }`);
      const working = JSON.parse(JSON.stringify(loaded.record)) as GoalsRecord;
      const result = operation(working);
      if (JSON.stringify(working) === JSON.stringify(loaded.record)) return result;
      try {
        await this.files.write(JSON.stringify(working, null, 2), loaded.snapshot, callerContext);
        return result;
      } catch (error) {
        if (!this.isVersionConflict(error)) throw error;
        if (attempt + 1 >= this.maxWriteRetries) throw new GoalsWriteConflictError('Goals record changed during every bounded save attempt');
        this.logger.warn(`[GoalsRecord] version conflict; reloading and re-applying (attempt ${ attempt + 1 })`);
      }
    }
    throw new GoalsWriteConflictError('Goals record could not be saved');
  }

  private isVersionConflict(error: unknown): boolean {
    const status = error && typeof error === 'object' ? (error as { status?: unknown }).status : undefined;
    const message = error instanceof Error ? error.message : String(error);
    return status === 409 || message.startsWith('file version conflict; current version is ');
  }

  private positiveInteger(value: unknown, fallback: number): number {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : fallback;
  }
}
