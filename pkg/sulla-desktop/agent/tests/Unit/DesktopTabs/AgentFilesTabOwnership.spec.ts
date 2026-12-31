// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// Specs for D2 (PRs #5021 + #5040): a Files/Paper tab created by an agent's files/open is owned by that
// agent and only it may close it; reused human Files/Paper tabs stay human-owned.
import { describe, expect, it, vi } from 'vitest';

import { AgentForegroundTabLease } from '@pkg/agent/services/AgentForegroundTabLease';
import { DesktopTabAuditLog } from '@pkg/main/desktopTabs/DesktopTabAuditLog';
import { DesktopTabService } from '@pkg/main/desktopTabs/DesktopTabService';
import { FilesOpenCommandHandler } from '@pkg/pages/files/FilesOpenCommandHandler';
import { DesktopTabDescriptorClassifier, type DesktopTabSnapshot } from '@pkg/shared/DesktopTabCommands';

import type { FilesOpenCommandNavigation, FilesOpenCommandOperations, FilesOpenCommandOpener, FilesOpenCommandReply } from '@pkg/pages/files/FilesOpenCommandHandler';

const classifier = new DesktopTabDescriptorClassifier();
const AGENT_A = 'job-a#0';
const AGENT_B = 'job-b#0';

class FakeStrip {
  focus = vi.fn(async() => ({ ok: true }));
  close = vi.fn(async(id: string) => { this.tabs = this.tabs.filter(t => t.id !== id); return { ok: true }; });
  constructor(public tabs: DesktopTabSnapshot[]) {}
  async list() { return { tabs: this.tabs, activeTabId: null }; }
}

function service(tabs: DesktopTabSnapshot[]) {
  const clock = { t: 1_000, now() { return this.t; } };
  const strip = new FakeStrip(tabs);
  const browserCloser = { close: vi.fn(() => true) };
  const instance = new DesktopTabService(
    strip, new AgentForegroundTabLease(clock, { info() {} }), { read: vi.fn() } as any, browserCloser,
    undefined, undefined, new DesktopTabAuditLog({ write: () => {} }), clock,
  );
  return { instance, strip, browserCloser };
}

describe('D2 Files tab snapshots', () => {
  // Story: S6 agent-opened Files tabs are agent-owned
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an agent-created Files or Paper tab listed as the human's, or its opener dropped
  it.each(['files', 'paper'])('a %s tab created by files/open is agent-opened and records its opener', (mode) => {
    const snap = classifier.snapshot({ id: 't', mode, title: 'plan.md', agentOpener: { callerId: ` ${ AGENT_A } ` } }, null);
    expect(snap).toMatchObject({ kind: 'files', openedByAgent: true, openedByCallerId: AGENT_A });
  });

  // Story: S6 human Files tabs stay protected
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a human Files tab (no opener, or a blank opener) treated as agent-owned
  it.each([undefined, { callerId: '' }, { callerId: '   ' }, {}])('a Files tab with opener %j stays human-owned', (agentOpener) => {
    const snap = classifier.snapshot({ id: 't', mode: 'files', agentOpener: agentOpener as any }, null);
    expect(snap.openedByAgent).toBe(false);
    expect(snap.openedByCallerId).toBeUndefined();
  });

  // Story: S6 browser and chat tab ownership is unchanged by D2
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: agentOpener on a human browser/chat/app tab making it agent-closable
  it.each([
    [{ id: 'b', mode: 'browser', url: 'https://example.test' }],
    [{ id: 'c', mode: 'chat' }],
    [{ id: 'x', mode: 'settings' }],
  ])('agentOpener does not change ownership of %j', (tab) => {
    const snap = classifier.snapshot({ ...tab, agentOpener: { callerId: AGENT_A } } as any, null);
    expect(snap.openedByAgent).toBe(false);
    expect(snap.openedByCallerId).toBeUndefined();
  });
});

