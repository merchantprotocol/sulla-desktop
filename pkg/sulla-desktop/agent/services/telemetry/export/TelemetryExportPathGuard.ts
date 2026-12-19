// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'node:os';
import path from 'node:path';

import { TelemetryWalletGuard } from '../TelemetryWalletGuard';
import { NodeTelemetryExportFileSystem } from './TelemetryAtomicBundleWriter';
import type {
  ResolvedExportPath,
  TelemetryExportErrorCode,
  TelemetryExportFileStat,
  TelemetryExportFileSystem,
  TelemetryExportResult,
} from './TelemetryExportTypes';

/** Optional environment overrides for deterministic testing of `TelemetryExportPathGuard`. */
export interface TelemetryExportPathGuardOptions {
  readonly homeDir?: string;
  readonly sullaHome?: string | null;
  readonly maxPathLength?: number;
}

/**
 * Validates and dual-canonicalizes destination paths before any telemetry bundle
 * query runs or any file is opened on disk.
 *
 * Enforces:
 * - Explicit, bounded (`<= 1024` chars), control-char-free, absolute, non-root,
 *   no-trailing-slash path with safe basename (never `.`, `..`, `.git`, `.atel`)
 * - Zero wallet-origin text in raw, lexical, or resolved paths
 * - Case-insensitive APFS segment and prefix denylists on BOTH raw/lexical AND
 *   `realpath(parentDir)` targets (unconditionally blocking `.atel` and `.git`
 *   segments everywhere without over-blocking ordinary `.json`/`.ndjson` files
 *   inside working directories, and explicitly allowing macOS `/private/tmp` and
 *   `/private/var/folders`)
 * - Explicit rejection of `/mnt/sulla-files` container mount paths with guidance
 * - Verified existing, writable parent directory and non-existent target
 *   (rejecting existing regular files, directories, FIFOs, and symlinks —
 *   including dangling symlinks — via `lstat`)
 */
export class TelemetryExportPathGuard {
  private static readonly DEFAULT_MAX_PATH_LENGTH = 1024;
  private static readonly CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/;

  private static readonly FORBIDDEN_BASENAMES: ReadonlySet<string> = new Set([
    '',
    '.',
    '..',
    '.git',
    '.atel',
  ]);

  private static readonly FORBIDDEN_SEGMENTS: ReadonlySet<string> = new Set([
    '.atel',
    '.git',
    '.ssh',
    '.gnupg',
    '.aws',
    '.azure',
    '.kube',
    '.docker',
    '.password-store',
    'keychains',
    'wallet',
    'wallets',
    '.solana',
    '.bitcoin',
    '.ethereum',
    '.metamask',
    '.sulla',
    'sulla-vault',
  ]);

  private static readonly FORBIDDEN_SYSTEM_PREFIXES: readonly string[] = Object.freeze([
    '/etc',
    '/bin',
    '/sbin',
    '/usr',
    '/boot',
    '/applications',
    '/system',
    '/library',
    '/private/etc',
    '/private/var/db',
    '/private/var/root',
    '/var/root',
    '/proc',
    '/sys',
    '/dev',
  ]);

  private static readonly ALLOWED_PRIVATE_PREFIXES: readonly string[] = Object.freeze([
    '/private/tmp',
    '/private/var/folders',
  ]);

  private static readonly CONTAINER_FILES_MOUNT = '/mnt/sulla-files';

  private readonly maxPathLength: number;

  constructor(
    private readonly fs: TelemetryExportFileSystem = new NodeTelemetryExportFileSystem(),
    private readonly walletGuard: TelemetryWalletGuard = new TelemetryWalletGuard(),
    private readonly options: TelemetryExportPathGuardOptions = {},
  ) {
    this.maxPathLength = typeof options.maxPathLength === 'number' && Number.isFinite(options.maxPathLength) && options.maxPathLength > 0
      ? Math.floor(options.maxPathLength)
      : TelemetryExportPathGuard.DEFAULT_MAX_PATH_LENGTH;
  }

