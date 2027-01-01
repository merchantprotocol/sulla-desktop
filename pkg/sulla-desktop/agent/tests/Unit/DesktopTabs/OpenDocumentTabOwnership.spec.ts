// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// D2 (PR #5021) renderer half: openDocumentTab records the agent opener only on a Paper tab it creates.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    on: vi.fn(), once: vi.fn(), send: vi.fn(), sendSync: vi.fn(), invoke: vi.fn(() => Promise.resolve([])),
    removeListener: vi.fn(), removeAllListeners: vi.fn(),
  },
}));

import { openDocumentTab, useBrowserTabs } from '@pkg/composables/useBrowserTabs';

describe('openDocumentTab agent opener (D2)', () => {
  // Story: S6 agent-opened Files tabs are agent-owned; a reused human Paper tab stays human-owned
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an agent files/open stamping its opener onto the human's already-open Paper tab (making it agent-closable)
  it('stamps the opener on a newly created Paper tab but never on a reused human one', () => {
    const { tabs, createTab } = useBrowserTabs();
    const human = createTab('about:blank', { mode: 'paper', title: 'notes.md', documentFile: { fileId: 'human-file', path: 'Notes/notes.md', collectionId: 'c-1' } as any });

    const reused = openDocumentTab({ fileId: 'human-file', path: 'Notes/notes.md', collectionId: 'c-1' } as any, false, { callerId: 'job-a#0' });
    expect(reused.id).toBe(human.id);
    expect(tabs.find(tab => tab.id === human.id)?.agentOpener).toBeUndefined();

    const created = openDocumentTab({ fileId: 'agent-file', path: 'Projects/qa/plan.md', collectionId: 'c-1' } as any, false, { callerId: 'job-a#0' });
    expect(created.id).not.toBe(human.id);
    expect(created.agentOpener).toEqual({ callerId: 'job-a#0' });

    const plain = openDocumentTab({ fileId: 'human-new', path: 'Notes/new.md', collectionId: 'c-1' } as any, false);
    expect(plain.agentOpener).toBeUndefined();
  });
});
