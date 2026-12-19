// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import { FilesAppPathPolicy } from './FilesAppPathPolicy';

/**
 * Deterministic scope ID resolver for Sulla Files Apps.
 * Produces the 16-hex-character SHA-256 prefix over
 * `${authorityId}\0${collectionId}\0${rootFolder}` so scoped chat history
 * (`files-app:<scopeId>:<threadKey>`) and rate-limit buckets remain stable
 * across sessions and manifest edits.
 */
export class FilesAppScopeIdResolver {
  constructor(private readonly pathPolicy: FilesAppPathPolicy = new FilesAppPathPolicy()) {}

  resolve(authorityId: string, collectionId: string, rootFolder: string): string {
    const normalizedAuthority = this.validateIdentifier(authorityId, 'authorityId');
    const normalizedCollection = this.validateIdentifier(collectionId, 'collectionId');
    const rootCheck = this.pathPolicy.validateRootFolder(rootFolder);

    if (!rootCheck.ok) {
      throw new Error(rootCheck.error);
    }

    return createHash('sha256')
      .update(`${ normalizedAuthority }\0${ normalizedCollection }\0${ rootCheck.rootFolder }`)
      .digest('hex')
      .slice(0, 16);
  }

  private validateIdentifier(value: string, fieldName: string): string {
    if (typeof value !== 'string') {
      throw new Error(`${ fieldName } must be a non-empty string without NUL bytes`);
    }

    const trimmed = value.trim();

    if (!trimmed || trimmed.includes('\0')) {
      throw new Error(`${ fieldName } must be a non-empty string without NUL bytes`);
    }

    return trimmed;
  }
}