  /**
   * Validates `rawPath`, verifies parent directory existence and writability,
   * dual-checks lexical and `realpath`-resolved paths against all forbidden
   * rules, and asserts neither lexical nor resolved target already exists.
   */
  async validateAndResolve(
    rawPath: unknown,
    field = 'outputPath',
  ): Promise<TelemetryExportResult<ResolvedExportPath>> {
    // 1. Explicit non-empty bounded control-char-free absolute path check.
    if (typeof rawPath !== 'string') {
      return this.fail('EXPORT_PATH_INVALID', 'Export destination path must be a non-empty string.', field);
    }
    if (rawPath.trim().length === 0 || rawPath !== rawPath.trim()) {
      return this.fail(
        'EXPORT_PATH_INVALID',
        'Export destination path must be a non-empty string without leading or trailing whitespace.',
        field,
      );
    }
    if (rawPath.length > this.maxPathLength) {
      return this.fail(
        'EXPORT_PATH_INVALID',
        `Export destination path exceeds maximum length of ${ this.maxPathLength } characters.`,
        field,
      );
    }
    if (TelemetryExportPathGuard.CONTROL_CHAR_RE.test(rawPath)) {
      return this.fail(
        'EXPORT_PATH_INVALID',
        'Export destination path must not contain NUL or ASCII control characters.',
        field,
      );
    }
    if (!path.isAbsolute(rawPath)) {
      return this.fail(
        'EXPORT_PATH_INVALID',
        'Export destination path must be an explicit absolute path.',
        field,
      );
    }
    if (rawPath.endsWith('/') || rawPath.endsWith('\\')) {
      return this.fail(
        'EXPORT_PATH_INVALID',
        'Export destination path must point to a file, not a directory (no trailing slash).',
        field,
      );
    }

    // 2. Reject wallet-origin text before any filesystem inspection (never echo input).
    if (this.walletGuard.touchesWalletText(rawPath)) {
      return this.fail('EXPORT_PATH_FORBIDDEN', 'Export destination path is forbidden.', field);
    }

    // Check raw segments pre-normalization so sneaky traversal like `.atel/../out.json` or trailing `/.` is caught.
    const rawSegments = this.splitPathSegments(rawPath);
    if (rawSegments.length === 0) {
      return this.fail('EXPORT_PATH_INVALID', 'Export destination path must not be the filesystem root.', field);
    }
    const rawBasenameLower = rawSegments[rawSegments.length - 1].toLowerCase();
    if (TelemetryExportPathGuard.FORBIDDEN_BASENAMES.has(rawBasenameLower)) {
      const code: TelemetryExportErrorCode = rawBasenameLower === '.git' || rawBasenameLower === '.atel'
        ? 'EXPORT_PATH_FORBIDDEN'
        : 'EXPORT_PATH_INVALID';
      return this.fail(code, 'Export destination filename is not permitted.', field);
    }

    const lexicalTarget = path.resolve(rawPath);
    if (this.isFilesystemRoot(lexicalTarget)) {
      return this.fail('EXPORT_PATH_INVALID', 'Export destination path must not be the filesystem root.', field);
    }
    if (this.walletGuard.touchesWalletText(lexicalTarget)) {
      return this.fail('EXPORT_PATH_FORBIDDEN', 'Export destination path is forbidden.', field);
    }

    const basename = path.basename(lexicalTarget);
    const basenameLower = basename.toLowerCase();
    if (TelemetryExportPathGuard.FORBIDDEN_BASENAMES.has(basenameLower)) {
      const code: TelemetryExportErrorCode = basenameLower === '.git' || basenameLower === '.atel'
        ? 'EXPORT_PATH_FORBIDDEN'
        : 'EXPORT_PATH_INVALID';
      return this.fail(code, 'Export destination filename is not permitted.', field);
    }

    // 3. Enforce lexical segment & prefix denylists before probing the filesystem.
    const dynamicForbiddenPrefixes = await this.collectDynamicForbiddenPrefixes();

    const rawPolicyViolation = this.checkForbiddenPolicy(rawPath, dynamicForbiddenPrefixes, field);
    if (rawPolicyViolation) return rawPolicyViolation;

    const lexicalPolicyViolation = this.checkForbiddenPolicy(lexicalTarget, dynamicForbiddenPrefixes, field);
    if (lexicalPolicyViolation) return lexicalPolicyViolation;

    // 4. Verify parent directory exists, is a directory, and is writable.
    const parentDir = path.dirname(lexicalTarget);
    let parentStat: TelemetryExportFileStat;
    try {
      parentStat = await this.fs.stat(parentDir);
    } catch (err) {
      return this.mapParentError(err, field);
    }
    if (!parentStat.isDirectory) {
      return this.fail('EXPORT_DIR_NOT_FOUND', 'Export destination parent path is not a directory.', field);
    }

    try {
      await this.fs.accessWritable(parentDir);
    } catch {
      return this.fail('EXPORT_DIR_NOT_WRITABLE', 'Export destination directory is not writable.', field);
    }

    let realParentDir: string;
    try {
      realParentDir = await this.fs.realpath(parentDir);
    } catch (err) {
      return this.mapParentError(err, field);
    }

    const realTarget = path.join(realParentDir, basename);
    if (this.walletGuard.touchesWalletText(realTarget)) {
      return this.fail('EXPORT_PATH_FORBIDDEN', 'Export destination path is forbidden.', field);
    }

    // 5. Re-enforce segment & prefix denylists on the symlink-resolved realTarget.
    const resolvedPolicyViolation = this.checkForbiddenPolicy(realTarget, dynamicForbiddenPrefixes, field);
    if (resolvedPolicyViolation) return resolvedPolicyViolation;

    // 6. Dual lstat existence & symlink check (catches regular files, dirs, FIFOs, and dangling symlinks).
    const lexicalExistence = await this.checkTargetDoesNotExist(lexicalTarget, field);
    if (!lexicalExistence.ok) return lexicalExistence;

    if (realTarget !== lexicalTarget) {
      const realExistence = await this.checkTargetDoesNotExist(realTarget, field);
      if (!realExistence.ok) return realExistence;
    }

    return {
      ok:   true,
      data: {
        rawPath,
        lexicalTarget,
        realParentDir,
        realTarget,
        basename,
      },
    };
  }

