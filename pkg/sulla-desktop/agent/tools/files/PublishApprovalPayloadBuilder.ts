// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { UseCaseKind } from '@pkg/shared/publishApproval';
import { PublishApprovalLabels } from './PublishApprovalLabels';

export interface PublishApprovalPayloadInput {
  requestId: string;
  fileId: string;
  versionId: string;
  path: string;
  draftContentBase64?: string;
  publishedVersionId: string | null;
  publishedContentBase64?: string;
  reason: string | null;
  publicationReview?: DecisionReview;
}

export interface DecisionReview {
  receiptCapability:'exact-v1';
  collectionId:string;
  path:string;
  publishedVersionId:string | null;
  activeOccurrenceId:string;
}

export interface PublishApprovalPayload extends Record<string, unknown> {
  filesPublishRequestId: string;
  fileId: string;
  versionId: string;
  path: string;
  itemName: string;
  itemKind: UseCaseKind | null;
  draftVersionLabel: string;
  publishedVersionId: string | null;
  publishedVersionLabel: string | null;
  reason: string | null;
  publicationReview?: DecisionReview;
}

/** Builds metadata-only approval payloads from Files version descriptors. */
export class PublishApprovalPayloadBuilder {
  private static readonly USE_CASES: Record<string, UseCaseKind> = {
    agents: 'agent', skills: 'skill', workflows: 'workflow', functions: 'function', recipes: 'recipe',
  };
  private static readonly UNTITLED_FILE = 'Untitled file';

  constructor(private readonly labels: PublishApprovalLabels = new PublishApprovalLabels()) {}

  async build(input: PublishApprovalPayloadInput): Promise<PublishApprovalPayload> {
    const useCase = /^(?:Sulla\/)?Use Cases\/(agents|skills|workflows|functions|recipes)\/([^/]+)/.exec(input.path);
    const filename = input.path.split('/').filter(Boolean).at(-1) ?? input.path;
    const rawItemName = useCase?.[2] ?? filename.replace(/\.[^.]+$/, '');
    const itemName = this.labels.itemName(rawItemName) || PublishApprovalPayloadBuilder.UNTITLED_FILE;
    // Manifest versions are agent-written: only a plain version token reaches the title.
    const draftVersionLabel = this.labels.draftVersion(await this.versionLabel(input.path, input.draftContentBase64));
    const publishedVersionLabel = input.publishedVersionId
      ? this.labels.version(await this.versionLabel(input.path, input.publishedContentBase64))
      : null;

    return {
      filesPublishRequestId: input.requestId,
      fileId: input.fileId,
      versionId: input.versionId,
      path: input.path,
      itemName,
      itemKind: useCase ? PublishApprovalPayloadBuilder.USE_CASES[useCase[1]] : null,
      draftVersionLabel,
      publishedVersionId: input.publishedVersionId,
      publishedVersionLabel,
      reason: input.reason,
      ...(input.publicationReview ? { publicationReview:input.publicationReview } : {}),
    };
  }

  private async versionLabel(path: string, contentBase64?: string): Promise<string | null> {
    if (!contentBase64 || !/\.(?:ya?ml|json)$/i.test(path)) return null;
    try {
      const content = Buffer.from(contentBase64, 'base64').toString('utf8');
      const manifest = /\.json$/i.test(path) ? JSON.parse(content) : (await import('yaml')).parse(content);
      const version = manifest?.version ?? manifest?.metadata?.version;
      if (version === undefined || version === null || String(version).trim() === '') return null;
      const label = String(version).trim();
      return label.startsWith('v') ? label : `v${ label }`;
    } catch {
      return null;
    }
  }
}
