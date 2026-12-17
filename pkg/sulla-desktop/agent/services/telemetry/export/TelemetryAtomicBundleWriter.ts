// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import {
  access,
  link,
  lstat,
  open,
  realpath,
  stat,
  unlink,
  type FileHandle,
} from 'node:fs/promises';
import path from 'node:path';

import type {
  ResolvedExportPath,
  TelemetryExportErrorCode,
  TelemetryExportFileHandle,
  TelemetryExportFileStat,
  TelemetryExportFileSystem,
  TelemetryExportResult,
} from './TelemetryExportTypes';

/** Result returned on a successful exclusive atomic bundle write. */
export interface TelemetryAtomicWriteReceipt {
  readonly outputPath: string;
  readonly bytesWritten: number;
}

/** Pure Node.js wrapper over `FileHandle` implementing `TelemetryExportFileHandle`. */
class NodeTelemetryExportFileHandle implements TelemetryExportFileHandle {
  constructor(private readonly handle: FileHandle) {}

  async writeAll(content: string | Uint8Array): Promise<number> {
    const buffer = typeof content === 'string'
      ? Buffer.from(content, 'utf8')
      : Buffer.from(content.buffer, content.byteOffset, content.byteLength);

    let offset = 0;
    while (offset < buffer.byteLength) {
      const { bytesWritten } = await this.handle.write(buffer, offset, buffer.byteLength - offset);
      if (bytesWritten <= 0) {
        throw new Error('Short write (0 bytes) while writing telemetry export bundle.');
      }
      offset += bytesWritten;
    }
    return offset;
  }

  async datasync(): Promise<void> {
    await this.handle.datasync();
  }

  async close(): Promise<void> {
    await this.handle.close();
  }
}

/** Pure Node.js filesystem implementation of `TelemetryExportFileSystem`. */
export class NodeTelemetryExportFileSystem implements TelemetryExportFileSystem {
  async stat(targetPath: string): Promise<TelemetryExportFileStat> {
    const info = await stat(targetPath);
    return {
      isDirectory:    info.isDirectory(),
      isFile:         info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
    };
  }

  async lstat(targetPath: string): Promise<TelemetryExportFileStat> {
    const info = await lstat(targetPath);
    return {
      isDirectory:    info.isDirectory(),
      isFile:         info.isFile(),
      isSymbolicLink: info.isSymbolicLink(),
    };
  }

  realpath(targetPath: string): Promise<string> {
    return realpath(targetPath);
  }

  accessWritable(targetPath: string): Promise<void> {
    return access(targetPath, fsConstants.W_OK);
  }

  async openExclusive(targetPath: string, mode: number): Promise<TelemetryExportFileHandle> {
    const noFollow = typeof fsConstants.O_NOFOLLOW === 'number' ? fsConstants.O_NOFOLLOW : 0;
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | noFollow;
    const handle = await open(targetPath, flags, mode);
    return new NodeTelemetryExportFileHandle(handle);
  }

  link(existingPath: string, newPath: string): Promise<void> {
    return link(existingPath, newPath);
  }

  unlink(targetPath: string): Promise<void> {
    return unlink(targetPath);
  }
}

/**
 * Atomic, race-free, no-overwrite bundle writer.
 *
 * Stages into a sibling `.sulla-telemetry-export-<uuid>.tmp` file created with
 * `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` (mode `0o600`), flushes with
 * `datasync()`, publishes via kernel-atomic `link(tempPath, realTarget)` (which
 * refuses to overwrite with `EEXIST`, unlike `rename()`), and always unlinks the
 * temp file in `finally`.
 *
 * Falls back to direct `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` ONLY when the
 * underlying filesystem rejects hard links with `ENOSYS`, `EOPNOTSUPP`, or `EXDEV`.
 */
export class TelemetryAtomicBundleWriter {
  private static readonly FILE_MODE = 0o600;
  private static readonly TEMP_PREFIX = '.sulla-telemetry-export-';
  private static readonly TEMP_SUFFIX = '.tmp';
  private static readonly LINK_FALLBACK_CODES: ReadonlySet<string> = new Set([
    'ENOSYS',
    'EOPNOTSUPP',
    'EXDEV',
  ]);

  constructor(
    private readonly fs: TelemetryExportFileSystem = new NodeTelemetryExportFileSystem(),
    private readonly idGenerator: () => string = () => randomUUID(),
  ) {}

