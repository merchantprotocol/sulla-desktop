// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';

import { FilesPreviewPathGuard } from '../FilesPreviewPathGuard';

import { FILES_APP_SAFE_DATA_EXTENSIONS } from '@pkg/shared/filesAppBridge';

export type FilesAppDataAccessMode = 'read' | 'write';

export type FilesAppRootFolderValidationResult =
  | { ok: true; rootFolder: string }
  | { ok: false; code: 'PATH_DENIED'; error: string };

export type FilesAppDataPathResult =
  | { ok: true; fullPath: string; relativePath: string; extension: string }
  | { ok: false; code: 'PATH_DENIED'; error: string };

export type FilesAppSubpathResult =
  | { ok: true; fullPath: string; relativePrefix: string }
  | { ok: false; code: 'PATH_DENIED'; error: string };

export type FilesAppAllowedPageResult =
  | { ok: true; fullPath: string; page: string }
  | { ok: false; code: 'PATH_DENIED'; error: string };

const CONTROL_CHARS_RE = /[\u0000-\u001F\u007F]/;
const URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;
const PERCENT_ENCODED_TRAVERSAL_RE = /%(?:25)*(?:2e|2f|5c|00)/i;
const DIRECT_HTML_EXT_RE = /\.(?:html|htm)$/i;

/**
 * Enforces strict non-root folder confinement, reserved-file blocking,
 * executable extension denylisting, safe data extension allowlisting, and
 * direct-child HTML page allowlisting for Sulla Files Apps.
 */
export class FilesAppPathPolicy {
  private readonly safeDataExtensions: ReadonlySet<string> = new Set<string>(
    FILES_APP_SAFE_DATA_EXTENSIONS,
  );

  private readonly reservedFilenames: ReadonlySet<string> = new Set<string>([
    '_sulla-app.yaml',
    '_sulla-app.yml',
    '_folder-metadata.yaml',
    '_folder-metadata.yml',
  ]);

  private readonly deniedExtensions: ReadonlySet<string> = new Set<string>([
    '.html',
    '.htm',
    '.xhtml',
    '.js',
    '.mjs',
    '.cjs',
    '.ts',
    '.tsx',
    '.jsx',
    '.svg',
    '.svgz',
    '.xml',
    '.wasm',
    '.css',
    '.sh',
    '.bash',
    '.zsh',
    '.bat',
    '.cmd',
    '.ps1',
    '.exe',
    '.dmg',
    '.app',
  ]);

  constructor(private readonly pathGuard: FilesPreviewPathGuard = new FilesPreviewPathGuard()) {}

