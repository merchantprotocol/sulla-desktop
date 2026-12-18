// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { filesToolManifests } from '../../../tools/files/manifests';
import { FilesOpenWorker } from '../../../tools/files/open';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';

import type { ToolResponse } from '../../../tools/base';
import type { RecentFileOpenCoordinator } from '../../../tools/files/RecentFileOpenRegistry';

const harness = vi.hoisted(() => ({ containerRequest: vi.fn(), activeWindow: undefined as any }));

vi.mock('../../../files/containerClient', () => ({ filesContainerRequest: harness.containerRequest }));
vi.mock('electron', () => ({ ipcMain: { once: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn() } }));
vi.mock('@pkg/window/agentWindows', () => ({ getActiveAgentWindow: () => harness.activeWindow }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: () => null }));

const openManifest = filesToolManifests.find(manifest => manifest.name === 'open')!;
const json = (body: unknown) => ({ status: 200, json: async() => body }) as Response;

class Uncached implements RecentFileOpenCoordinator {
  openOnce(_key: string, open: () => Promise<ToolResponse>): Promise<ToolResponse> { return open() }
}

class Harness {
  readonly desk = new ChatPaneTestDesk();
  readonly paneRouter = vi.fn(async() => this.desk.router);
  /** The window files/open really reaches through getActiveAgentWindow(); its focus spies are live. */
  readonly activeWindow = { focus: vi.fn(), show: vi.fn(), moveTop: vi.fn(), restore: vi.fn(), webContents: { isLoading: () => false, once: vi.fn(), send: vi.fn() } };

  expectWindowUntouched(): void {
    for (const spy of [this.activeWindow.focus, this.activeWindow.show, this.activeWindow.moveTop, this.activeWindow.restore, this.activeWindow.webContents.send]) expect(spy).not.toHaveBeenCalled();
  }

  constructor() { harness.activeWindow = this.activeWindow }

  async open(metadata: Record<string, unknown>, input: Record<string, unknown>) {
    const worker = new FilesOpenWorker(undefined, undefined, undefined, new Uncached(), undefined, undefined, this.paneRouter);
    worker.schemaDef = openManifest.schemaDef;
    worker.name = openManifest.name;
    worker.metadata.category = 'files';
    worker.metadata.operationTypes = ['read'];
    worker.sendChatMessage = vi.fn(async() => true);
    const result = await worker.invoke(input, { metadata } as any);
    return { worker, result, body: result.success ? JSON.parse(result.result as string) : undefined };
  }
}

