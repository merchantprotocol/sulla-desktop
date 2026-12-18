// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { FilesAppErrorCode, FilesAppSessionInfo } from '@pkg/shared/filesAppBridge';

/**
 * Typed navigation error preserving the main-process `FilesAppErrorCode`
 * (for example `PATH_DENIED` or `NOT_FOUND`) when `app.navigate` fails.
 */
export class FilesAppNavigationError extends Error {
  constructor(
    readonly code: FilesAppErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'FilesAppNavigationError';
  }
}

/**
 * Resolves relative page navigation targets and preserves query/hash suffixes
 * for Sulla Files App hosts without silently collapsing traversal or absolute
 * paths (those pass through raw so main-process policy fails closed).
 */
export class FilesAppPageNavigator {
  splitPageAndSuffix(rawPage: string): { pathname: string; suffix: string } {
    const trimmed = rawPage.trim();
    const queryOrHash = trimmed.search(/[?#]/);

    if (queryOrHash < 0) {
      return { pathname: trimmed, suffix: '' };
    }

    return {
      pathname: trimmed.slice(0, queryOrHash),
      suffix:   trimmed.slice(queryOrHash),
    };
  }

  resolveRelativePage(currentPage: string, rawHref: string): string {
    const { pathname, suffix } = this.splitPageAndSuffix(rawHref);

    if (!pathname) {
      return rawHref.trim();
    }

    // Fail closed: preserve leading `/` so main-process FilesAppPathPolicy
    // rejects absolute-style paths with PATH_DENIED instead of stripping `/`.
    if (pathname.startsWith('/')) {
      return `${ pathname }${ suffix }`;
    }

    const baseParts = currentPage.split('/').filter(Boolean);

    baseParts.pop();

    for (const segment of pathname.split('/')) {
      if (!segment || segment === '.') {
        continue;
      }

      if (segment === '..') {
        // Fail closed: preserve raw traversal when `..` would underflow the
        // app root folder so main-process policy rejects it with PATH_DENIED.
        if (baseParts.length === 0) {
          return `${ pathname }${ suffix }`;
        }

        baseParts.pop();
        continue;
      }

      baseParts.push(segment);
    }

    if (baseParts.length === 0) {
      return `${ pathname }${ suffix }`;
    }

    return `${ baseParts.join('/') }${ suffix }`;
  }

  withPreservedQueryHash(session: FilesAppSessionInfo, fallbackSuffix = ''): string {
    const baseUrl = session.previewUrl;

    if (!baseUrl) {
      return '';
    }

    if (baseUrl.includes('?') || baseUrl.includes('#')) {
      return baseUrl;
    }

    const queryPart = session.query
      ? (session.query.startsWith('?') ? session.query : `?${ session.query }`)
      : '';
    const hashPart = session.hash
      ? (session.hash.startsWith('#') ? session.hash : `#${ session.hash }`)
      : '';
    const suffix = `${ queryPart }${ hashPart }` || fallbackSuffix;

    return suffix ? `${ baseUrl }${ suffix }` : baseUrl;
  }
}