describe('D2 desktop_tabs close_tab on Files tabs', () => {
  const agentFiles = classifier.snapshot({ id: 'files-agent', mode: 'files', title: 'File Manager', agentOpener: { callerId: AGENT_A } }, null);
  const agentPaper = classifier.snapshot({ id: 'paper-agent', mode: 'paper', title: 'plan.md', agentOpener: { callerId: AGENT_A } }, null);
  const humanPaper = classifier.snapshot({ id: 'paper-human', mode: 'paper', title: 'notes.md' }, null);

  // Story: S6 the opening agent can close the Files tab it opened
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the opener refused (tab leaks), or the Files tab closed through the browser closer instead of the strip
  it('the opening agent closes its Files and Paper tabs through the tab strip', async() => {
    const { instance, strip, browserCloser } = service([agentFiles, agentPaper, humanPaper]);
    expect(await instance.close(AGENT_A, 'files-agent')).toMatchObject({ ok: true });
    expect(await instance.close(AGENT_A, 'paper-agent')).toMatchObject({ ok: true });
    expect(strip.close.mock.calls).toEqual([['files-agent'], ['paper-agent']]);
    expect(browserCloser.close).not.toHaveBeenCalled();
  });

  // Story: S6 only that agent may close it
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: any other agent (or a caller with no identity) closing another agent's Files tab
  it.each([AGENT_B, '', undefined])('caller %j is refused and the tab stays open', async(caller) => {
    const { instance, strip } = service([agentFiles]);
    const result = await instance.close(caller as any, 'files-agent');
    expect(result).toMatchObject({ ok: false, refusal: 'human_tab' });
    expect(JSON.stringify(result)).toContain('opened by another agent');
    expect(strip.close).not.toHaveBeenCalled();
  });

  // Story: S6 a sibling task of the same job is a different owner
  // Asked: 2026-12-31 · Source: manager decision on #5040: custody is per task (jobId#taskIndex)
  // Catches: job-a#1 (or the bare job id) closing a Files tab job-a#0 opened
  it.each(['job-a#1', 'job-a'])('sibling identity %j is refused', async(caller) => {
    const { instance, strip } = service([agentFiles]);
    expect(await instance.close(caller, 'files-agent')).toMatchObject({ ok: false });
    expect(strip.close).not.toHaveBeenCalled();
  });

  // Story: S6 an agent cannot close its Files tab while the human is looking at it
  // Asked: 2026-12-31 · Source: manager decision on #5040 (active-tab refusal narrowed to Files tabs)
  // Catches: the document in view (possibly with the human's unsaved edits) removed from under them
  it('the opener is refused while its Files tab is in view, and may close it once the human switches away', async() => {
    const inView = classifier.snapshot({ id: 'files-agent', mode: 'files', title: 'File Manager', agentOpener: { callerId: AGENT_A } }, 'files-agent');
    expect(inView.active).toBe(true);
    const refused = service([inView]);
    const result = await refused.instance.close(AGENT_A, 'files-agent');
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain('currently in view');
    expect(refused.strip.close).not.toHaveBeenCalled();

    const switchedAway = service([agentFiles]);
    expect(await switchedAway.instance.close(AGENT_A, 'files-agent')).toMatchObject({ ok: true });
  });

  // Story: S6 browser/chat agent tabs keep focus-then-close
  // Asked: 2026-12-31 · Source: manager decision on #5040
  // Catches: the Files-in-view refusal spreading to agent chat tabs in view
  it('an agent chat tab in view is still closable', async() => {
    const chatInView = classifier.snapshot({ id: 'chat-1', mode: 'chat', agentChat: { contractId: 'job-z', openedByAgent: true } }, 'chat-1');
    const { instance, strip } = service([chatInView]);
    expect(await instance.close(AGENT_B, 'chat-1')).toMatchObject({ ok: true });
    expect(strip.close).toHaveBeenCalledWith('chat-1');
  });

  // Story: S6 human Files tabs stay protected (close refused human_tab)
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an agent closing the human's own Paper tab
  it('a human Paper tab is refused for every agent', async() => {
    const { instance, strip } = service([humanPaper]);
    expect(await instance.close(AGENT_A, 'paper-human')).toMatchObject({ ok: false, refusal: 'human_tab' });
    expect(strip.close).not.toHaveBeenCalled();
  });

  // Story: S6 agent chat/browser tab close rules are unchanged
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the new per-caller rule blocking agents from closing agent browser/chat tabs that record no opener
  it('agent browser and chat tabs remain closable by any agent', async() => {
    const browser = classifier.snapshot({ id: 'asset-1', mode: 'browser', url: 'https://x.test', assetId: 'asset-1' }, null);
    const chat = classifier.snapshot({ id: 'chat-1', mode: 'chat', agentChat: { contractId: 'job-z', openedByAgent: true } }, null);
    const { instance, browserCloser, strip } = service([browser, chat]);
    expect(await instance.close(AGENT_B, 'asset-1')).toMatchObject({ ok: true });
    expect(await instance.close(AGENT_B, 'chat-1')).toMatchObject({ ok: true });
    expect(browserCloser.close).toHaveBeenCalledWith('asset-1');
    expect(strip.close).toHaveBeenCalledWith('chat-1');
  });
});