describe('files/open placement:"pane"', () => {
  let h: Harness;
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: async() => false, request: async() => { throw new Error('not expected') } });
    harness.containerRequest.mockReset();
    harness.containerRequest.mockImplementation(async(path: string) => {
      if (path.startsWith('/v1/files/resolve?')) return json({ collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' });
      if (path.startsWith('/v1/agent-files/')) return json({ file: { id: 'file-1', collection_id: 'collection-1', path: 'Projects/demo/Playbook · Launch.html' } });
      throw new Error(`Unexpected Files endpoint: ${ path }`);
    });
    h = new Harness();
  });

  it('resolves the file through Files and sends one file item to the hidden caller\'s root chat window', async() => {
    // risk: routing/focus — a hidden worker's Playbook must appear in its root chat pane with the authorized Files identity, with no Files tab or focus.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const other = h.desk.openChat('tab-other', 'thread-other');
    h.desk.delegate('thread-worker', 'thread-root');

    const { result, body, worker } = await h.open({ threadId: 'thread-worker', isSubAgent: true }, { path: 'Projects/demo/Playbook · Launch.html', placement: 'pane' });

    expect(result.success).toBe(true);
    expect(body).toMatchObject({ opened: true, placement: 'pane', status: 'shown', fileId: 'file-1' });
    expect(harness.containerRequest).toHaveBeenCalledWith(expect.stringMatching(/^\/v1\/files\/resolve\?/), expect.anything(), expect.anything());
    expect(root.sent).toHaveLength(1);
    expect(root.sent[0].payload).toMatchObject({
      threadId: 'thread-root',
      origin:   'agent',
      item:     { kind: 'file', fileId: 'file-1', path: 'Projects/demo/Playbook · Launch.html', name: 'Playbook · Launch.html' },
    });
    expect(other.sent).toEqual([]);
    expect(h.activeWindow.webContents.send).not.toHaveBeenCalled();
    expect(worker.sendChatMessage).not.toHaveBeenCalled();
    h.desk.expectNothingActivated(expect);
    h.expectWindowUntouched();
  });

  it('opens by file_id through the Files API', async() => {
    // risk: file access — id lookups must use the authorized Files record.
    const root = h.desk.openChat('tab-root', 'thread-root');
    const { body } = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { file_id: 'file-1', placement: 'pane' });
    expect(harness.containerRequest).toHaveBeenCalledWith('/v1/agent-files/file-1', expect.anything(), expect.anything());
    expect(body).toMatchObject({ status: 'shown' });
    expect(root.sent[0].payload.item).toEqual({ kind: 'file', fileId: 'file-1', path: 'Projects/demo/Playbook · Launch.html', name: 'Playbook · Launch.html' });
  });

  it.each([
    ['a missing or deleted path', { path: 'Projects/demo/gone.html' }, new Error('Files path not found'), 'That Sulla Files path was not found'],
    ['a deleted file id', { file_id: 'deleted-id' }, new Error('file not found'), 'That Sulla Files file_id was not found'],
    ['a file the agent may not read', { file_id: 'private-id' }, new Error('Forbidden: no access to this file'), 'Forbidden: no access to this file'],
  ])('rejects %s and sends no pane event', async(_label, input, failure, message) => {
    // risk: permissions — only files Sulla Files authorizes may reach the pane.
    const root = h.desk.openChat('tab-root', 'thread-root');
    harness.containerRequest.mockRejectedValueOnce(failure);

    const { result } = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { ...input, placement: 'pane' });

    expect(result.success).toBe(false);
    expect(result.error).toContain(message);
    expect(root.sent).toEqual([]);
    expect(h.paneRouter).not.toHaveBeenCalled();
  });

  it('rejects a folder in the pane', async() => {
    // risk: data accuracy — the pane shows files only.
    const root = h.desk.openChat('tab-root', 'thread-root');
    harness.containerRequest.mockImplementationOnce(async() => json({ collectionId: 'collection-1', folderPath: 'Projects/demo', kind: 'folder' }));
    const { result } = await h.open({ threadId: 'thread-root' }, { path: 'Projects/demo', placement: 'pane' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('The chat pane shows files');
    expect(root.sent).toEqual([]);
  });

  it('returns recorded_not_visible and opens no Files tab when the root chat is not open', async() => {
    // risk: focus — the pane route must never fall back to the active window or a Files tab.
    h.desk.delegate('thread-worker', 'thread-root');
    const { body } = await h.open({ threadId: 'thread-worker', isSubAgent: true }, { path: 'Projects/demo/Playbook · Launch.html', placement: 'pane' });
    expect(body).toMatchObject({ opened: false, placement: 'pane', status: 'recorded_not_visible' });
    expect(h.activeWindow.webContents.send).not.toHaveBeenCalled();
    h.desk.expectNothingActivated(expect);
    h.expectWindowUntouched();
  });

  it('refuses pane placement without a trusted thread', async() => {
    // risk: trust — no thread means no chat to own the pane.
    const { result } = await h.open({}, { path: 'Projects/demo/Playbook · Launch.html', placement: 'pane' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Pane placement needs a chat thread');
    expect(h.paneRouter).not.toHaveBeenCalled();
  });

  it('keeps the inline default unchanged for non-HTML files and defaults HTML files to the split pane', async() => {
    // risk: regression — non-HTML files stay inline by default; HTML mockups default to the 70% split pane unless inline is requested explicitly.
    const root = h.desk.openChat('tab-root', 'thread-root');

    const md = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { path: 'Projects/demo/Notes.md' });
    expect(md.body).toMatchObject({ opened: true, placement: 'inline', fileId: 'file-1' });
    expect(md.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(root.sent).toEqual([]);
    expect(h.paneRouter).not.toHaveBeenCalled();

    const htmlDefault = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { path: 'Projects/demo/Playbook · Launch.html' });
    expect(htmlDefault.body).toMatchObject({ opened: true, placement: 'pane', status: 'shown', fileId: 'file-1' });
    expect(htmlDefault.worker.sendChatMessage).not.toHaveBeenCalled();
    expect(root.sent).toHaveLength(1);
    expect(root.sent[0].payload.item).toMatchObject({ kind: 'file', fileId: 'file-1', name: 'Playbook · Launch.html' });

    const htmlExplicitInline = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { path: 'Projects/demo/Playbook · Launch.html', placement: 'inline' });
    expect(htmlExplicitInline.body).toMatchObject({ opened: true, placement: 'inline', fileId: 'file-1' });
    expect(htmlExplicitInline.worker.sendChatMessage).toHaveBeenCalledTimes(1);
  });
});

afterAll(() => toolDecisionPort.register(new UnavailableToolDecisionPort()));
