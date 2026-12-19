// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { FilesAppManifestParser } from '@pkg/main/filesApp/FilesAppManifestParser';

import {
  ALLOWED_FILES_TARGET_ROOTS,
  FILES_BUNDLE_LIMITS,
  FilesBundlePolicyConstants,
  PACKAGE_FILES_ZIP_PREFIX,
  RESERVED_APP_METADATA_FILES,
  type FilesAppSummary,
  type FilesBundleLimits,
  type FilesSummary,
  type FilesTargetRoot,
} from './filesBundleTypes';

export interface FilesBundleInputEntry {
  relativePath: string;
  content:      Buffer;
  mime?:        string;
  isSymlink?:   boolean;
  isRegular?:   boolean;
}

export interface ValidatedFilesBundleEntry {
  relativePath: string;
  content:      Buffer;
  sizeBytes:    number;
  mime?:        string;
  seedOnly:     boolean;
}

export interface ValidateFilesBundleInput {
  targetPath: string;
  slug?:      string;
  entries:    readonly FilesBundleInputEntry[];
  seedOnly?:  readonly string[];
}

export type TargetPathValidationResult =
  | { ok: true; targetRoot: FilesTargetRoot; targetSlug: string; targetPath: string }
  | { ok: false; error: string };

export type SimpleValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export type FilesBundleValidationResult =
  | {
      ok:               true;
      slug:             string;
      targetRoot:       FilesTargetRoot;
      targetSlug:       string;
      targetPath:       string;
      filesSummary:     FilesSummary;
      resolvedSeedOnly: string[];
      hasAppManifest:   boolean;
      appSummary?:      FilesAppSummary;
      entries:          ValidatedFilesBundleEntry[];
      totalBytes:       number;
    }
  | {
      ok:     false;
      errors: string[];
    };

export interface PackageFilesPlacementEntry {
  slug:         string;
  targetPath:   string;
  bundlePrefix: string;
}

export type PackageFilesPlacementValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

/**
 * Validates Marketplace `kind: 'files'` bundles and package-embedded `files` items
 * against the frozen Epic C policy (CD-1, CD-2, CD-4, MF-4, MF-5):
 * - Target root / slug / canonical targetPath enforcement
 * - Strict POSIX relative path rules, NFC Unicode, bidi/control blocking, depth & length caps
 * - Case-insensitive path collision detection (APFS/Windows safety)
 * - Unpacked/compressed byte caps, entry count cap, single-file cap, regular-file-only enforcement
 * - `_sulla-app.yaml` validation delegated to `FilesAppManifestParser` and `_sulla-app.yml` rejection
 * - `seedOnly` resolution and protection of reserved metadata, entry, and page files
 * - Package-level duplicate `targetPath` and overlapping `bundlePrefix` rejection
 */
export class FilesBundleValidator {
  private static readonly FORBIDDEN_TARGET_ROOTS: readonly string[] = Object.freeze([
    'use cases',
    'memory',
    'projects',
    'brain',
    'identity',
  ]);

  private static readonly RESERVED_METADATA_LOWER: readonly string[] = Object.freeze(
    RESERVED_APP_METADATA_FILES.map(file => file.toLowerCase()),
  );

  private static readonly CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
  private static readonly BIDI_CHARS_RE = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/;
  private static readonly WINDOWS_DRIVE_RE = /^[A-Za-z]:/;
  private static readonly URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
  private static readonly PERCENT_ENCODED_TRAVERSAL_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
  private static readonly MAX_GLOB_SEGMENTS = 32;

  constructor(
    private readonly appManifestParser: FilesAppManifestParser = new FilesAppManifestParser(),
    private readonly limits: Readonly<FilesBundleLimits> = FILES_BUNDLE_LIMITS,
  ) {}

  validateTargetRoot(value: unknown): value is FilesTargetRoot {
    return FilesBundlePolicyConstants.isAllowedTargetRoot(value);
  }

  validateSlug(slug: unknown, fieldName = 'slug'): SimpleValidationResult {
    if (typeof slug !== 'string' || !FilesBundlePolicyConstants.isValidSlug(slug)) {
      return {
        ok:    false,
        error: `${ fieldName } must match ${ FilesBundlePolicyConstants.MARKETPLACE_SLUG_RE.source } (1-64 lowercase alphanumeric hyphen-separated characters).`,
      };
    }

    return { ok: true };
  }

