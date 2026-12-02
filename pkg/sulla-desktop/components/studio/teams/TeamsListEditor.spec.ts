// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { TeamsListEditor } from './TeamsListEditor';

describe('Teams list edit availability', () => {
  it('allows a Files-backed lead to edit and explains when every listed lead is non-editable', () => {
    // risk: silently hiding required team-edit eligibility and leaving the user unable to diagnose it
    const teams = [
      { leadSlug: 'files-lead', memberSlugs: ['member'] },
      { leadSlug: 'built-in-lead', memberSlugs: ['member'] },
    ];
    const editor = new TeamsListEditor([
      { slug: 'files-lead', name: 'Files Lead', enabled: true, editVersionId: 'version-1' },
      { slug: 'built-in-lead', name: 'Built-in Lead', enabled: true },
    ], {});

    const filesBacked = editor.editAvailability(teams[0]);
    const builtIn = editor.editAvailability(teams[1]);

    expect(filesBacked.canEdit).toBe(true);
    expect(filesBacked.reason).toBeNull();
    expect(builtIn.canEdit).toBe(false);
    expect(builtIn.reason).toBeTruthy();
    expect(editor.editUnavailableReason([teams[1]])).toBe(builtIn.reason);
    expect(editor.editUnavailableReason([teams[0]])).toBeUndefined();
    expect(editor.editUnavailableReason(teams)).toBeUndefined();
  });
});