  /**
   * Exclusively writes a pre-validated UTF-8 payload (single string or chunked
   * NDJSON lines) to `target.realTarget` with zero clobber risk and zero
   * leftover staging files.
   */
  async writeExclusive(
    target: ResolvedExportPath,
    payload: string | readonly string[],
  ): Promise<TelemetryExportResult<TelemetryAtomicWriteReceipt>> {
    const tempPath = path.join(
      target.realParentDir,
      `${ TelemetryAtomicBundleWriter.TEMP_PREFIX }${ this.idGenerator() }${ TelemetryAtomicBundleWriter.TEMP_SUFFIX }`,
    );

    let handle: TelemetryExportFileHandle | null = null;
    let tempCreated = false;
    let bytesWritten = 0;

    try {
      try {
        handle = await this.fs.openExclusive(tempPath, TelemetryAtomicBundleWriter.FILE_MODE);
        tempCreated = true;
      } catch (err) {
        return this.mapFsError(err, 'staging temporary export file');
      }

      try {
        bytesWritten = await this.writePayload(handle, payload);
        await handle.datasync();
        await handle.close();
        handle = null;
      } catch (err) {
        return this.mapFsError(err, 'writing staged telemetry bundle');
      }

      try {
        await this.fs.link(tempPath, target.realTarget);
        return {
          ok:   true,
          data: {
            outputPath: target.realTarget,
            bytesWritten,
          },
        };
      } catch (err) {
        const code = this.extractErrnoCode(err);
        if (code !== null && TelemetryAtomicBundleWriter.LINK_FALLBACK_CODES.has(code)) {
          await this.safeUnlink(tempPath);
          tempCreated = false;
          return await this.writeDirectExclusiveFallback(target.realTarget, payload);
        }
        return this.mapFsError(err, 'publishing telemetry bundle');
      }
    } finally {
      if (handle !== null) {
        await this.safeClose(handle);
      }
      if (tempCreated) {
        await this.safeUnlink(tempPath);
      }
    }
  }

  /**
   * Direct `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW` fallback used ONLY when
   * `link()` fails with `ENOSYS`, `EOPNOTSUPP`, or `EXDEV`. Unlinks `realTarget`
   * ONLY if this call exclusively created the fd and writing failed afterward.
   */
  private async writeDirectExclusiveFallback(
    realTarget: string,
    payload: string | readonly string[],
  ): Promise<TelemetryExportResult<TelemetryAtomicWriteReceipt>> {
    let handle: TelemetryExportFileHandle | null = null;
    let createdTarget = false;

    try {
      try {
        handle = await this.fs.openExclusive(realTarget, TelemetryAtomicBundleWriter.FILE_MODE);
        createdTarget = true;
      } catch (err) {
        return this.mapFsError(err, 'creating telemetry bundle');
      }

      const bytesWritten = await this.writePayload(handle, payload);
      await handle.datasync();
      await handle.close();
      handle = null;

      return {
        ok:   true,
        data: {
          outputPath: realTarget,
          bytesWritten,
        },
      };
    } catch (err) {
      if (handle !== null) {
        await this.safeClose(handle);
        handle = null;
      }
      if (createdTarget) {
        await this.safeUnlink(realTarget);
      }
      return this.mapFsError(err, 'writing telemetry bundle');
    }
  }

  private async writePayload(
    handle: TelemetryExportFileHandle,
    payload: string | readonly string[],
  ): Promise<number> {
    if (typeof payload === 'string') {
      return handle.writeAll(payload);
    }

    let total = 0;
    for (const chunk of payload) {
      if (chunk.length === 0) continue;
      total += await handle.writeAll(chunk);
    }
    return total;
  }

  private async safeClose(handle: TelemetryExportFileHandle): Promise<void> {
    try {
      await handle.close();
    } catch {
      // Best-effort cleanup; original error or success takes precedence.
    }
  }

  private async safeUnlink(targetPath: string): Promise<void> {
    try {
      await this.fs.unlink(targetPath);
    } catch {
      // Best-effort cleanup; ignore ENOENT or secondary unlink errors.
    }
  }

  private mapFsError(err: unknown, stage: string): TelemetryExportResult<never> {
    const code = this.extractErrnoCode(err);

    if (code === 'EEXIST') {
      return this.fail(
        'EXPORT_FILE_EXISTS',
        'Export destination already exists; refusing to overwrite.',
        'outputPath',
      );
    }
    if (code === 'ELOOP') {
      return this.fail(
        'EXPORT_SYMLINK_FORBIDDEN',
        'Export destination must not be a symlink.',
        'outputPath',
      );
    }
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return this.fail(
        'EXPORT_DIR_NOT_FOUND',
        `Export destination directory does not exist while ${ stage }.`,
        'outputPath',
      );
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return this.fail(
        'EXPORT_DIR_NOT_WRITABLE',
        `Export destination directory is not writable while ${ stage }.`,
        'outputPath',
      );
    }

    return this.fail(
      'EXPORT_WRITE_FAILED',
      `Failed while ${ stage }${ code ? ` (${ code })` : '' }.`,
      'outputPath',
    );
  }

  private extractErrnoCode(err: unknown): string | null {
    if (!err || typeof err !== 'object') return null;
    const code = (err as { code?: unknown }).code;
    return typeof code === 'string' && code.length > 0 ? code : null;
  }

  private fail(
    code: TelemetryExportErrorCode,
    message: string,
    field: string | null,
  ): TelemetryExportResult<never> {
    return { ok: false, error: { code, message, field } };
  }
}