  validateTargetPath(targetPath: unknown): TargetPathValidationResult {
    if (typeof targetPath !== 'string' || targetPath.length === 0) {
      return { ok: false, error: 'targetPath is required and must be a non-empty string.' };
    }

    if (targetPath.normalize('NFC') !== targetPath) {
      return { ok: false, error: 'targetPath must be NFC-normalized Unicode.' };
    }

    if (
      targetPath.includes('\0') ||
      targetPath.includes('\\') ||
      FilesBundleValidator.CONTROL_CHARS_RE.test(targetPath) ||
      FilesBundleValidator.BIDI_CHARS_RE.test(targetPath)
    ) {
      return { ok: false, error: 'targetPath contains forbidden control, bidi, or backslash characters.' };
    }

    if (targetPath.startsWith('/') || targetPath.endsWith('/') || FilesBundleValidator.WINDOWS_DRIVE_RE.test(targetPath)) {
      return { ok: false, error: 'targetPath must be a relative canonical path without leading/trailing slashes or drive letters.' };
    }

    if (targetPath.includes('..') || /\s/.test(targetPath)) {
      return { ok: false, error: 'targetPath cannot contain "..", spaces, or whitespace.' };
    }

    const firstSegment = targetPath.split('/')[0] ?? '';

    if (FilesBundleValidator.FORBIDDEN_TARGET_ROOTS.includes(firstSegment.toLowerCase())) {
      return {
        ok:    false,
        error: `targetPath root "${ firstSegment }" is unconditionally forbidden; allowed roots are: ${ ALLOWED_FILES_TARGET_ROOTS.join(', ') }.`,
      };
    }

    const parsed = FilesBundlePolicyConstants.parseTargetPath(targetPath);

    if (!parsed) {
      return {
        ok:    false,
        error: `targetPath "${ targetPath }" is invalid. Expected "<Dashboards|Templates|Documents>/<lowercase-kebab-slug>" (1-64 chars, ASCII lowercase alphanumeric and hyphens only).`,
      };
    }

    return {
      ok:         true,
      targetRoot: parsed.targetRoot,
      targetSlug: parsed.targetSlug,
      targetPath: `${ parsed.targetRoot }/${ parsed.targetSlug }`,
    };
  }

  validateRelativePath(relativePath: unknown): SimpleValidationResult {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      return { ok: false, error: 'Bundle file path must be a non-empty string.' };
    }

    if (relativePath.includes('\0')) {
      return { ok: false, error: `Bundle file path contains NUL byte: ${ JSON.stringify(relativePath) }` };
    }

    if (relativePath.includes('\\')) {
      return { ok: false, error: `Bundle file path must use POSIX "/" separators: "${ relativePath }"` };
    }

    if (relativePath.startsWith('/') || relativePath.endsWith('/')) {
      return { ok: false, error: `Bundle file path cannot start or end with "/": "${ relativePath }"` };
    }

    if (FilesBundleValidator.CONTROL_CHARS_RE.test(relativePath) || FilesBundleValidator.BIDI_CHARS_RE.test(relativePath)) {
      return { ok: false, error: `Bundle file path contains forbidden control or bidi characters: "${ relativePath }"` };
    }

    if (relativePath.normalize('NFC') !== relativePath) {
      return { ok: false, error: `Bundle file path must be NFC-normalized Unicode: "${ relativePath }"` };
    }

    if (FilesBundleValidator.WINDOWS_DRIVE_RE.test(relativePath)) {
      return { ok: false, error: `Bundle file path cannot contain a Windows drive prefix: "${ relativePath }"` };
    }

    if (FilesBundleValidator.URL_SCHEME_RE.test(relativePath)) {
      return { ok: false, error: `Bundle file path cannot contain a URL scheme: "${ relativePath }"` };
    }

    if (FilesBundleValidator.PERCENT_ENCODED_TRAVERSAL_RE.test(relativePath)) {
      return { ok: false, error: `Bundle file path contains forbidden percent-encoded traversal sequence: "${ relativePath }"` };
    }

    const segments = relativePath.split('/');

