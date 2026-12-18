// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

export interface FilesPreviewRootFastPathOptions {
  rootFileId?:      string;
  rootCacheEpoch?:  number;
  rootFileIdTtlMs?: number;
}

export interface FilesPreviewBinding {
  collectionId:         string;
  rootFolder:           string;
  rootDocument:         string;
  expiresAt:            number;
  filesApp?:            boolean;
  rootFileId?:          string;
  rootCacheEpoch?:      number;
  rootFileIdExpiresAt?: number;
}

export class FilesPreviewTokenRegistry {
  static readonly DEFAULT_ROOT_FILE_ID_TTL_MS = 10_000;

  private readonly bindings = new Map<string, FilesPreviewBinding>();

  constructor(
    private readonly now:() => number = () => Date.now(),
    private readonly ttlMs = 60 * 60_000,
    private readonly rootFileIdTtlMs = FilesPreviewTokenRegistry.DEFAULT_ROOT_FILE_ID_TTL_MS,
  ) {}

  issue(
    collectionId:string,
    rootFolder:string,
    rootDocument:string,
    filesApp?:boolean,
    rootBinding?:FilesPreviewRootFastPathOptions,
  ):string {
    const token = randomUUID();
    const issuedAt = this.now();
    const hasRootFastPath = Boolean(rootBinding?.rootFileId) && typeof rootBinding?.rootCacheEpoch === 'number';
    const fastPathTtlMs = rootBinding?.rootFileIdTtlMs ?? this.rootFileIdTtlMs;
    this.bindings.set(token, {
      collectionId,
      rootFolder,
      rootDocument,
      expiresAt: issuedAt + this.ttlMs,
      ...(filesApp ? { filesApp: true } : {}),
      ...(hasRootFastPath ? {
        rootFileId:          rootBinding!.rootFileId,
        rootCacheEpoch:      rootBinding!.rootCacheEpoch,
        rootFileIdExpiresAt: issuedAt + fastPathTtlMs,
      } : {}),
    });
    return token;
  }

  resolve(token:string):FilesPreviewBinding | undefined {
    const binding = this.bindings.get(token);
    if (!binding || binding.expiresAt <= this.now()) { this.bindings.delete(token); return undefined }
    binding.expiresAt = this.now() + this.ttlMs;
    return binding;
  }

  peek(token:string):FilesPreviewBinding | undefined {
    return this.bindings.get(token);
  }

  currentTime():number {
    return this.now();
  }

  clearRootFastPath(token:string):void {
    const binding = this.bindings.get(token);
    if (!binding) return;
    delete binding.rootFileId;
    delete binding.rootCacheEpoch;
    delete binding.rootFileIdExpiresAt;
  }

  revoke(token:string):void { this.bindings.delete(token) }
}
