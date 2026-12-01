// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { PublishApprovalContentController } from '@pkg/pages/chat/services/publishApproval/PublishApprovalContentController';
import { PublishDraftLoader, type PublishDraftContentReader, type PublishDraftFileRecord } from '@pkg/pages/chat/services/publishApproval/PublishDraftContent';

const encoder = new TextEncoder();

/** Synthetic Files: one file record, its listed versions and the bytes of each version. */
class FakeFiles implements PublishDraftContentReader {
  readonly reads: string[] = [];
  fileError: Error | null = null;
  /** Versions Files lists in history; defaults to every version that has bytes. */
  listed: string[] | null = null;

  constructor(
    private readonly record: PublishDraftFileRecord,
    private readonly versions: Record<string, string>,
  ) {}

  async file(): Promise<PublishDraftFileRecord> {
    if (this.fileError) throw this.fileError;
    return this.record;
  }

  async versionIds(): Promise<string[]> {
    return this.listed ?? Object.keys(this.versions);
  }

  async read(_fileId: string, versionId: string): Promise<{ mime: string; data: Uint8Array }> {
    this.reads.push(versionId);
    const text = this.versions[versionId];
    if (text === undefined) throw new Error('Files content failed (404)');
    return { mime: 'text/markdown', data: encoder.encode(text) };
  }
}

const SKILL = 'Use Cases/skills/synthetic-skill/SKILL.md';

function controllerFor(files: FakeFiles): PublishApprovalContentController {
  return new PublishApprovalContentController(new PublishDraftLoader(files));
}

describe('publish approval draft gate', () => {
  it('classifies by the path Files returns, even when the request carried no path', async() => {
    // risk: consent — Approve may only unlock for the exact version Files confirmed and rendered.
    const files = new FakeFiles({ id: 'file-1', path: SKILL, deleted: false }, { 'version-3': '# Synthetic skill\n' });
    const content = controllerFor(files);
    expect(content.draftReady()).toBe(false);
    await content.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(content.state.draft).toMatchObject({ state: 'ready', path: SKILL, kind: 'markdown' });
    expect(files.reads).toEqual(['version-3']);
    expect(content.draftReady()).toBe(true);
  });

  it('never unlocks Approve for a file outside Use Cases and never reads its bytes', async() => {
    // risk: consent + privacy — no blind approval, and files outside Use Cases are never rendered inline.
    const files = new FakeFiles({ id: 'file-1', path: 'Projects/private/notes.md', deleted: false }, { 'version-3': 'synthetic' });
    const content = controllerFor(files);
    await content.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(content.state.draft).toMatchObject({ state: 'unsupported', reason: 'outside-use-cases' });
    expect(files.reads).toEqual([]);
    expect(content.draftReady()).toBe(false);
  });

  it('keeps Approve locked when the exact version is gone or Files cannot be reached', async() => {
    // risk: consent — a deleted version, a deleted file or a failed lookup must never look approvable.
    // The bytes are still readable, but Files no longer lists the version: it must not be shown as that draft.
    const goneFiles = new FakeFiles({ id: 'file-1', path: SKILL, deleted: false }, { 'version-2': 'older', 'version-3': 'stale bytes' });
    goneFiles.listed = ['version-2'];
    const gone = controllerFor(goneFiles);
    await gone.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(gone.state.draft).toMatchObject({ state: 'unavailable', reason: 'missing' });
    expect(gone.draftReady()).toBe(false);

    const trashed = controllerFor(new FakeFiles({ id: 'file-1', path: SKILL, deleted: true }, { 'version-3': 'x' }));
    await trashed.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(trashed.draftReady()).toBe(false);

    const offlineFiles = new FakeFiles({ id: 'file-1', path: SKILL, deleted: false }, { 'version-3': 'x' });
    offlineFiles.fileError = new Error('socket hang up');
    const offline = controllerFor(offlineFiles);
    await offline.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(offline.state).toMatchObject({ loading: false, draft: { state: 'unavailable', reason: 'failed' } });
    expect(offline.draftReady()).toBe(false);
  });

  it('lets a confirmed binary Use Case file be approved from its chip', async() => {
    // risk: consent — a file type the card can't render is still approvable once Files confirms the version.
    const files = new FakeFiles({ id: 'file-1', path: 'Use Cases/recipes/synthetic/bundle.zip', deleted: false }, { 'version-3': 'PK' });
    const content = controllerFor(files);
    await content.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: null });
    expect(content.state.draft).toMatchObject({ state: 'unsupported', reason: 'file-type' });
    expect(content.draftReady()).toBe(true);
  });

  it('diffs a near-limit draft of many short lines without throwing, and caps the rendered rows', async() => {
    // risk: data accuracy — a huge change must still show its diff, never stick on "Loading" or crash the card.
    // 524k one-byte lines: just under the 512 KiB text limit, and past the engine's spread-argument limit
    // even on a worker thread's larger stack (the renderer's main thread fails at ~125k).
    const added = 524_000;
    const files = new FakeFiles({ id: 'file-1', path: SKILL, deleted: false }, { 'version-2': 'title\n', 'version-3': `title\n${ '\n'.repeat(added) }` });
    const content = controllerFor(files);
    await content.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: 'version-2' });
    expect(content.state.loading).toBe(false);
    expect(content.state.diffNotice).toBe('');
    expect(content.state.diff).toMatchObject({ added, removed: 0 });
    expect(content.state.segments).toHaveLength(2_000);
    expect(content.state.moreChanges).toBe(added - 1_999);
    expect(content.defaultMode()).toBe('changes');
    expect(content.draftReady()).toBe(true);
  });

  it('keeps gap expansion within the global render cap when the diff is already full', async() => {
    // risk: large-DOM — expanding one large unchanged gap must not add another rowCap worth of DOM rows.
    // The shared block becomes one large folded gap between two changed blocks, with five changed rows
    // already beyond the 2,000-segment cap. Every segment is one rendered row, including a gap button.
    const shared = Array.from({ length: 1_000 }, (_, index) => `shared-${ index }`);
    const addedBefore = Array.from({ length: 1_000 }, (_, index) => `before-${ index }`);
    const addedAfter = Array.from({ length: 1_000 }, (_, index) => `after-${ index }`);
    const files = new FakeFiles({ id: 'file-1', path: SKILL, deleted: false }, {
      'version-2': shared.join('\n'),
      'version-3': [...addedBefore, ...shared, ...addedAfter].join('\n'),
    });
    const content = controllerFor(files);
    await content.load({ fileId: 'file-1', versionId: 'version-3', publishedVersionId: 'version-2' });

    expect(content.state.segments).toHaveLength(2_000);
    const omittedRows = content.state.moreRows;
    const omittedChanges = content.state.moreChanges;
    expect(omittedRows).toBeGreaterThan(0);
    expect(content.state.moreChanges).toBeGreaterThan(0);
    const gapIndex = content.state.segments.findIndex(segment => segment.type === 'gap' && segment.rows.length > 500);
    expect(gapIndex).toBeGreaterThanOrEqual(0);

    content.expandGap(gapIndex);

    expect(content.state.segments).toHaveLength(2_000);
    expect(content.state.segments.length).toBeLessThanOrEqual(2_000);
    expect(content.state.moreRows).toBe(omittedRows);
    expect(content.state.moreChanges).toBe(omittedChanges);
  });
});