    if (segments.length > this.limits.maxPathDepth) {
      return {
        ok:    false,
        error: `Bundle file path "${ relativePath }" exceeds maximum depth of ${ this.limits.maxPathDepth }.`,
      };
    }

    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index];
      const isLeaf = index === segments.length - 1;

      if (!segment) {
        return { ok: false, error: `Bundle file path contains empty segment: "${ relativePath }"` };
      }

      if (segment.length > this.limits.maxSegmentLength) {
        return {
          ok:    false,
          error: `Path segment "${ segment.slice(0, 32) }..." exceeds maximum length of ${ this.limits.maxSegmentLength } characters.`,
        };
      }

      if (segment === '.' || segment === '..') {
        return { ok: false, error: `Bundle file path cannot contain "." or ".." segments: "${ relativePath }"` };
      }

      if (FilesBundleValidator.WINDOWS_DRIVE_RE.test(segment)) {
        return { ok: false, error: `Bundle file path segment cannot contain a drive letter: "${ relativePath }"` };
      }

      if (segment.trim() !== segment) {
        return { ok: false, error: `Path segment cannot have leading or trailing whitespace: "${ relativePath }"` };
      }

      if (segment.endsWith('.')) {
        return { ok: false, error: `Path segment cannot end with ".": "${ relativePath }"` };
      }

      if (segment.startsWith('.')) {
        const isAllowedEnvTemplate = isLeaf && FilesBundlePolicyConstants.isAllowedEnvTemplate(segment);

        if (!isAllowedEnvTemplate) {
          return { ok: false, error: `Hidden dot-prefixed path segment is not allowed: "${ relativePath }"` };
        }
      }
    }

    if (path.posix.normalize(relativePath) !== relativePath) {
      return { ok: false, error: `Bundle file path must be normalized: "${ relativePath }"` };
    }

    const prohibitedReason = FilesBundlePolicyConstants.prohibitedPathReason(relativePath);
    if (prohibitedReason) {
      return { ok: false, error: `Bundle file path "${ relativePath }" is forbidden: ${ prohibitedReason }.` };
    }

    const leafLower = segments[segments.length - 1].toLowerCase();
    if (leafLower === '_sulla-app.yml') {
      return { ok: false, error: `"${ relativePath }" is forbidden; Files App manifests must use "_sulla-app.yaml" (never "_sulla-app.yml").` };
    }
    if (leafLower === '_sulla-app.yaml' && relativePath !== '_sulla-app.yaml') {
      return { ok: false, error: `"${ relativePath }" is invalid; "_sulla-app.yaml" is only allowed at the bundle root with exact lowercase filename.` };
    }

    return { ok: true };
  }

  validateCompressedZipSize(byteLength: number): SimpleValidationResult {
    if (!Number.isSafeInteger(byteLength) || byteLength <= 0) {
      return { ok: false, error: 'Compressed zip archive must be a non-empty file.' };
    }

    if (byteLength > this.limits.maxCompressedBytes) {
      return {
        ok:    false,
        error: `Compressed zip archive (${ byteLength } bytes) exceeds maximum allowed size of ${ this.limits.maxCompressedBytes } bytes.`,
      };
    }

    return { ok: true };
  }

  validatePackageFilesPlacements(entries: readonly PackageFilesPlacementEntry[]): PackageFilesPlacementValidationResult {
    const errors: string[] = [];
    const seenSlugs = new Map<string, string>();
    const seenTargets = new Map<string, string>();
    const prefixes: { slug: string; prefix: string; lower: string }[] = [];

    for (const item of entries) {
      const slugCheck = this.validateSlug(item.slug, 'files item slug');

      if (!slugCheck.ok) {
        errors.push(slugCheck.error);
        continue;
      }

      const targetCheck = this.validateTargetPath(item.targetPath);

      if (!targetCheck.ok) {
        errors.push(`files/${ item.slug }: ${ targetCheck.error }`);
      } else {
        const targetLower = targetCheck.targetPath.toLowerCase();
        const existingTargetSlug = seenTargets.get(targetLower);

        if (existingTargetSlug) {
          errors.push(
            `Duplicate package files targetPath "${ targetCheck.targetPath }" shared by items "${ existingTargetSlug }" and "${ item.slug }".`,
          );
        } else {
          seenTargets.set(targetLower, item.slug);
        }
      }

      const existingSlug = seenSlugs.get(item.slug.toLowerCase());

      if (existingSlug) {
        errors.push(`Duplicate package files item slug "${ item.slug }".`);
      } else {
        seenSlugs.set(item.slug.toLowerCase(), item.slug);
      }

      const expectedPrefix = `${ PACKAGE_FILES_ZIP_PREFIX }${ item.slug }/`;

      if (item.bundlePrefix !== expectedPrefix) {
        errors.push(
          `files/${ item.slug }: bundlePrefix "${ item.bundlePrefix }" must equal canonical prefix "${ expectedPrefix }".`,
        );
      }

      const lowerPrefix = item.bundlePrefix.toLowerCase();

      for (const prior of prefixes) {
        if (lowerPrefix === prior.lower || lowerPrefix.startsWith(prior.lower) || prior.lower.startsWith(lowerPrefix)) {
          errors.push(
            `Overlapping package files bundlePrefix between "${ prior.slug }" ("${ prior.prefix }") and "${ item.slug }" ("${ item.bundlePrefix }").`,
          );
        }
      }

      prefixes.push({ slug: item.slug, prefix: item.bundlePrefix, lower: lowerPrefix });
    }

    return errors.length === 0 ? { ok: true } : { ok: false, errors };
  }

  validateBundle(input: ValidateFilesBundleInput): FilesBundleValidationResult {
    const errors: string[] = [];
    const targetCheck = this.validateTargetPath(input.targetPath);

    if (!targetCheck.ok) {
      errors.push(targetCheck.error);
    }

    const effectiveSlug = input.slug !== undefined ? input.slug : (targetCheck.ok ? targetCheck.targetSlug : '');
    const slugCheck = this.validateSlug(effectiveSlug, 'slug');

    if (!slugCheck.ok) {
      errors.push(slugCheck.error);
    }

    if (!Array.isArray(input.entries) || input.entries.length === 0) {
      errors.push('Files bundle must contain at least one publishable file.');

      return { ok: false, errors };
    }

    if (input.entries.length > this.limits.maxEntries) {
      errors.push(`Files bundle has ${ input.entries.length } entries, exceeding maximum of ${ this.limits.maxEntries }.`);
    }

    const seenLower = new Map<string, string>();
    const validEntries: FilesBundleInputEntry[] = [];
    let totalBytes = 0;

    for (const entry of input.entries) {
      if (entry.isSymlink === true) {
        errors.push(`Symlink entry is not allowed in Files bundle: "${ entry.relativePath }"`);
        continue;
      }

      if (entry.isRegular === false) {
        errors.push(`Non-regular file entry is not allowed in Files bundle: "${ entry.relativePath }"`);
        continue;
      }

      const pathCheck = this.validateRelativePath(entry.relativePath);

      if (!pathCheck.ok) {
        errors.push(pathCheck.error);
        continue;
      }

      const basenameLower = path.posix.basename(entry.relativePath).toLowerCase();

      if (basenameLower === '_sulla-app.yml') {
        errors.push(`"${ entry.relativePath }" is forbidden; Files App manifests must use "_sulla-app.yaml" (never "_sulla-app.yml").`);
        continue;
      }

      if (basenameLower === '_sulla-app.yaml' && entry.relativePath !== '_sulla-app.yaml') {
        errors.push(`"${ entry.relativePath }" is invalid; "_sulla-app.yaml" is only allowed at the bundle root with exact lowercase filename.`);
        continue;
      }

      const lowerPath = entry.relativePath.toLowerCase();
      const priorPath = seenLower.get(lowerPath);

      if (priorPath !== undefined) {
        errors.push(`Case-insensitive path collision between "${ priorPath }" and "${ entry.relativePath }".`);
        continue;
      }
      seenLower.set(lowerPath, entry.relativePath);

      if (!Buffer.isBuffer(entry.content)) {
        errors.push(`Bundle entry "${ entry.relativePath }" has non-Buffer content.`);
        continue;
      }

      const sizeBytes = entry.content.byteLength;

      if (sizeBytes > this.limits.maxSingleFileBytes) {
        errors.push(
          `File "${ entry.relativePath }" (${ sizeBytes } bytes) exceeds single-file cap of ${ this.limits.maxSingleFileBytes } bytes.`,
        );
      }

      totalBytes += sizeBytes;
      validEntries.push(entry);
    }

    if (totalBytes > this.limits.maxUnpackedBytes) {
      errors.push(
        `Bundle total unpacked size (${ totalBytes } bytes) exceeds maximum of ${ this.limits.maxUnpackedBytes } bytes.`,
      );
    }

    const sortedEntries = [...validEntries].sort((left, right) =>
      left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0,
    );
    const entryMap = new Map<string, FilesBundleInputEntry>(
      sortedEntries.map(entry => [entry.relativePath, entry] as const),
    );

    let hasAppManifest = false;
    let appSummary: FilesAppSummary | undefined;
    const protectedAppPages = new Set<string>();

    const appManifestEntry = entryMap.get('_sulla-app.yaml');

    if (appManifestEntry) {
      hasAppManifest = true;

      if (targetCheck.ok) {
        const parsedApp = this.appManifestParser.parse(appManifestEntry.content, targetCheck.targetPath);

        if (!parsedApp.ok) {
          errors.push(`Invalid _sulla-app.yaml: ${ parsedApp.error }`);
        } else {
          const manifest = parsedApp.manifest;

          if (!entryMap.has(manifest.entry)) {
            errors.push(`_sulla-app.yaml entry "${ manifest.entry }" does not exist in the bundle.`);
          }
          protectedAppPages.add(manifest.entry.toLowerCase());

          for (const page of manifest.pages) {
            if (!entryMap.has(page)) {
              errors.push(`_sulla-app.yaml page "${ page }" does not exist in the bundle.`);
            }
            protectedAppPages.add(page.toLowerCase());
          }

          appSummary = {
            name:  manifest.name,
            ...(manifest.description ? { description: manifest.description } : {}),
            entry: manifest.entry,
            pages: [...manifest.pages],
            files: {
              enabled: manifest.files.enabled,
              read:    [...manifest.files.read],
              write:   [...manifest.files.write],
            },
            chat:  {
              enabled: manifest.chat.enabled,
              agentId: manifest.chat.agentId,
            },
          };
        }
      }
    }

    const resolvedSeedOnly = this.resolveSeedOnly(
      input.seedOnly ?? [],
      sortedEntries.map(entry => entry.relativePath),
      entryMap,
      protectedAppPages,
      errors,
    );

    if (errors.length > 0 || !targetCheck.ok) {
      return { ok: false, errors };
    }

    const seedOnlySet = new Set(resolvedSeedOnly);
    const validatedEntries: ValidatedFilesBundleEntry[] = sortedEntries.map(entry => ({
      relativePath: entry.relativePath,
      content:      entry.content,
      sizeBytes:    entry.content.byteLength,
      ...(entry.mime ? { mime: entry.mime } : {}),
      seedOnly:     seedOnlySet.has(entry.relativePath),
    }));

    const filesSummary: FilesSummary = {
      targetRoot:     targetCheck.targetRoot,
      targetSlug:     targetCheck.targetSlug,
      targetPath:     targetCheck.targetPath,
      fileCount:      validatedEntries.length,
      totalBytes,
      seedOnly:       resolvedSeedOnly,
      hasAppManifest,
      ...(appSummary ? { app: appSummary } : {}),
    };

    return {
      ok: true,
      slug:             effectiveSlug,
      targetRoot:       targetCheck.targetRoot,
      targetSlug:       targetCheck.targetSlug,
      targetPath:       targetCheck.targetPath,
      filesSummary,
      resolvedSeedOnly,
      hasAppManifest,
      ...(appSummary ? { appSummary } : {}),
      entries:          validatedEntries,
      totalBytes,
    };
  }

  private resolveSeedOnly(
    rawSeedOnly: readonly string[],
    allRelativePaths: readonly string[],
    entryMap: ReadonlyMap<string, FilesBundleInputEntry>,
    protectedAppPages: ReadonlySet<string>,
    errors: string[],
  ): string[] {
    const resolved = new Set<string>();

    for (const rawPattern of rawSeedOnly) {
      if (typeof rawPattern !== 'string' || !rawPattern.trim()) {
        errors.push('seedOnly entries must be non-empty relative paths or globs.');
        continue;
      }

      const pattern = rawPattern.trim();

      if (
        pattern.includes('\0') ||
        pattern.includes('\\') ||
        pattern.startsWith('/') ||
        pattern.endsWith('/') ||
        FilesBundleValidator.CONTROL_CHARS_RE.test(pattern) ||
        FilesBundleValidator.BIDI_CHARS_RE.test(pattern) ||
        FilesBundleValidator.PERCENT_ENCODED_TRAVERSAL_RE.test(pattern) ||
        pattern.split('/').some(seg => seg === '.' || seg === '..')
      ) {
        errors.push(`Invalid seedOnly pattern "${ pattern }".`);
        continue;
      }

      const hasGlob = pattern.includes('*') || pattern.includes('?');

      if (hasGlob) {
        const patternSegments = pattern.split('/');

        if (patternSegments.length > FilesBundleValidator.MAX_GLOB_SEGMENTS) {
          errors.push(`seedOnly glob "${ pattern }" exceeds maximum segment depth.`);
          continue;
        }

        const matched = allRelativePaths.filter(candidate => this.matchGlobPath(patternSegments, candidate.split('/')));

        if (matched.length === 0) {
          errors.push(`seedOnly glob "${ pattern }" did not match any file in the bundle.`);
          continue;
        }

        for (const matchPath of matched) {
          const forbiddenReason = this.forbiddenSeedOnlyReason(matchPath, protectedAppPages);

          if (forbiddenReason) {
            errors.push(`seedOnly glob "${ pattern }" matched forbidden file "${ matchPath }": ${ forbiddenReason }`);
            continue;
          }

          resolved.add(matchPath);
        }
      } else {
        const pathCheck = this.validateRelativePath(pattern);

        if (!pathCheck.ok) {
          errors.push(`Invalid seedOnly path "${ pattern }": ${ pathCheck.error }`);
          continue;
        }

        const forbiddenReason = this.forbiddenSeedOnlyReason(pattern, protectedAppPages);

        if (forbiddenReason) {
          errors.push(`seedOnly path "${ pattern }" is forbidden: ${ forbiddenReason }`);
          continue;
        }

        if (!entryMap.has(pattern)) {
          errors.push(`seedOnly path "${ pattern }" does not exist in the bundle.`);
          continue;
        }

        resolved.add(pattern);
      }
    }

    return [...resolved].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
  }

  private forbiddenSeedOnlyReason(relativePath: string, protectedAppPages: ReadonlySet<string>): string | null {
    const lower = relativePath.toLowerCase();
    const basenameLower = path.posix.basename(relativePath).toLowerCase();

    if (FilesBundleValidator.RESERVED_METADATA_LOWER.includes(basenameLower)) {
      return `reserved metadata file "${ basenameLower }" cannot be seedOnly.`;
    }

    if (protectedAppPages.has(lower)) {
      return `Files App entry/page "${ relativePath }" cannot be seedOnly.`;
    }

    return null;
  }

  /** Linear-time deterministic DP glob matcher over POSIX segments (`**`, `*`, `?`). */
  private matchGlobPath(patternSegments: readonly string[], pathSegments: readonly string[]): boolean {
    const pLen = patternSegments.length;
    const sLen = pathSegments.length;
    let dp: boolean[] = new Array<boolean>(sLen + 1).fill(false);

    dp[0] = true;

    for (let pi = 0; pi < pLen; pi++) {
      const segPattern = patternSegments[pi];
      const next: boolean[] = new Array<boolean>(sLen + 1).fill(false);

      if (segPattern === '**') {
        let matchedPrefix = false;

        for (let si = 0; si <= sLen; si++) {
          if (dp[si]) matchedPrefix = true;
          next[si] = matchedPrefix;
        }
      } else {
        for (let si = 0; si < sLen; si++) {
          if (dp[si] && this.matchSegmentWildcard(segPattern, pathSegments[si])) {
            next[si + 1] = true;
          }
        }
      }

      dp = next;
    }

    return dp[sLen];
  }

  /** O(n + m) two-pointer segment wildcard matcher supporting `*` and `?`. */
  private matchSegmentWildcard(pattern: string, text: string): boolean {
    let pi = 0;
    let ti = 0;
    let starIdx = -1;
    let matchIdx = 0;

    while (ti < text.length) {
      if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
        pi++;
        ti++;
      } else if (pi < pattern.length && pattern[pi] === '*') {
        starIdx = pi;
        matchIdx = ti;
        pi++;
      } else if (starIdx !== -1) {
        pi = starIdx + 1;
        matchIdx++;
        ti = matchIdx;
      } else {
        return false;
      }
    }

    while (pi < pattern.length && pattern[pi] === '*') {
      pi++;
    }

    return pi === pattern.length;
  }
}
