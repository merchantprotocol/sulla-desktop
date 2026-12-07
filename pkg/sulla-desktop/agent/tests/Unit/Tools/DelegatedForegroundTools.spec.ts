// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const desktop = vi.hoisted(() => ({
  listener: undefined as any,
  sent:     [] as any[],
  window:   undefined as any,
  listening: false,
}));

vi.mock('electron', () => ({
  ipcMain: {
    once:               vi.fn((_channel: string, listener: any) => { desktop.listener = listener }),
    removeListener:     vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));
vi.mock('@pkg/window', () => ({ getWindow: () => desktop.window }));
vi.mock('@pkg/window/agentWindows', () => ({ getActiveAgentWindow: () => desktop.window }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: () => null }));
vi.mock('@pkg/main/secretaryModeState', () => ({ getSecretaryModeState: () => ({ listening: desktop.listening }) }));

import { FilesOpenWorker } from '../../../tools/files/open';
import { SecretaryStartWorker } from '../../../tools/secretary/start';
import type { ToolResponse } from '../../../tools/base';
import type { ToolExecutionContext } from '../../../tools/executionContext';
import { RecentFileOpenRegistry } from '../../../tools/files/RecentFileOpenRegistry';
import type { RecentFileOpenCoordinator } from '../../../tools/files/RecentFileOpenRegistry';

class UncachedRecentFileOpens implements RecentFileOpenCoordinator {
  openOnce(_key: string, open: () => Promise<ToolResponse>): Promise<ToolResponse> { return open() }
}

class FilesOpenProbe extends FilesOpenWorker {
  constructor(recentOpens: RecentFileOpenCoordinator = new UncachedRecentFileOpens(), paneShows: any[] = []) {
    super(undefined, undefined, undefined, recentOpens, undefined, undefined, async() => ({ show: async(request: any) => { paneShows.push(request); return { status: 'shown' } } }) as any);
  }
  protected override async resolvePath() {
    return { collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' as const };
  }
  run(input: unknown, metadata: Record<string, unknown>, execution?: ToolExecutionContext) {
    this.setState({ metadata });
    if (execution) this.executionContext = execution;
    return this._validatedCall(input);
  }
}

class SecretaryProbe extends SecretaryStartWorker {
  run(metadata: Record<string, unknown>, execution?: ToolExecutionContext) {
    this.setState({ metadata });
    if (execution) this.executionContext = execution;
    return this._validatedCall({});
  }
}

function signed(threadId: string, jobId: string): ToolExecutionContext {
  return {
    v: 1, iss: 'sulla-desktop', aud: 'sulla-tools', sub: 'user', agent_id: 'agent', pod_id: 'pod',
    thread_id: threadId, job_id: jobId, task_index: 0, scopes: ['*'],
    iat: 1, exp: 9999999999, jti: 'jti', request_id: 'request',
  };
}

const topLevelChat = { threadId: 'chat-thread', desktopChatVisible: true };
const hiddenDelegatedJob = { threadId: 'worker-thread', isSubAgent: true, delegatedJobId: 'agent-job-child', delegatedTaskIndex: 0 };
const openFilesCommands = () => desktop.sent.filter(([, message]) => message?.command === 'open-files-item').map(([, message]) => message);
const agentCommands = () => desktop.sent.filter(([channel]) => channel === 'agent-command').map(([, message]) => message);

beforeEach(() => {
  desktop.listener = undefined;
  desktop.sent = [];
  desktop.listening = false;
  const webContents: any = {
    isLoading: () => false,
    once:      vi.fn(),
    send:      vi.fn((channel: string, message: any) => {
      desktop.sent.push([channel, message]);
      if (message?.command === 'open-files-item') {
        queueMicrotask(() => desktop.listener?.({ sender: webContents }, { opened: true, tabId: 'tab-1', path: message.path, how: 'file-manager-viewer' }));
      }
    }),
  };
  desktop.window = { webContents, focus: vi.fn(), show: vi.fn(), moveTop: vi.fn() };
});

describe('files/open from a caller without foreground authority', () => {
  it('opens a hidden delegated job\'s Files tab in the background even when it asks for focus', async() => {
    // risk: focus theft — live acceptance saw a hidden job's files/open {placement:'tab', focus:true} switch the human to a Files tab.
    const result = await new FilesOpenProbe().run({ path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'tab', focus: true }, hiddenDelegatedJob);

    expect(result.successBoolean).toBe(true);
    expect(openFilesCommands()).toHaveLength(1);
    expect(openFilesCommands()[0].focus).toBe(false);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });

  it('does not let a stale visible-chat flag give a signed delegated worker the foreground', async() => {
    const result = await new FilesOpenProbe().run(
      { path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'tab', focus: true },
      { threadId: 'worker-thread', desktopChatVisible: true },
      signed('worker-thread', 'agent-job-child'),
    );

    expect(result.successBoolean).toBe(true);
    expect(openFilesCommands()[0].focus).toBe(false);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });

  it('keeps a Files tab open from the human\'s own top-level chat as a suggestion', async() => {
    const result = await new FilesOpenProbe().run({ path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'tab', focus: true }, topLevelChat);

    expect(openFilesCommands()[0]).toMatchObject({ focus: false, agentSuggestion: true });
    expect(JSON.parse(result.responseString)).toMatchObject({ shownAsSuggestion: true });
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });
  it('deduplicates a top-level Files request with the same deferred suggestion', async() => {
    // risk: duplicate delivery — focus:false must not disable deferral or split the retry cache.
    const recentOpens = new RecentFileOpenRegistry();
    const input = { path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'tab', focus: true };
    await new FilesOpenProbe(recentOpens).run(input, { threadId: 'chat-thread' });
    await new FilesOpenProbe(recentOpens).run(input, topLevelChat);

    expect(openFilesCommands()).toHaveLength(1);
    expect(openFilesCommands()[0]).toMatchObject({ focus: false, agentSuggestion: true });
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });

  it('still deduplicates an identical repeated background open', async() => {
    const recentOpens = new RecentFileOpenRegistry();
    const input = { path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'tab', focus: true };
    await new FilesOpenProbe(recentOpens).run(input, { threadId: 'chat-thread' });
    await new FilesOpenProbe(recentOpens).run(input, { threadId: 'chat-thread' });

    expect(openFilesCommands()).toHaveLength(1);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });
  it('still sends one inline card when a visible chat repeats the open with and without focus', async() => {
    // risk: duplicate delivery — focus is meaningless for inline cards, so it must not split the retry cache.
    const recentOpens = new RecentFileOpenRegistry();
    const cards: unknown[] = [];
    const inlineProbe = () => {
      const probe = new FilesOpenProbe(recentOpens);
      probe.sendChatMessage = async(content: string) => { cards.push(content); return true };
      return probe;
    };
    await inlineProbe().run({ path: '/mnt/sulla-files/Projects/demo/notes.md', focus: false }, topLevelChat);
    await inlineProbe().run({ path: '/mnt/sulla-files/Projects/demo/notes.md' }, topLevelChat);

    expect(cards).toHaveLength(1);
    expect(openFilesCommands()).toEqual([]);
  });

  it('still shows one chat-pane item when the open is repeated with and without focus', async() => {
    const recentOpens = new RecentFileOpenRegistry();
    const paneShows: unknown[] = [];
    await new FilesOpenProbe(recentOpens, paneShows).run({ path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'pane', focus: false }, topLevelChat);
    await new FilesOpenProbe(recentOpens, paneShows).run({ path: '/mnt/sulla-files/Projects/demo/notes.md', placement: 'pane' }, topLevelChat);

    expect(paneShows).toHaveLength(1);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });
});

describe('secretary/start from a caller without foreground authority', () => {
  it('refuses a hidden delegated job without opening a tab, starting the mic or focusing the window', async() => {
    // risk: focus theft + privacy — a background job must not open Secretary Mode and start listening in front of the human.
    const result = await new SecretaryProbe().run(hiddenDelegatedJob);

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toMatch(/delegated/i);
    expect(agentCommands()).toEqual([]);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });

  it('refuses a signed delegated worker even with a stale visible-chat flag', async() => {
    const result = await new SecretaryProbe().run({ threadId: 'worker-thread', desktopChatVisible: true }, signed('worker-thread', 'agent-job-child'));

    expect(result.successBoolean).toBe(false);
    expect(agentCommands()).toEqual([]);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });

  it('shows Secretary Mode as a suggestion to the human\'s own top-level chat agent', async() => {
    const result = await new SecretaryProbe().run(topLevelChat);

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toMatch(/shown as a suggestion/i);
    expect(agentCommands()).toEqual([{ command: 'open-tab', mode: 'secretary', suggestion: true }]);
    expect(desktop.window.focus).not.toHaveBeenCalled();
  });
});