  validateRootFolder(rootFolder: string): FilesAppRootFolderValidationResult {
    if (typeof rootFolder !== 'string' || rootFolder.length === 0) {
      return this.denied('Root folder must be a non-empty folder path');
    }

    if (rootFolder === '.' || rootFolder === '/' || rootFolder.startsWith('/') || rootFolder.endsWith('/')) {
      return this.denied('Root folder cannot be the collection root or have leading/trailing slashes');
    }

    if (rootFolder.includes('\\') || CONTROL_CHARS_RE.test(rootFolder)) {
      return this.denied('Root folder contains forbidden characters');
    }

    if (URL_SCHEME_RE.test(rootFolder) || PERCENT_ENCODED_TRAVERSAL_RE.test(rootFolder)) {
      return this.denied('Root folder contains forbidden URL or encoded traversal sequences');
    }

    const segments = rootFolder.split('/');

    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
        return this.denied('Root folder contains invalid or hidden path segments');
      }
    }

    const normalized = path.posix.normalize(rootFolder);

    if (normalized !== rootFolder || path.posix.isAbsolute(normalized)) {
      return this.denied('Root folder must be a normalized relative path');
    }

    if (segments[0].trim().toLowerCase() === 'use cases') {
      return this.denied('Files Apps are not permitted inside the "Use Cases" directory');
    }

    return { ok: true, rootFolder: normalized };
  }

  resolveDataPath(
    rootFolder: string,
    relativePath: string,
    mode: FilesAppDataAccessMode,
    allowedExtensions: readonly string[],
  ): FilesAppDataPathResult {
    const rootCheck = this.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      return rootCheck;
    }

    const relCheck = this.validateRelativePath(relativePath);

    if (!relCheck.ok) {
      return relCheck;
    }

    const encodedRelative = relCheck.segments.map((seg) => encodeURIComponent(seg)).join('/');
    const resolved = this.pathGuard.resolve(rootCheck.rootFolder, encodedRelative);

    if (!resolved || resolved === rootCheck.rootFolder || !resolved.startsWith(`${ rootCheck.rootFolder }/`)) {
      return this.denied('Path escapes the Files App root folder');
    }

    const normalizedRelative = resolved.slice(rootCheck.rootFolder.length + 1);
    const extCheck = this.validateDataFilename(normalizedRelative, mode, allowedExtensions);

    if (!extCheck.ok) {
      return extCheck;
    }

    return {
      ok:           true,
      fullPath:     resolved,
      relativePath: normalizedRelative,
      extension:    extCheck.extension,
    };
  }

  resolveSubpath(rootFolder: string, subpath?: string): FilesAppSubpathResult {
    const rootCheck = this.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      return rootCheck;
    }

    if (subpath === undefined || subpath === '') {
      return {
        ok:             true,
        fullPath:       rootCheck.rootFolder,
        relativePrefix: '',
      };
    }

    const relCheck = this.validateRelativePath(subpath);

    if (!relCheck.ok) {
      return relCheck;
    }

    const encodedRelative = relCheck.segments.map((seg) => encodeURIComponent(seg)).join('/');
    const resolved = this.pathGuard.resolve(rootCheck.rootFolder, encodedRelative);

    if (!resolved || resolved === rootCheck.rootFolder || !resolved.startsWith(`${ rootCheck.rootFolder }/`)) {
      return this.denied('Subpath escapes the Files App root folder');
    }

    return {
      ok:             true,
      fullPath:       resolved,
      relativePrefix: resolved.slice(rootCheck.rootFolder.length + 1),
    };
  }

  resolveAllowedPage(
    rootFolder: string,
    pageFilename: string,
    allowedPages: readonly string[],
  ): FilesAppAllowedPageResult {
    const rootCheck = this.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      return rootCheck;
    }

    if (typeof pageFilename !== 'string' || pageFilename.length === 0) {
      return this.denied('Page filename must be a non-empty string');
    }

    if (
      pageFilename.includes('/') ||
      pageFilename.includes('\\') ||
      pageFilename.includes('..') ||
      pageFilename.startsWith('.') ||
      CONTROL_CHARS_RE.test(pageFilename) ||
      URL_SCHEME_RE.test(pageFilename) ||
      PERCENT_ENCODED_TRAVERSAL_RE.test(pageFilename)
    ) {
      return this.denied('Page filename must be a direct-child HTML filename');
    }

    if (!DIRECT_HTML_EXT_RE.test(pageFilename)) {
      return this.denied('Page filename must end with .html or .htm');
    }

    if (!allowedPages.includes(pageFilename)) {
      return this.denied(`Page "${ pageFilename }" is not listed in the manifest allowed pages`);
    }

    const resolved = this.pathGuard.resolve(rootCheck.rootFolder, encodeURIComponent(pageFilename));
    const expectedPath = `${ rootCheck.rootFolder }/${ pageFilename }`;

    if (!resolved || resolved === rootCheck.rootFolder || resolved !== expectedPath) {
      return this.denied('Page path escapes the Files App root folder');
    }

    return {
      ok:       true,
      fullPath: resolved,
      page:     pageFilename,
    };
  }

  isAllowedPagePath(rootFolder: string, fullPath: string, allowedPages: readonly string[]): boolean {
    const relative = this.toRelativePath(rootFolder, fullPath);

    if (!relative) {
      return false;
    }

    return this.resolveAllowedPage(rootFolder, relative, allowedPages).ok;
  }

  toRelativePath(rootFolder: string, fullPath: string): string | null {
    const rootCheck = this.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      return null;
    }

    if (
      typeof fullPath !== 'string' ||
      fullPath.length === 0 ||
      fullPath.startsWith('/') ||
      fullPath.endsWith('/') ||
      fullPath.includes('\\') ||
      CONTROL_CHARS_RE.test(fullPath) ||
      URL_SCHEME_RE.test(fullPath) ||
      PERCENT_ENCODED_TRAVERSAL_RE.test(fullPath)
    ) {
      return null;
    }

    const segments = fullPath.split('/');

    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
        return null;
      }
    }

    const normalized = path.posix.normalize(fullPath);

    if (normalized !== fullPath || !normalized.startsWith(`${ rootCheck.rootFolder }/`)) {
      return null;
    }

    const relative = normalized.slice(rootCheck.rootFolder.length + 1);

    return relative.length > 0 ? relative : null;
  }

  isSafeDataFilename(relativePath: string, allowedExtensions: readonly string[]): boolean {
    const relCheck = this.validateRelativePath(relativePath);

    if (!relCheck.ok) {
      return false;
    }

    return this.validateDataFilename(relCheck.normalized, 'read', allowedExtensions).ok;
  }

  normalizeExtension(rawExtension: string): string | null {
    if (typeof rawExtension !== 'string') {
      return null;
    }

    const trimmed = rawExtension.trim().toLowerCase();

    if (!trimmed) {
      return null;
    }

    const normalized = trimmed.startsWith('.') ? trimmed : `.${ trimmed }`;

    return this.safeDataExtensions.has(normalized) ? normalized : null;
  }

  private validateRelativePath(
    relativePath: string,
  ): { ok: true; normalized: string; segments: string[] } | { ok: false; code: 'PATH_DENIED'; error: string } {
    if (typeof relativePath !== 'string' || relativePath.length === 0) {
      return this.denied('Relative path must be a non-empty string');
    }

    if (relativePath === '.' || relativePath.startsWith('/') || relativePath.endsWith('/')) {
      return this.denied('Relative path cannot be "." or have leading/trailing slashes');
    }

    if (relativePath.includes('\\') || CONTROL_CHARS_RE.test(relativePath)) {
      return this.denied('Relative path contains forbidden characters');
    }

    if (URL_SCHEME_RE.test(relativePath) || PERCENT_ENCODED_TRAVERSAL_RE.test(relativePath)) {
      return this.denied('Relative path contains forbidden URL or encoded traversal sequences');
    }

    const segments = relativePath.split('/');

    for (const segment of segments) {
      if (!segment || segment === '.' || segment === '..' || segment.startsWith('.')) {
        return this.denied('Relative path contains traversal or hidden path segments');
      }
    }

    const normalized = path.posix.normalize(relativePath);

    if (normalized !== relativePath || path.posix.isAbsolute(normalized)) {
      return this.denied('Relative path must be normalized');
    }

    return { ok: true, normalized, segments };
  }

  private validateDataFilename(
    normalizedRelative: string,
    mode: FilesAppDataAccessMode,
    allowedExtensions: readonly string[],
  ): { ok: true; extension: string } | { ok: false; code: 'PATH_DENIED'; error: string } {
    const basenameLower = path.posix.basename(normalizedRelative).toLowerCase();

    if (this.reservedFilenames.has(basenameLower)) {
      return this.denied(`Access to reserved file "${ basenameLower }" is forbidden`);
    }

    const ext = path.posix.extname(basenameLower).toLowerCase();

    if (!ext) {
      return this.denied('Data files must have an explicitly allowed extension');
    }

    if (this.deniedExtensions.has(ext)) {
      return this.denied(`Extension "${ ext }" is unconditionally denied`);
    }

    if (!this.safeDataExtensions.has(ext)) {
      return this.denied(`Extension "${ ext }" is not in the safe data extension allowlist`);
    }

    const normalizedAllowed = new Set<string>();

    for (const candidate of allowedExtensions) {
      const normalized = this.normalizeExtension(candidate);

      if (normalized) {
        normalizedAllowed.add(normalized);
      }
    }

    if (!normalizedAllowed.has(ext)) {
      return this.denied(`Extension "${ ext }" is not permitted for ${ mode } access`);
    }

    return { ok: true, extension: ext };
  }

  private denied(error: string): { ok: false; code: 'PATH_DENIED'; error: string } {
    return { ok: false, code: 'PATH_DENIED', error };
  }
}
