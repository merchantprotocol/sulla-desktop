// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { reactive } from 'vue';

import type { PublishApprovalView } from '@pkg/shared/publishApproval';

import type { PublishDraftDocument, PublishDraftLoader } from './PublishDraftContent';
import { PublishDiffFolder, PublishLineDiffer, type PublishDiffSegment, type PublishLineDiff } from './PublishLineDiffer';

export type PublishViewMode = 'changes' | 'full';

export interface PublishContentState {
  loading: boolean;
  draft: PublishDraftDocument | null;
  diff: PublishLineDiff | null;
  segments: PublishDiffSegment[];
  key: string;
}

/** Loads the exact draft version and, when one exists, the published version it replaces. */
export class PublishApprovalContentController {
  readonly state: PublishContentState = reactive({ loading: false, draft: null, diff: null, segments: [], key: '' }) as PublishContentState;
  private generation = 0;

  constructor(
    private readonly loader: PublishDraftLoader,
    private readonly differ = new PublishLineDiffer(),
    private readonly folder = new PublishDiffFolder(),
  ) {}

  async load(view: Pick<PublishApprovalView, 'fileId' | 'versionId' | 'path' | 'publishedVersionId'>, force = false): Promise<void> {
    const key = `${ view.fileId }:${ view.versionId }:${ view.publishedVersionId ?? '' }:${ view.path }`;
    if (!force && key === this.state.key && (this.state.loading || this.state.draft)) return;
    const generation = ++this.generation;
    this.state.key = key;
    this.state.loading = true;
    const draft = await this.loader.load({ fileId: view.fileId, versionId: view.versionId, path: view.path });
    let diff: PublishLineDiff | null = null;
    if (draft.state === 'ready' && 'text' in draft && view.publishedVersionId && view.publishedVersionId !== view.versionId) {
      const published = await this.loader.load({ fileId: view.fileId, versionId: view.publishedVersionId, path: view.path });
      // Without a readable published version the card shows the full draft rather than an empty diff.
      if (published.state === 'ready' && 'text' in published) diff = this.differ.diff(published.text, draft.text);
    }
    if (generation !== this.generation) return;
    this.state.draft = draft;
    this.state.diff = diff;
    this.state.segments = diff ? this.folder.fold(diff.rows) : [];
    this.state.loading = false;
  }

  defaultMode(): PublishViewMode {
    return this.state.diff ? 'changes' : 'full';
  }

  draftReady(): boolean {
    return this.state.draft !== null && (this.state.draft.state === 'ready' || this.state.draft.state === 'unsupported');
  }

  expandGap(index: number): void {
    const segment = this.state.segments[index];
    if (segment?.type !== 'gap') return;
    this.state.segments.splice(index, 1, ...segment.rows.map(row => ({ type: 'row' as const, row })));
  }
}