  private checkForbiddenPolicy(
    candidatePath: string,
    dynamicPrefixes: readonly string[],
    field: string,
  ): TelemetryExportResult<never> | null {
    const normalized = this.normalizeForComparison(candidatePath);

    // Explicit container mount check (/mnt/sulla-files).
    if (this.matchesPrefix(normalized, TelemetryExportPathGuard.CONTAINER_FILES_MOUNT)) {
      return this.fail(
        'EXPORT_PATH_FORBIDDEN',
        'Export destination cannot target "/mnt/sulla-files": memory/recall_conversations writes on the host OS path rather than the container mount.',
        field,
      );
    }

    // Segment checks apply unconditionally (even under /private/tmp or /private/var/folders)
    // so `.atel`, `.git`, `.ssh`, wallet, keychain, etc. are NEVER permitted anywhere.
    const segments = this.splitPathSegments(normalized);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (TelemetryExportPathGuard.FORBIDDEN_SEGMENTS.has(seg)) {
        return this.fail(
          'EXPORT_PATH_FORBIDDEN',
          `Export destination contains forbidden path segment "${ seg }".`,
          field,
        );
      }
      if (this.isKeychainSegment(seg)) {
        return this.fail(
          'EXPORT_PATH_FORBIDDEN',
          'Export destination contains a forbidden keychain path segment.',
          field,
        );
      }
      if (seg === '.config' && segments[i + 1] === 'gcloud') {
        return this.fail(
          'EXPORT_PATH_FORBIDDEN',
          'Export destination cannot target cloud credential directories (.config/gcloud).',
          field,
        );
      }
    }

    // Dynamic Sulla / user keychain prefixes (always checked regardless of mount).
    for (const prefix of dynamicPrefixes) {
      if (this.matchesPrefix(normalized, prefix)) {
        return this.fail(
          'EXPORT_PATH_FORBIDDEN',
          'Export destination targets a protected Sulla, secret, or keychain directory.',
          field,
        );
      }
    }

    // Explicitly permit macOS temporary roots (/private/tmp, /private/var/folders) once
    // segment and dynamic secret-dir checks above have passed.
    for (const allowed of TelemetryExportPathGuard.ALLOWED_PRIVATE_PREFIXES) {
      if (this.matchesPrefix(normalized, allowed)) {
        return null;
      }
    }

    // System prefixes (case-insensitive for APFS).
    for (const prefix of TelemetryExportPathGuard.FORBIDDEN_SYSTEM_PREFIXES) {
      if (this.matchesPrefix(normalized, prefix)) {
        return this.fail(
          'EXPORT_PATH_FORBIDDEN',
          'Export destination cannot target a protected system directory.',
          field,
        );
      }
    }

