// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LifecycleHttpError } from './LifecycleHttpError.js';

import type { DocumentPublicationService } from './DocumentPublicationService.js';
import type pg from 'pg';

export interface ImmutablePromptVersion {
  buffer:Buffer;
  fileId:string;
  versionId:string;
}

export interface ImmutablePromptVersionReader {
  read(fileId:string, versionId:string):Promise<ImmutablePromptVersion | undefined>;
}

/** Captures the authorized current receipt first, then reads bytes by its immutable version identity. */
export class CanonicalPromptSnapshotReader {
  constructor(
    private readonly publication:DocumentPublicationService,
    private readonly versions:ImmutablePromptVersionReader,
  ) {}

  async read(authorize:(client:pg.PoolClient, fileId:string)=>Promise<unknown>):Promise<{ snapshot:any; content:Buffer } | null> {
    const snapshot = await this.publication.readCanonicalCodingManagerPrompt(authorize);
    if (!snapshot) return null;
    const version = await this.versions.read(snapshot.file_id, snapshot.published_version_id);
    if (!version || version.fileId !== snapshot.file_id || version.versionId !== snapshot.published_version_id) {
      throw LifecycleHttpError.of(404, 'approved prompt version is unavailable');
    }
    return { snapshot, content:version.buffer };
  }
}
