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
  /** Rendered diff: folded, then capped at the row budget. */
  segments: PublishDiffSegment[];
  /** Diff rows past the cap, and how many of those are changes; shown as "N more changes · Open full size". */
  moreRows: number;
  moreChanges: number;
  /** Set when the diff couldn't be built; the card shows the full draft instead. */
  diffNotice: string;
  key: string;
}

/** Loads the exact draft version and, when one exists, the published version it replaces. */
export class PublishApprovalContentController {
  readonly state: PublishContentState = reactive({
    loading: false, draft: null, diff: null, segments: [], moreRows: 0, moreChanges: 0, diffNotice: '', key: '',
  }) as PublishContentState;

  private generation = 0;

  constructor(
    private readonly loader: PublishDraftLoader,
    private readonly differ = new PublishLineDiffer(),
    private readonly folder = new PublishDiffFolder(),
    /** Most diff rows rendered at once, so a huge change can't freeze the card. */
    private readonly rowCap = 2_000,
  ) {}

  async load(view: Pick<PublishApprovalView, 'fileId' | 'versionId' | 'publishedVersionId'>, force = false): Promise<void> {
    const key = `${ view.fileId }:${ view.versionId }:${ view.publishedVersionId ?? '' }`;
    if (!force && key === this.state.key && (this.state.loading || this.state.draft)) return;
    const generation = ++this.generation;
    this.state.key = key;
    this.state.loading = true;
    let draft: PublishDraftDocument;
    let diff: PublishLineDiff | null = null;
    let segments: PublishDiffSegment[] = [];
    let notice = '';
    try {
      draft = await this.loader.load({ fileId: view.fileId, versionId: view.versionId });
      if (draft.state === 'ready' && 'text' in draft && view.publishedVersionId && view.publishedVersionId !== view.versionId) {
        try {
          const published = await this.loader.load({ fileId: view.fileId, versionId: view.publishedVersionId });
          // Without a readable published version the card shows the full draft rather than an empty diff.
          if (published.state === 'ready' && 'text' in published) {
            diff = this.differ.diff(published.text, draft.text);
            segments = this.folder.fold(diff.rows);
          }
        } catch {
          diff = null;
          segments = [];
          notice = 'The changes are too large to show here, so this is the full draft.';
        }
      }
    } catch {
      draft = { state: 'unavailable', reason: 'failed', message: 'The draft could not be loaded. Check your connection and try again.' };
    } finally {
      if (generation === this.generation) this.state.loading = false;
    }
    if (generation !== this.generation) return;
    const capped = this.folder.cap(segments, this.rowCap);
    this.state.draft = draft;
    this.state.diff = diff;
    this.state.segments = capped.segments;
    this.state.moreRows = capped.moreRows;
    this.state.moreChanges = capped.moreChanges;
    this.state.diffNotice = notice;
  }

  defaultMode(): PublishViewMode {
    return this.state.diff ? 'changes' : 'full';
  }

  /** True only when this exact draft version was loaded well enough for a human to judge it. */
  draftReady(): boolean {
    return this.loader.approvable(this.state.draft);
  }

  /** Opens a folded run, at most one row budget at a time; the rest stays folded below. */
  expandGap(index: number): void {
    const segment = this.state.segments[index];
    if (segment?.type !== 'gap') return;
    const remainingBudget = Math.max(0, this.rowCap - this.state.segments.length);
    if (remainingBudget === 0) return;
    const shown = segment.rows.slice(0, remainingBudget).map(row => ({ type: 'row' as const, row }));
    const rest = segment.rows.slice(shown.length);
    const replacement: PublishDiffSegment[] = rest.length ? [...shown, { type: 'gap', rows: rest }] : shown;
    this.state.segments = [...this.state.segments.slice(0, index), ...replacement, ...this.state.segments.slice(index + 1)];
  }
}