    return null;
  }

  private async collectDynamicForbiddenPrefixes(): Promise<string[]> {
    const prefixes = new Set<string>();
    const rawHome = this.options.homeDir ?? os.homedir();
    const home = typeof rawHome === 'string' && rawHome.trim().length > 0 ? path.resolve(rawHome) : null;

    const addWithRealpath = async (candidate: string): Promise<void> => {
      const normalized = this.normalizeForComparison(candidate);
      if (normalized.length > 1) {
        prefixes.add(normalized);
      }
      try {
        const resolved = await this.fs.realpath(candidate);
        const normalizedReal = this.normalizeForComparison(resolved);
        if (normalizedReal.length > 1) {
          prefixes.add(normalizedReal);
        }
      } catch {
        // Directory may not exist yet; lexical prefix protection still applies.
      }
    };

    if (home) {
      await addWithRealpath(path.join(home, '.sulla'));
      await addWithRealpath(path.join(home, 'Library', 'Keychains'));
    }

    const rawSullaHome = this.options.sullaHome !== undefined
      ? this.options.sullaHome
      : process.env.SULLA_HOME;
    if (typeof rawSullaHome === 'string' && rawSullaHome.trim().length > 0) {
      const trimmedSullaHome = rawSullaHome.trim();
      if (path.isAbsolute(trimmedSullaHome)) {
        await addWithRealpath(path.resolve(trimmedSullaHome));
      } else if (home && (trimmedSullaHome === '~' || trimmedSullaHome.startsWith('~/'))) {
        const expanded = trimmedSullaHome === '~'
          ? home
          : path.join(home, trimmedSullaHome.slice(2));
        await addWithRealpath(path.resolve(expanded));
      }
    }

    return [...prefixes];
  }

  private async checkTargetDoesNotExist(
    candidatePath: string,
    field: string,
  ): Promise<TelemetryExportResult<true>> {
    try {
      const info = await this.fs.lstat(candidatePath);
      if (info.isSymbolicLink) {
        return this.fail(
          'EXPORT_SYMLINK_FORBIDDEN',
          'Export destination already exists as a symlink; refusing to write.',
          field,
        );
      }
      return this.fail(
        'EXPORT_FILE_EXISTS',
        'Export destination already exists; refusing to overwrite.',
        field,
      );
    } catch (err) {
      const code = this.extractErrnoCode(err);
      if (code === 'ENOENT') {
        return { ok: true, data: true };
      }
      if (code === 'EACCES' || code === 'EPERM') {
        return this.fail('EXPORT_DIR_NOT_WRITABLE', 'Export destination directory is not accessible.', field);
      }
      if (code === 'ENOTDIR') {
        return this.fail('EXPORT_DIR_NOT_FOUND', 'Export destination parent path is not a directory.', field);
      }
      return this.fail('EXPORT_PATH_INVALID', 'Could not inspect export destination path.', field);
    }
  }

  private mapParentError(err: unknown, field: string): TelemetryExportResult<never> {
    const code = this.extractErrnoCode(err);
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      return this.fail('EXPORT_DIR_NOT_WRITABLE', 'Export destination directory is not accessible or writable.', field);
    }
    return this.fail('EXPORT_DIR_NOT_FOUND', 'Export destination parent directory does not exist.', field);
  }

  private isKeychainSegment(lowerSegment: string): boolean {
    return lowerSegment.startsWith('.keychain')
      || lowerSegment.endsWith('.keychain')
      || lowerSegment.endsWith('.keychain-db');
  }

  private normalizeForComparison(filePath: string): string {
    const posixified = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');
    const trimmed = posixified.length > 1 && posixified.endsWith('/')
      ? posixified.slice(0, -1)
      : posixified;
    return trimmed.toLowerCase();
  }

  private matchesPrefix(lowerPath: string, lowerPrefix: string): boolean {
    if (lowerPath === lowerPrefix) return true;
    return lowerPath.startsWith(`${ lowerPrefix }/`);
  }

  private splitPathSegments(filePath: string): string[] {
    return filePath
      .replace(/\\/g, '/')
      .split('/')
      .filter(segment => segment.length > 0);
  }

  private isFilesystemRoot(resolvedPath: string): boolean {
    const parsed = path.parse(resolvedPath);
    return resolvedPath === parsed.root;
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