class RecordingOperations implements FilesOpenCommandOperations {
  readonly calls: Array<{ op: string; opener?: FilesOpenCommandOpener }> = [];
  readonly replies: FilesOpenCommandReply[] = [];
  existing?: { id: string; agentOpener?: { callerId: string } };
  hasWindow() { return true; }
  openDocumentTab(_file: unknown, _focus: boolean, opener?: FilesOpenCommandOpener) { this.calls.push({ op: 'openDocumentTab', opener }); return { id: 'paper-1' }; }
  findFilesTab() { return this.existing; }
  createFilesTab(_navigation: FilesOpenCommandNavigation, opener?: FilesOpenCommandOpener) { this.calls.push({ op: 'createFilesTab', opener }); return { id: 'files-new' }; }
  updateFilesTab() { this.calls.push({ op: 'updateFilesTab' }); }
  ensureTabMounted() {}
  focusFilesTab() {}
  reply(_requestId: string, result: FilesOpenCommandReply) { this.replies.push(result); }
}

describe('D2 FilesOpenCommandHandler opener', () => {
  // Story: S6 a tab the agent's files/open creates records the opener
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: the opener lost between main and the tab strip, so the agent can never close its tab
  it('passes the opener to a newly created Files tab and to the document editor', () => {
    const operations = new RecordingOperations();
    const handler = new FilesOpenCommandHandler(operations);
    handler.handle({ requestId: 'r1', kind: 'folder', path: 'Projects', focus: false, openedBy: ` ${ AGENT_A } ` });
    handler.handle({ requestId: 'r2', kind: 'file', fileId: 'f-1', path: 'Projects/plan.md', focus: false, openedBy: AGENT_A });

    expect(operations.calls).toEqual([
      { op: 'createFilesTab', opener: { callerId: AGENT_A } },
      { op: 'openDocumentTab', opener: { callerId: AGENT_A } },
    ]);
    expect(operations.replies.every(reply => reply.opened)).toBe(true);
  });

  // Story: S6 a reused human Files tab stays human-owned
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: an agent's files/open claiming the human's existing File Manager tab (making it agent-closable)
  it('reuses an existing Files tab without creating one or attaching the opener', () => {
    const operations = new RecordingOperations();
    operations.existing = { id: 'files-human' };
    new FilesOpenCommandHandler(operations).handle({ requestId: 'r', kind: 'folder', path: 'Projects', focus: false, openedBy: AGENT_A });

    expect(operations.calls).toEqual([{ op: 'updateFilesTab' }]);
    expect(operations.replies[0]).toMatchObject({ opened: true, tabId: 'files-human' });
  });

  // Story: S6 one agent's files/open never takes over another agent's Files tab
  // Asked: 2026-12-31 · Source: Opus epic review must-fix (#5040)
  // Catches: agent B navigating agent A's File Manager tab (which only A may close), or A not reusing its own tab
  it('creates a new tab instead of reusing another agent\'s Files tab, and reuses the caller\'s own', () => {
    const other = new RecordingOperations();
    other.existing = { id: 'files-a', agentOpener: { callerId: AGENT_A } };
    new FilesOpenCommandHandler(other).handle({ requestId: 'r', kind: 'folder', path: 'Projects', focus: false, openedBy: AGENT_B });
    expect(other.calls).toEqual([{ op: 'createFilesTab', opener: { callerId: AGENT_B } }]);

    const own = new RecordingOperations();
    own.existing = { id: 'files-a', agentOpener: { callerId: AGENT_A } };
    new FilesOpenCommandHandler(own).handle({ requestId: 'r', kind: 'folder', path: 'Projects', focus: false, openedBy: AGENT_A });
    expect(own.calls).toEqual([{ op: 'updateFilesTab' }]);
    expect(own.replies[0]).toMatchObject({ tabId: 'files-a' });
  });

  // Story: S6 human opens stay human-owned
  // Asked: 2026-12-31 · Source: Product Owner brief "QA path · agents can drive a real Files editor"
  // Catches: a missing/blank/non-string openedBy producing an empty-id opener
  it.each([undefined, '', '   ', 42, { callerId: 'x' }])('openedBy %j creates the tab with no opener', (openedBy) => {
    const operations = new RecordingOperations();
    new FilesOpenCommandHandler(operations).handle({ requestId: 'r', kind: 'folder', path: 'Projects', focus: false, openedBy });
    expect(operations.calls).toEqual([{ op: 'createFilesTab', opener: undefined }]);
  });
});
