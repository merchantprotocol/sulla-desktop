// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { WorkspaceLaunchFieldsValidator } from '@pkg/agent/tools/agents/WorkspaceLaunchFieldsValidator';

const v = new WorkspaceLaunchFieldsValidator();

describe('WorkspaceLaunchFieldsValidator.validate', () => {
  // Story: W8 shared and sandboxed coexist on one repo; one writer per branch needs one canonical repo name
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('canonicalizes repo URLs and owner/name to the same lowercase owner/name, with a valid branch', () => {
    const url = v.validate({ repo: 'https://github.com/Acme/Widgets', branch: ' feat/x ' });
    expect(url).toEqual({ ok: true, fields: { repo: 'acme/widgets', branch: 'feat/x' }, notes: [] });
    const short = v.validate({ repo: 'Acme/Widgets', workspace: 'code' });
    expect(short).toEqual({ ok: true, fields: { repo: 'acme/widgets', workspace: 'code' }, notes: [] });
  });

  // Story: sandboxing stays: nothing supplied means nothing changes for existing launches
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it('no fields supplied gives empty fields', () => {
    expect(v.validate({})).toEqual({ ok: true, fields: {}, notes: [] });
  });

  // Story: one writer per branch / no lost work: bad targets never reach the workspace launcher
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  it.each([
    [{ repo: 'acme/widgets', branch: 'bad branch;rm -rf' }, /branch/],
    [{ repo: 'acme/widgets', branch: 42 }, /branch must be a string/],
    [{ repo: 123 }, /repo must be/],
    [{ repo: 'not a repo' }, /repo/],
    [{ repo: 'acme/widgets', workspace: 'shared' }, /workspace must be code or none/],
  ])('rejects %j', (input, message) => {
    const r = v.validate(input as any);
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(message);
  });
});

describe('WorkspaceLaunchFieldsValidator absent and ignored fields', () => {
  // Story: sandboxing stays: callers that send null/blank fields still launch exactly as before
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a spawn failing because a caller sent empty repo/branch/workspace
  it('treats null and blank strings as not supplied', () => {
    expect(v.validate({ repo: null, branch: '  ', workspace: '' } as any)).toEqual({ ok: true, fields: {}, notes: [] });
    expect(v.validate({ repo: '   ' } as any)).toEqual({ ok: true, fields: {}, notes: [] });
  });

  // Story: one writer per branch: a branch without a repo cannot name a shared branch, so it is ignored with a note, not an error
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a branch without a repo leaking into fields (or failing the spawn)
  it('ignores a branch without a repo and says so', () => {
    const r = v.validate({ branch: 'main' });
    expect(r.ok).toBe(true);
    expect((r as any).fields).toEqual({});
    expect((r as any).notes).toHaveLength(1);
  });
});
