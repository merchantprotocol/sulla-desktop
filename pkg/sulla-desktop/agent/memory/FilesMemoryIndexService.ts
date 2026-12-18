// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { constants as fsConstants, promises as fsp, type Stats } from 'node:fs';
import path from 'node:path';

import { sullaFilesPathsService } from '../../utils/sullaFilesPaths';

export interface FilesMemoryIndexPort {
  readIndex(): Promise<string | null>;
}

export interface FilesMemoryIndexFileHandle {
  read(buffer: Buffer, offset: number, length: number, position: number | null): Promise<{ bytesRead: number }>;
  stat(): Promise<Pick<Stats, 'isFile' | 'dev' | 'ino'>>;
  close(): Promise<void>;
}

export interface FilesMemoryIndexFs {
  realpath(targetPath: string): Promise<string>;
  lstat(targetPath: string): Promise<Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'dev' | 'ino'>>;
  open(targetPath: string, flags: number): Promise<FilesMemoryIndexFileHandle>;
  constants?: {
    O_RDONLY?: number;
    O_NOFOLLOW?: number;
    O_NONBLOCK?: number;
  };
}

export interface FilesMemoryIndexLogger {
  warn(message: string): void;
}

export interface FilesMemoryIndexServiceOptions {
  resolveRoot?: () => string;
  fs?: FilesMemoryIndexFs;
  timeoutMs?: number;
  maxLines?: number;
  maxBytes?: number;
  logger?: FilesMemoryIndexLogger;
  platform?: NodeJS.Platform;
}

interface ReadAttemptState {
  timedOut: boolean;
}

/**
 * Safely reads and caps `Memory/MEMORY.md` from the active Sulla Files root
 * for per-turn prompt injection. Always read-only, symlink/FIFO/TOCTOU-hardened,
 * UTF-8 boundary-safe, and bounded by both line and byte caps.
 */
export class FilesMemoryIndexService implements FilesMemoryIndexPort {
  static readonly DEFAULT_TIMEOUT_MS = 500;
  static readonly DEFAULT_MAX_LINES = 200;
  static readonly DEFAULT_MAX_BYTES = 8_192;
  static readonly READ_OVERHEAD_BYTES = 512;
  static readonly SOURCE_HEADER = 'Source: /mnt/sulla-files/Memory/MEMORY.md';
  static readonly TRUNCATION_NOTICE =
    '[Truncated: Memory/MEMORY.md exceeded the 200-line / 8 KB limit. Prune stale entries or move details into linked topic files under Memory/.]';

  private static readonly PROTECTED_SEGMENTS: ReadonlySet<string> = new Set([
    'wallet',
    'wallets',
    'crypto-wallet',
    'vault',
    'vaults',
    'private-files-quarantine',
  ]);

  private static readonly MISSING_PATH_CODES: ReadonlySet<string> = new Set([
    'ENOENT',
    'ENOTDIR',
  ]);

  private static readonly INDEX_TAG_RE = /<(\/?file_memory_index\b)/gi;

  private readonly resolveRoot: () => string;
  private readonly fs: FilesMemoryIndexFs;
  private readonly timeoutMs: number;
  private readonly maxLines: number;
  private readonly maxBytes: number;
  private readonly logger: FilesMemoryIndexLogger;
  private readonly platform: NodeJS.Platform;

  constructor(options: FilesMemoryIndexServiceOptions = {}) {
    this.resolveRoot = options.resolveRoot ?? (() => sullaFilesPathsService.resolveUserRoot().activePath);
    this.fs = options.fs ?? FilesMemoryIndexService.createDefaultFs();
    this.timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : FilesMemoryIndexService.DEFAULT_TIMEOUT_MS;
    this.maxLines = typeof options.maxLines === 'number' && Number.isFinite(options.maxLines) && options.maxLines > 0
      ? Math.floor(options.maxLines)
      : FilesMemoryIndexService.DEFAULT_MAX_LINES;
    this.maxBytes = typeof options.maxBytes === 'number' && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : FilesMemoryIndexService.DEFAULT_MAX_BYTES;
    this.logger = options.logger ?? console;
    this.platform = options.platform ?? process.platform;
  }

