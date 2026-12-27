// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { WorkspaceResetGate } from '@pkg/agent/services/workspaces/WorkspaceConcurrency';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

describe('WorkspaceResetGate reentrancy', () => {
  // Story: no lost work: a branch test run that ensures/attaches inside itself must not deadlock against a reset that closed in between
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: nested enter waiting on a reset that waits for the outer reader (deadlock)
  it('a nested enter inside withReader does not wait while the reset is closing', async() => {
    const gate = new WorkspaceResetGate();
    let nestedEntered = false;
    let resetRan = false;
    let closePromise!: Promise<() => void>;
    await gate.withReader('acme/widgets', async() => {
      closePromise = gate.close('acme/widgets').then((reopen) => { resetRan = true; return reopen });
      await tick();
      expect(gate.isResetting('acme/widgets')).toBe(true);
      expect(resetRan).toBe(false); // writer waits for the outer reader
      const release = await gate.enter('acme/widgets');
      nestedEntered = true;
      release();
    });
    expect(nestedEntered).toBe(true);
    const reopen = await closePromise;
    expect(resetRan).toBe(true);
    reopen();
  });

  // Story: no lost work: work left running after its reader finished waits for the reset like any other reader
  // Asked: 2026-12-23 · Source: Jonathon, shared-workspaces BRIEF.md
  // Catches: a dead token letting an un-awaited task slip into a workspace that is being reset
  it('a dead token waits for the reset; other repos are unaffected', async() => {
    const gate = new WorkspaceResetGate();
    let late!: () => Promise<() => void>;
    await gate.withReader('acme/widgets', async() => { late = () => gate.enter('acme/widgets') });
    const reopen = await gate.close('acme/widgets');
    let entered = false;
    const pending = late().then((release) => { entered = true; return release });
    await tick();
    expect(entered).toBe(false);
    (await gate.enter('acme/other'))();
    reopen();
    (await pending)();
    expect(entered).toBe(true);
  });
});
