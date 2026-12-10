// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { GuestWorkspaceCleanupInspector, RETAINED_WORKSPACE_REASON } from '../../../services/GuestWorkspaceCleanupInspector';

const AGENTS = '/mnt/data/sulla/runtime/agents';
const CONVERSATIONS = '/mnt/data/sulla/runtime/conversations';

function inspector() {
  return new GuestWorkspaceCleanupInspector({ ephemeralRoot: AGENTS, persistentRoot: CONVERSATIONS });
}

describe('container workspace cleanup decision', () => {
  it('keeps a persistent conversation workspace without flagging it as a recovery workspace', async() => {
    // risk: deleting old conversation workspaces that the manual cleanup UI still owns
    const decision = await inspector().inspect(`${ CONVERSATIONS }/0123abcd/workspace`);

    expect(decision).toEqual({ remove: false, persistent: true, reason: RETAINED_WORKSPACE_REASON });
  });

  it('leaves every legacy job workspace for the manual Storage & cleanup UI', async() => {
    // risk: automatic cleanup deletes old VM workspaces that have not been published
    const decision = await inspector().inspect(`${ AGENTS }/repo-branch-job-1-0-abcdEFGH`);
    expect(decision).toEqual({ remove: false, persistent: false, reason: RETAINED_WORKSPACE_REASON });
  });

  it('refuses a workspace outside both runtime roots', async() => {
    // risk: cleanup reaching outside the bounded guest runtime
    await expect(inspector().inspect('/mnt/data/sulla/runtime/agents-evil/x')).rejects.toThrow('outside the agent workspace roots');
    await expect(inspector().inspect(`${ AGENTS }/../conversations`)).rejects.toThrow('outside the agent workspace roots');
  });
});
