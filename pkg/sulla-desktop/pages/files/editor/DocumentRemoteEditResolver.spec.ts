// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { DocumentRemoteEditResolver } from './DocumentRemoteEditResolver';

const update = {
  writer: { name: 'agent-writer', kind: 'agent' },
  before: 'one two',
  after: 'ONE two',
};

describe('DocumentRemoteEditResolver', () => {
  // risk: data integrity — Keep mine removes the remote edit but preserves a non-overlapping local edit.
  it('keeps local text while reverting an independent remote edit', () => {
    expect(new DocumentRemoteEditResolver().keepMine(update, 'ONE TWO')).toBe('one TWO');
  });

  // risk: data integrity — Use Sulla's version applies the remote edit and keeps independent local text.
  it('applies the remote version while rebasing a non-overlapping local edit', () => {
    expect(new DocumentRemoteEditResolver().useSullaVersion(update, 'one TWO')).toEqual({ content: 'ONE TWO' });
  });

  // risk: data loss — overlapping edits must preserve local text separately instead of silently discarding it.
  it('preserves an overlapping local draft when Use Sulla’s version wins', () => {
    const overlapping = { ...update, before: 'abc', after: 'aXc' };

    expect(new DocumentRemoteEditResolver().keepMine(overlapping, 'aYc')).toBeNull();
    expect(new DocumentRemoteEditResolver().useSullaVersion(overlapping, 'aYc')).toEqual({ content: 'aXc', preservedDraft: 'aYc' });
  });

  // risk: data accuracy — the Show changes action must surface the exact single-range diff.
  it('reports removed and inserted text for the remote change', () => {
    expect(new DocumentRemoteEditResolver().diff(update.before, update.after)).toEqual({ removed: 'one', inserted: 'ONE' });
  });
});
