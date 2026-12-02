// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesCallerContext } from '../files/containerClient';

export const CODING_MANAGER_PROMPT_PATH = 'Use Cases/agents/coding-manager/prompt.md';
const PUBLICATION_ENDPOINT = '/v1/system/coding-manager-prompt/publication';

export interface CanonicalCodingManagerPromptSnapshot {
  readonly collectionId: string;
  readonly fileId: string;
  readonly path: typeof CODING_MANAGER_PROMPT_PATH;
  readonly publishedVersionId: string;
  readonly activeOccurrenceId: string;
  readonly decisionId: string;
  readonly requestId: string;
  readonly reviewedPublishedVersionId: string | null;
  readonly reviewedOccurrenceId: string;
  readonly content: string;
}

export interface CanonicalPromptFilesClient {
  request(path: string, context: FilesCallerContext, init?: RequestInit): Promise<Response>;
}

/** Reads only the Files-owned, Manage-authorized current publication receipt and its immutable bytes. */
export class CanonicalCodingManagerPromptReader {
  constructor(private readonly files: CanonicalPromptFilesClient) {}

  async read(context: FilesCallerContext): Promise<CanonicalCodingManagerPromptSnapshot | null> {
    try {
      const response = await this.files.request(PUBLICATION_ENDPOINT, context, {
        method: 'GET',
        headers: { accept: 'application/json' },
        cache: 'no-store',
      });
      if (!response.ok || response.status !== 200) return null;
      return this.parse(await response.json());
    } catch {
      // Unsupported endpoints, missing publication, denied Manage, and outages all preserve baseline.
      return null;
    }
  }

  private parse(value: unknown): CanonicalCodingManagerPromptSnapshot | null {
    if (!value || typeof value !== 'object') return null;
    const snapshot = value as Record<string, unknown>;
    const receipt = snapshot.receipt && typeof snapshot.receipt === 'object'
      ? snapshot.receipt as Record<string, unknown>
      : undefined;
    if (!receipt
      || !this.nonEmpty(snapshot.collectionId)
      || !this.nonEmpty(snapshot.fileId)
      || snapshot.path !== CODING_MANAGER_PROMPT_PATH
      || !this.nonEmpty(snapshot.publishedVersionId)
      || !this.nonEmpty(snapshot.activeOccurrenceId)
      || !this.nonEmpty(receipt.decisionId)
      || !this.nonEmpty(receipt.requestId)
      || !this.nonEmpty(receipt.reviewedOccurrenceId)
      || receipt.activeOccurrenceId !== snapshot.activeOccurrenceId
      || !(receipt.reviewedPublishedVersionId === null || typeof receipt.reviewedPublishedVersionId === 'string')
      || typeof snapshot.contentBase64 !== 'string') return null;

    let content: string;
    try {
      const bytes = Buffer.from(snapshot.contentBase64, 'base64');
      if (bytes.toString('base64') !== snapshot.contentBase64) return null;
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch {
      return null;
    }

    return Object.freeze({
      collectionId: snapshot.collectionId,
      fileId: snapshot.fileId,
      path: CODING_MANAGER_PROMPT_PATH,
      publishedVersionId: snapshot.publishedVersionId,
      activeOccurrenceId: snapshot.activeOccurrenceId,
      decisionId: receipt.decisionId,
      requestId: receipt.requestId,
      reviewedPublishedVersionId: receipt.reviewedPublishedVersionId,
      reviewedOccurrenceId: receipt.reviewedOccurrenceId,
      content,
    });
  }

  private nonEmpty(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
  }
}