  async readIndex(): Promise<string | null> {
    const attempt: ReadAttemptState = { timedOut: false };
    let timer: ReturnType<typeof setTimeout> | undefined;

    const workPromise = this.readIndexInternal(attempt).catch((error) => {
      if (!attempt.timedOut) {
        this.warn(`Unexpected error reading Memory/MEMORY.md (${ FilesMemoryIndexService.errorCode(error) }).`);
      }
      return null;
    });

    const timeoutPromise = new Promise<null>((resolve) => {
      timer = setTimeout(() => {
        attempt.timedOut = true;
        this.warn(`Timed out reading Memory/MEMORY.md after ${ this.timeoutMs }ms.`);
        resolve(null);
      }, this.timeoutMs);
      timer.unref?.();
    });

    try {
      return await Promise.race([workPromise, timeoutPromise]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async readIndexInternal(attempt: ReadAttemptState): Promise<string | null> {
    let rawRoot: string;
    try {
      rawRoot = this.resolveRoot();
    } catch (error) {
      if (attempt.timedOut) return null;
      this.warn(`Failed to resolve Sulla Files root: ${ FilesMemoryIndexService.describeError(error) }`);
      return null;
    }

    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      if (!attempt.timedOut) this.warn('Resolved Sulla Files root was empty.');
      return null;
    }

    if (this.isProtectedPath(rawRoot)) {
      if (!attempt.timedOut) this.warn('Refused protected Sulla Files root path.');
      return null;
    }

    let realRoot: string;
    try {
      realRoot = await this.fs.realpath(rawRoot);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to resolve realpath for Sulla Files root (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;

    if (this.isProtectedPath(realRoot)) {
      this.warn('Refused protected resolved Sulla Files root path.');
      return null;
    }

    let rootStat: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'dev' | 'ino'>;
    try {
      rootStat = await this.fs.lstat(realRoot);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to stat Sulla Files root (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;
    if (!rootStat.isDirectory()) return null;

    const memoryDir = path.join(realRoot, 'Memory');
    let memoryDirStat: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'dev' | 'ino'>;
    try {
      memoryDirStat = await this.fs.lstat(memoryDir);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to lstat Memory directory (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;

    if (memoryDirStat.isSymbolicLink() || !memoryDirStat.isDirectory()) {
      this.warn('Rejected Memory directory: must be a real non-symlink directory.');
      return null;
    }

    const pinnedMemoryDir = { dev: memoryDirStat.dev, ino: memoryDirStat.ino };

    let realMemoryDir: string;
    try {
      realMemoryDir = await this.fs.realpath(memoryDir);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to resolve realpath for Memory directory (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;

    if (!this.isDirectChildOf(realRoot, realMemoryDir, 'Memory') || this.isProtectedPath(realMemoryDir)) {
      this.warn('Rejected Memory directory: resolved path escaped Sulla Files root.');
      return null;
    }

    const target = path.join(realMemoryDir, 'MEMORY.md');
    let targetStat: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'dev' | 'ino'>;
    try {
      targetStat = await this.fs.lstat(target);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to lstat Memory/MEMORY.md (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;

    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      this.warn('Rejected Memory/MEMORY.md: must be a regular non-symlink file.');
      return null;
    }

    let realTarget: string;
    try {
      realTarget = await this.fs.realpath(target);
    } catch (error) {
      if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
      this.warn(`Failed to resolve realpath for Memory/MEMORY.md (${ FilesMemoryIndexService.errorCode(error) }).`);
      return null;
    }
    if (attempt.timedOut) return null;

    if (!this.isDirectChildOf(realMemoryDir, realTarget, 'MEMORY.md') || this.isProtectedPath(realTarget)) {
      this.warn('Rejected Memory/MEMORY.md: resolved path escaped Memory directory.');
      return null;
    }

    const flags = this.openFlags();
    let handle: FilesMemoryIndexFileHandle | undefined;
    try {
      try {
        handle = await this.fs.open(realTarget, flags);
      } catch (error) {
        if (attempt.timedOut || FilesMemoryIndexService.isMissingPathError(error)) return null;
        this.warn(`Failed to open Memory/MEMORY.md (${ FilesMemoryIndexService.errorCode(error) }).`);
        return null;
      }
      if (attempt.timedOut) return null;

      // Parent-dir TOCTOU guard: verify Memory/ identity did not change across open().
      let memoryDirAfterOpen: Pick<Stats, 'isDirectory' | 'isFile' | 'isSymbolicLink' | 'dev' | 'ino'>;
      try {
        memoryDirAfterOpen = await this.fs.lstat(memoryDir);
      } catch (error) {
        if (attempt.timedOut) return null;
        this.warn(`Memory directory failed post-open lstat (${ FilesMemoryIndexService.errorCode(error) }).`);
        return null;
      }
      if (attempt.timedOut) return null;

      if (
        memoryDirAfterOpen.isSymbolicLink()
        || !memoryDirAfterOpen.isDirectory()
        || memoryDirAfterOpen.dev !== pinnedMemoryDir.dev
        || memoryDirAfterOpen.ino !== pinnedMemoryDir.ino
      ) {
        this.warn('Rejected Memory/MEMORY.md: Memory directory changed during open.');
        return null;
      }

      // Target file TOCTOU guard: verify opened descriptor matches lstat(target).
      let handleStat: Pick<Stats, 'isFile' | 'dev' | 'ino'>;
      try {
        handleStat = await handle.stat();
      } catch (error) {
        if (attempt.timedOut) return null;
        this.warn(`Failed to stat opened Memory/MEMORY.md handle (${ FilesMemoryIndexService.errorCode(error) }).`);
        return null;
      }
      if (attempt.timedOut) return null;

      if (!handleStat.isFile() || handleStat.dev !== targetStat.dev || handleStat.ino !== targetStat.ino) {
        this.warn('Rejected Memory/MEMORY.md: opened descriptor is not the verified regular file.');
        return null;
      }

      // Bounded short-read loop with +1 sentinel byte to detect read-limit overflow.
      const readLimit = this.maxBytes + Math.max(FilesMemoryIndexService.READ_OVERHEAD_BYTES, this.maxLines + 4);
      const buf = Buffer.alloc(readLimit + 1);
      let offset = 0;
      while (offset < buf.length) {
        let bytesRead: number;
        try {
          ({ bytesRead } = await handle.read(buf, offset, buf.length - offset, null));
        } catch (error) {
          if (attempt.timedOut) return null;
          this.warn(`Failed reading Memory/MEMORY.md (${ FilesMemoryIndexService.errorCode(error) }).`);
          return null;
        }
        if (attempt.timedOut) return null;
        if (bytesRead <= 0) break;
        offset += Math.min(bytesRead, buf.length - offset);
      }

      const readSlice = buf.subarray(0, offset);
      if (readSlice.includes(0)) {
        this.warn('Rejected Memory/MEMORY.md: binary NUL byte detected.');
        return null;
      }

      const exceededReadLimit = offset > readLimit;
      let raw: Buffer = exceededReadLimit ? readSlice.subarray(0, readLimit) : readSlice;
      if (exceededReadLimit) {
        raw = FilesMemoryIndexService.trimIncompleteTrailingUtf8(raw);
      }

      return this.formatPayload(raw.toString('utf8'), exceededReadLimit);
    } finally {
      if (handle) {
        await handle.close().catch(() => undefined);
      }
    }
  }

  private formatPayload(decoded: string, exceededReadLimit: boolean): string | null {
    const withoutBom = decoded.startsWith('\uFEFF') ? decoded.slice(1) : decoded;
    const normalized = withoutBom.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    if (!normalized.trim()) return null;

    // Neutralize embedded <file_memory_index> tags before applying line/byte caps
    // so content cannot break XML framing or RecallDedupe's non-greedy regex.
    const sanitized = normalized
      .trimEnd()
      .replace(FilesMemoryIndexService.INDEX_TAG_RE, '&lt;$1');

    const header = FilesMemoryIndexService.SOURCE_HEADER;
    const notice = FilesMemoryIndexService.TRUNCATION_NOTICE;
    const candidate = `${ header }\n${ sanitized }`;
    const candidateLines = candidate.split('\n').length;
    const candidateBytes = Buffer.byteLength(candidate, 'utf8');

    if (!exceededReadLimit && candidateLines <= this.maxLines && candidateBytes <= this.maxBytes) {
      return candidate;
    }

    const maxBodyLines = Math.max(0, this.maxLines - 2);
    const headerPrefixBytes = Buffer.byteLength(`${ header }\n`, 'utf8');
    const noticeSuffixBytes = Buffer.byteLength(`\n${ notice }`, 'utf8');
    const maxBodyBytes = Math.max(0, this.maxBytes - headerPrefixBytes - noticeSuffixBytes);

    let truncatedBody = '';
    if (maxBodyLines > 0 && maxBodyBytes > 0) {
      const lineCapped = sanitized.split('\n').slice(0, maxBodyLines).join('\n');
      const bodyBuffer = Buffer.from(lineCapped, 'utf8');
      if (bodyBuffer.length <= maxBodyBytes) {
        truncatedBody = lineCapped;
      } else {
        truncatedBody = FilesMemoryIndexService
          .trimIncompleteTrailingUtf8(bodyBuffer.subarray(0, maxBodyBytes))
          .toString('utf8');
      }
      truncatedBody = truncatedBody.replace(/\n+$/, '');
    }

    const assembled = truncatedBody.length > 0
      ? `${ header }\n${ truncatedBody }\n${ notice }`
      : `${ header }\n${ notice }`;

    return this.enforceHardCap(assembled);
  }

  /** Guarantees total line and UTF-8 byte caps even under artificially small test limits. */
  private enforceHardCap(payload: string): string {
    let result = payload;
    const lines = result.split('\n');
    if (lines.length > this.maxLines) {
      result = lines.slice(0, this.maxLines).join('\n');
    }
    const buf = Buffer.from(result, 'utf8');
    if (buf.length > this.maxBytes) {
      result = FilesMemoryIndexService
        .trimIncompleteTrailingUtf8(buf.subarray(0, this.maxBytes))
        .toString('utf8');
    }
    return result;
  }

  private openFlags(): number {
    const constants = this.fs.constants ?? fsConstants;
    return (constants.O_RDONLY ?? fsConstants.O_RDONLY ?? 0)
      | (constants.O_NOFOLLOW ?? fsConstants.O_NOFOLLOW ?? 0)
      | (constants.O_NONBLOCK ?? fsConstants.O_NONBLOCK ?? 0);
  }

  private isProtectedPath(targetPath: string): boolean {
    const segments = targetPath
      .split(/[\\/]+/)
      .filter(Boolean)
      .map((segment) => segment.toLowerCase());
    return segments.some((segment) => FilesMemoryIndexService.PROTECTED_SEGMENTS.has(segment));
  }

  private normalizeForContainment(targetPath: string): string {
    const resolved = path.resolve(targetPath);
    return this.platform === 'darwin' || this.platform === 'win32'
      ? resolved.toLowerCase()
      : resolved;
  }

  private isDirectChildOf(parentDir: string, candidatePath: string, expectedBasename: string): boolean {
    const normalizedParent = this.normalizeForContainment(parentDir);
    const normalizedCandidate = this.normalizeForContainment(candidatePath);
    const expected = this.normalizeForContainment(path.join(parentDir, expectedBasename));
    if (normalizedCandidate !== expected) return false;
    const relative = path.relative(normalizedParent, normalizedCandidate);
    return relative !== ''
      && relative !== '..'
      && !relative.startsWith(`..${ path.sep }`)
      && !path.isAbsolute(relative)
      && !relative.includes(path.sep);
  }

  private warn(message: string): void {
    this.logger.warn(`[FilesMemoryIndexService] ${ message }`);
  }

  private static createDefaultFs(): FilesMemoryIndexFs {
    return {
      realpath: (targetPath) => fsp.realpath(targetPath),
      lstat: (targetPath) => fsp.lstat(targetPath),
      open: (targetPath, flags) => fsp.open(targetPath, flags),
      constants: fsConstants,
    };
  }

  private static trimIncompleteTrailingUtf8(buf: Buffer): Buffer {
    if (buf.length === 0) return buf;
    let leadIndex = buf.length - 1;
    let continuationCount = 0;
    while (leadIndex >= 0 && (buf[leadIndex] & 0xc0) === 0x80 && continuationCount < 3) {
      leadIndex--;
      continuationCount++;
    }
    if (leadIndex < 0) return buf.subarray(0, 0);

    const expectedLength = FilesMemoryIndexService.utf8SequenceLength(buf[leadIndex]);
    if (expectedLength === 0) return buf;

    const availableLength = buf.length - leadIndex;
    return availableLength < expectedLength ? buf.subarray(0, leadIndex) : buf;
  }

  private static utf8SequenceLength(leadByte: number): number {
    if ((leadByte & 0x80) === 0x00) return 1;
    if ((leadByte & 0xe0) === 0xc0) return 2;
    if ((leadByte & 0xf0) === 0xe0) return 3;
    if ((leadByte & 0xf8) === 0xf0) return 4;
    return 0;
  }

  private static isMissingPathError(error: unknown): boolean {
    const code = FilesMemoryIndexService.rawErrorCode(error);
    return code !== undefined && FilesMemoryIndexService.MISSING_PATH_CODES.has(code);
  }

  private static rawErrorCode(error: unknown): string | undefined {
    if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
      return (error as { code: string }).code;
    }
    return undefined;
  }

  private static errorCode(error: unknown): string {
    return FilesMemoryIndexService.rawErrorCode(error) ?? 'unknown';
  }

  private static describeError(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return FilesMemoryIndexService.errorCode(error);
  }
}
