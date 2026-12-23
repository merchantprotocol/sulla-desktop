// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(),
  find: vi.fn(),
  list: vi.fn(),
  resolve: vi.fn(),
  legacyResolve: vi.fn(),
  legacyQuestionResolve: vi.fn(),
  fromWebContents: vi.fn(() => true),
  applierStart: vi.fn(),
  started: [] as string[],
}));

vi.mock('electron', () => ({ BrowserWindow: { fromWebContents: harness.fromWebContents, getAllWindows: () => [] } }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { subscribe: vi.fn(() => () => undefined), find: harness.find, list: harness.list, resolve: harness.resolve } }));
vi.mock('@pkg/agent/tools/toolRuntime', () => ({ toolRuntime: { start: () => { harness.started.push('outcome listener') } } }));
vi.mock('@pkg/agent/services/DecisionExpirySweeper', () => ({ DecisionExpirySweeper: class { start() { harness.started.push('expiry sweep') } } }));
vi.mock('@pkg/agent/tools', () => ({ toolRegistry: { getCategories: () => [], getToolNamesForCategory: () => [], getToolDescription: () => '' } }));
vi.mock('@pkg/agent/services/ApprovalService', () => ({ ApprovalService: { getInstance: () => ({ resolve: harness.legacyResolve, resolveQuestion: harness.legacyQuestionResolve }) } }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: (name: string, handler: (...args: any[]) => any) => harness.handlers.set(name, handler) }) }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { error: vi.fn() }, window_unknown: { log: vi.fn(), debug: vi.fn() }, 'renderer-console': { log: vi.fn() } } }));
vi.mock('@pkg/main/FilesPublishDecisionApplier', () => ({ FilesPublishDecisionApplier: class { start() { harness.applierStart(); harness.started.push('files applier') } } }));

import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';

describe('approval:resolve legacy IPC guard', () => {
  beforeEach(() => {
    harness.handlers.clear();
    harness.started.length = 0;
    vi.clearAllMocks();
    harness.fromWebContents.mockReturnValue(true);
    harness.find.mockImplementation(async(id: string) => id === 'decision-1'
      ? { id: 'decision-1', kind: 'approval', conversationId: 'child-thread' }
      : undefined);
    harness.list.mockResolvedValue([{ id: 'decision-1', kind: 'question', conversationId: 'child-thread', status: 'pending' }]);
    harness.resolve.mockResolvedValue({ settled: true });
    harness.legacyResolve.mockReturnValue(true);
    harness.legacyQuestionResolve.mockReturnValue(true);
    initSullaApprovalEvents();
  });

  const event = () => {
    const mainFrame = { url: 'file:///application/index.html' };
    return { sender: { mainFrame }, senderFrame: mainFrame } as any;
  };

  it('refuses every persisted decision id and directs callers to decisions:resolve', async() => {
    // risk: authorization — the transcript-facing legacy IPC must not settle a durable approval by id alone.
    const handler = harness.handlers.get('approval:resolve')!;

    await expect(handler(event(), { approvalId: 'decision-1', decision: 'approved' })).rejects.toThrow('Use decisions:resolve');
    expect(harness.resolve).not.toHaveBeenCalled();
    expect(harness.legacyResolve).not.toHaveBeenCalled();
  });

  it('retains the legacy path only when the id is not a durable decision', async() => {
    harness.find.mockResolvedValue(undefined);

    await expect(harness.handlers.get('approval:resolve')!(event(), { approvalId: 'legacy-id', decision: 'denied' })).resolves.toEqual({ settled: true });
    expect(harness.legacyResolve).toHaveBeenCalledWith('legacy-id', 'denied', undefined);
  });

  it.each([
    ['chat tab', 'app://./agent.html?mode=chat'],
    ['Welcome tab switched to Chat', 'app://./agent.html?mode=chat'],
    ['Decide tab', 'app://./decide.html'],
  ])('lists and accepts a waiting-on-you answer from the %s without BrowserWindow identity', async(_surface, url) => {
    // risk: availability — all built-in tab surfaces must reach the same human decision endpoint even when their WebContents is not a BrowserWindow.
    harness.fromWebContents.mockReturnValue(false);
    const mainFrame = { url };
    const ipcEvent = { sender: { mainFrame }, senderFrame: mainFrame } as any;
    const response = {
      id: 'decision-1', conversationId: 'child-thread', action: 'answered',
      answers: [{ question: 'Where?', selected: ['Staging'] }],
    };

    await expect(harness.handlers.get('decisions:list')!(ipcEvent)).resolves.toMatchObject([{ id: 'decision-1', status: 'pending' }]);
    await expect(harness.handlers.get('decisions:resolve')!(ipcEvent, response)).resolves.toEqual({ settled: true });
    await expect(harness.handlers.get('question:resolve')!(ipcEvent, {
      questionId: 'legacy-question', answers: [{ question: 'Where?', selected: ['Staging'] }],
    })).resolves.toEqual({ settled: true });

    expect(harness.resolve).toHaveBeenCalledWith(response, { kind: 'human' });
    expect(harness.legacyQuestionResolve).toHaveBeenCalledWith('legacy-question', [{ question: 'Where?', selected: ['Staging'] }]);
    expect(harness.fromWebContents).not.toHaveBeenCalled();
  });

  it('subscribes the Files applier and the outcome listener before the first expiry sweep', () => {
    // risk: irreversible side effects — an approval that expired while the app was closed is announced once; a listener that subscribes later misses it.
    expect(harness.started).toEqual(['files applier', 'outcome listener', 'expiry sweep']);
  });
});
