// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';
import { filesToolManifests } from '../../../tools/files/manifests';
import { FilesOpenWorker } from '../../../tools/files/open';
import { FilesOpenCallBudget } from '../../../tools/files/FilesOpenCallBudget';
import { RecentFileOpenRegistry } from '../../../tools/files/RecentFileOpenRegistry';
import { toolDecisionPort, UnavailableToolDecisionPort } from '../../../tools/toolDecisionPort';

import type { ChatPaneShowPort, ChatPaneShowRequest, ChatPaneShowResult } from '@pkg/main/chatPane/ChatPaneContracts';
import type { ToolResponse } from '../../../tools/base';
import type { RecentFileOpenCoordinator } from '../../../tools/files/RecentFileOpenRegistry';

const harness = vi.hoisted(() => ({
  containerRequest: vi.fn(),
  activeWindow:     undefined as any,
  sharedChipsPort:  vi.fn<() => ChatPaneShowPort>(),
  directPaneRouter: vi.fn<() => ChatPaneShowPort>(),
}));

vi.mock('../../../files/containerClient', () => ({ filesContainerRequest: harness.containerRequest }));
vi.mock('electron', () => ({ ipcMain: { once: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn() } }));
vi.mock('@pkg/window/agentWindows', () => ({ getActiveAgentWindow: () => harness.activeWindow }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: () => null }));
vi.mock('@pkg/main/chatPaneChips/ChatPaneChipsFactory', () => ({
  ChatPaneChipsFactory: { sharedShowPort: () => harness.sharedChipsPort() },
}));
vi.mock('@pkg/main/chatPane/ChatPaneRouterFactory', () => ({
  ChatPaneRouterFactory: { shared: () => harness.directPaneRouter() },
}));

const openManifest = filesToolManifests.find(manifest => manifest.name === 'open')!;
const json = (body: unknown) => ({ status: 200, json: async() => body }) as Response;

class Uncached implements RecentFileOpenCoordinator {
  openOnce(_key: string, open: () => Promise<ToolResponse>): Promise<ToolResponse> { return open() }
}

interface OpenOptions {
  recentOpenRegistry?: RecentFileOpenCoordinator;
  openBudgetFactory?:  () => FilesOpenCallBudget;
  paneRouter?:         () => Promise<ChatPaneShowPort>;
  mirrorPaneRouter?:   () => Promise<ChatPaneShowPort>;
  useDefaultRouters?:  boolean;
  toolCallId?:         string;
  sendChatMessage?:    (...args: unknown[]) => Promise<boolean>;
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

  async open(metadata: Record<string, unknown>, input: Record<string, unknown>, options: OpenOptions = {}) {
    const worker = new FilesOpenWorker(
      undefined,
      undefined,
      undefined,
      options.recentOpenRegistry ?? new Uncached(),
      options.openBudgetFactory,
      undefined,
      options.useDefaultRouters ? undefined : (options.paneRouter ?? this.paneRouter),
      options.mirrorPaneRouter,
    );
    worker.schemaDef = openManifest.schemaDef;
    worker.name = openManifest.name;
    worker.metadata.category = 'files';
    worker.metadata.operationTypes = ['read'];
    if (options.toolCallId !== undefined) worker.toolCallId = options.toolCallId;
    worker.sendChatMessage = (options.sendChatMessage ?? vi.fn(async() => true)) as any;
    const result = await worker.invoke(input, { metadata } as any);
    return { worker, result, body: result.success ? JSON.parse(result.result as string) : undefined };
  }
}

describe('files/open placement:"pane"', () => {
  let h: Harness;
  beforeEach(() => {
    toolDecisionPort.register({ requiresApproval: async() => false, request: async() => { throw new Error('not expected') } });
    harness.containerRequest.mockReset();
    harness.sharedChipsPort.mockReset();
    harness.directPaneRouter.mockReset();
    harness.containerRequest.mockImplementation(async(path: string) => {
      if (path.startsWith('/v1/files/resolve?')) return json({ collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' });
      if (path.startsWith('/v1/agent-files/')) return json({ file: { id: 'file-1', collection_id: 'collection-1', path: 'Projects/demo/Playbook · Launch.html' } });
      throw new Error(`Unexpected Files endpoint: ${ path }`);
    });
    h = new Harness();
    harness.sharedChipsPort.mockImplementation(() => h.desk.router);
    harness.directPaneRouter.mockImplementation(() => h.desk.router);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // Story: Jonathon's hidden caller can record explicit pane placement in its root chat without inline delivery or focus stealing
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: hidden placement:"pane" losing its ancestry route or explicit reopen signal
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
      reopenIfClosed: true,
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

  // Story: Non-HTML default opens and explicit inline HTML opens stay strictly inline-only with no pane mirror or extra response keys
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: mirroring .md/.pdf defaults or explicit placement:"inline" HTML calls into the pane, or adding mirroredToPane/paneStatus to legacy payloads
  it.each([
    ['non-HTML default (.md)', { path: 'Projects/demo/notes.md' }, 'Projects/demo/notes.md', 'notes.md'],
    ['non-HTML default (.pdf)', { path: 'Projects/demo/brief.pdf' }, 'Projects/demo/brief.pdf', 'brief.pdf'],
    ['explicit inline on .html', { path: 'Projects/demo/Playbook · Launch.html', placement: 'inline' }, 'Projects/demo/Playbook · Launch.html', 'Playbook · Launch.html'],
  ])('keeps %s strictly inline-only with exact legacy payload and no pane event', async(_label, input, expectedPath, expectedName) => {
    const root = h.desk.openChat('tab-root', 'thread-root');
    const { result, body, worker } = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, input);

    expect(result.success).toBe(true);
    expect(body).toEqual({ opened: true, placement: 'inline', fileId: 'file-1', path: expectedPath, name: expectedName });
    expect('mirroredToPane' in body).toBe(false);
    expect('paneStatus' in body).toBe(false);
    expect(worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(root.sent).toEqual([]);
    expect(h.paneRouter).not.toHaveBeenCalled();
  });

  // Story: Jonathon can open a default HTML file and see its inline card and right-hand drawer, which reopens after being closed
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: losing the explicit reopen signal on default HTML mirrors or routing it through duplicate chip wiring
  it.each([
    ['lowercase .html via path', { path: 'Projects/demo/mockup.html' }, 'Projects/demo/mockup.html', 'mockup.html'],
    ['lowercase .htm via path', { path: 'Projects/demo/mockup.htm' }, 'Projects/demo/mockup.htm', 'mockup.htm'],
    ['uppercase .HTML via path', { path: 'Projects/demo/MOCKUP.HTML' }, 'Projects/demo/MOCKUP.HTML', 'MOCKUP.HTML'],
    ['uppercase .HTM via path', { path: 'Projects/demo/MOCKUP.HTM' }, 'Projects/demo/MOCKUP.HTM', 'MOCKUP.HTM'],
    ['HTML via file_id', { file_id: 'file-1' }, 'Projects/demo/Playbook · Launch.html', 'Playbook · Launch.html'],
  ])('emits inline card and mirrors %s through the direct own-thread router without duplicate chip wiring', async(_label, input, expectedPath, expectedName) => {
    const root = h.desk.openChat('tab-root', 'thread-root');
    const captured: ChatPaneShowRequest[] = [];
    const directSpy: ChatPaneShowPort = {
      show: vi.fn(async(req: ChatPaneShowRequest) => {
        captured.push(req);
        return h.desk.router.show(req);
      }),
    };
    harness.directPaneRouter.mockReturnValue(directSpy);

    const { result, body, worker } = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      input,
      { useDefaultRouters: true, toolCallId: '  call-html-1  ' },
    );

    expect(result.success).toBe(true);
    expect(body).toEqual({
      opened:         true,
      placement:      'inline',
      fileId:         'file-1',
      path:           expectedPath,
      name:           expectedName,
      mirroredToPane: true,
      paneStatus:     'shown',
    });
    expect(worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(harness.directPaneRouter).toHaveBeenCalledTimes(1);
    expect(harness.sharedChipsPort).not.toHaveBeenCalled();
    expect(captured).toEqual([{
      callerThreadId: 'thread-root',
      scope:          'own-thread',
      toolCallId:     'call-html-1',
      reopenIfClosed: true,
      item:           { kind: 'file', fileId: 'file-1', path: expectedPath, name: expectedName },
    }]);
    expect(root.sent).toHaveLength(1);
    expect(root.sent[0].payload).toMatchObject({
      threadId:   'thread-root',
      origin:     'agent',
      toolCallId: 'call-html-1',
      item:       { kind: 'file', fileId: 'file-1', path: expectedPath, name: expectedName },
    });
    h.desk.expectNothingActivated(expect);
    h.expectWindowUntouched();
  });

  // Story: Jonathon can explicitly place a file in the drawer and still see one inline card in a visible chat, without a duplicate pane chip
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: visible placement:"pane" opening only the drawer, emitting duplicate inline cards, or omitting the explicit reopen signal
  it('renders a visible explicit pane open inline and sends one direct reopen request', async() => {
    const root = h.desk.openChat('tab-root', 'thread-root');
    const captured: ChatPaneShowRequest[] = [];
    const direct: ChatPaneShowPort = { show: vi.fn(async(req: ChatPaneShowRequest) => { captured.push(req); return h.desk.router.show(req) }) };
    harness.directPaneRouter.mockReturnValue(direct);

    const { result, body, worker } = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/Playbook · Launch.html', placement: 'pane' },
      { useDefaultRouters: true },
    );

    expect(result.success).toBe(true);
    expect(body).toMatchObject({ opened: true, placement: 'pane', status: 'shown', fileId: 'file-1' });
    expect(worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(root.sent).toHaveLength(1);
    expect(captured).toHaveLength(1);
    expect(captured[0]).toMatchObject({ callerThreadId: 'thread-root', scope: 'own-thread', reopenIfClosed: true });
    expect(harness.sharedChipsPort).not.toHaveBeenCalled();
  });

  // Story: Default HTML pane mirror forwards toolCallId as undefined when unset (no stableToolCallId fallback) and never spills to ancestor chats
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: synthesizing a fake toolCallId via stableToolCallId() or mirroring into a parent chat when the caller's own tab isn't open
  it('omits toolCallId when unset and restricts HTML mirror strictly to own-thread scope', async() => {
    const parentTab = h.desk.openChat('tab-parent', 'thread-parent');
    h.desk.delegate('thread-child', 'thread-parent');
    const captured: ChatPaneShowRequest[] = [];
    const mirrorPort: ChatPaneShowPort = {
      show: vi.fn(async(req: ChatPaneShowRequest) => {
        captured.push(req);
        return h.desk.router.show(req);
      }),
    };

    const { result, body, worker } = await h.open(
      { threadId: 'thread-child', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { mirrorPaneRouter: async() => mirrorPort },
    );

    expect(result.success).toBe(true);
    expect(worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    expect(captured[0].scope).toBe('own-thread');
    expect(captured[0].toolCallId).toBeUndefined();
    expect(parentTab.sent).toEqual([]);
    expect(body).toMatchObject({ opened: true, placement: 'inline', mirroredToPane: false, paneStatus: 'recorded_not_visible' });
  });

  // Story: Opening multiple HTML mockups keeps every inline card in scrollback while mirroring each latest mockup to the single right pane, and dedupe keys isolate mirror vs inline-only calls
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: dropping prior inline cards, failing to replace the single pane with the latest mockup, or explicit inline suppressing an omitted-placement mirror within 1.5s (and vice versa)
  it('keeps multiple HTML inline cards while mirroring each to the pane, and isolates dedupe keys by mirrorToPane', async() => {
    const root = h.desk.openChat('tab-root', 'thread-root');
    harness.containerRequest.mockImplementation(async(path: string) => {
      if (path.includes('m1.html')) return json({ collectionId: 'collection-1', fileId: 'file-m1', folderPath: 'Projects/demo', kind: 'file' });
      if (path.includes('m2.html')) return json({ collectionId: 'collection-1', fileId: 'file-m2', folderPath: 'Projects/demo', kind: 'file' });
      throw new Error(`Unexpected Files endpoint: ${ path }`);
    });

    const registry = new RecentFileOpenRegistry(() => 1_000);
    const first = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { path: 'Projects/demo/m1.html' }, { recentOpenRegistry: registry });
    const second = await h.open({ threadId: 'thread-root', desktopChatVisible: true }, { path: 'Projects/demo/m2.html' }, { recentOpenRegistry: registry });

    expect(first.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(second.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(root.sent.map(entry => entry.payload.item)).toEqual([
      { kind: 'file', fileId: 'file-m1', path: 'Projects/demo/m1.html', name: 'm1.html' },
      { kind: 'file', fileId: 'file-m2', path: 'Projects/demo/m2.html', name: 'm2.html' },
    ]);

    // Reverse direction: omitted-placement mirror for m1.html does NOT suppress explicit placement:"inline" within 1.5s.
    const explicitAfterMirror = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/m1.html', placement: 'inline' },
      { recentOpenRegistry: registry },
    );
    expect(explicitAfterMirror.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect('mirroredToPane' in explicitAfterMirror.body).toBe(false);
    expect(root.sent).toHaveLength(2);

    // Forward direction: explicit placement:"inline" on a fresh registry does NOT suppress omitted-placement mirror within 1.5s.
    const freshRegistry = new RecentFileOpenRegistry(() => 2_000);
    const inlineOnly = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/m1.html', placement: 'inline' },
      { recentOpenRegistry: freshRegistry },
    );
    expect(inlineOnly.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(root.sent).toHaveLength(2);

    const mirrorAfterInline = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/m1.html' },
      { recentOpenRegistry: freshRegistry },
    );
    expect(mirrorAfterInline.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(mirrorAfterInline.body).toMatchObject({ opened: true, placement: 'inline', mirroredToPane: true, paneStatus: 'shown' });
    expect(root.sent).toHaveLength(3);
  });

  // Story: Folders named *.html/*.htm and ineligible callers (hidden/sub-agent/relayed/muted/thread-mismatch) never get inline cards or pane mirrors
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: treating a folder ending in .html/.htm as an HTML file, or mirroring hidden/sub-agent HTML opens into the pane
  it.each([
    ['folder foo.html', { path: 'Projects/demo/foo.html' }, { threadId: 'thread-root', desktopChatVisible: true }, { collectionId: 'collection-1', folderPath: 'Projects/demo/foo.html', kind: 'folder' }],
    ['folder dir.htm', { path: 'Projects/demo/dir.htm' }, { threadId: 'thread-root', desktopChatVisible: true }, { collectionId: 'collection-1', folderPath: 'Projects/demo/dir.htm', kind: 'folder' }],
    ['hidden sub-agent on .html', { path: 'Projects/demo/Playbook · Launch.html' }, { threadId: 'thread-root', desktopChatVisible: true, isSubAgent: true }, { collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' }],
    ['relayed turn on .html', { path: 'Projects/demo/Playbook · Launch.html' }, { threadId: 'thread-root', desktopChatVisible: true, relayed: true }, { collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' }],
    ['muted chat on .html', { path: 'Projects/demo/Playbook · Launch.html' }, { threadId: 'thread-root', desktopChatVisible: true, _muteWsChat: true }, { collectionId: 'collection-1', fileId: 'file-1', folderPath: 'Projects/demo', kind: 'file' }],
  ])('keeps %s off inline and pane mirror (routes to legacy tab fallback)', async(_label, input, metadata, resolvePayload) => {
    const root = h.desk.openChat('tab-root', 'thread-root');
    harness.activeWindow = undefined;
    harness.containerRequest.mockImplementationOnce(async() => json(resolvePayload));

    const { result, body, worker } = await h.open(metadata, input);

    expect(result.success).toBe(true);
    expect(body).toMatchObject({ opened: false });
    expect('mirroredToPane' in body).toBe(false);
    expect('paneStatus' in body).toBe(false);
    expect(worker.sendChatMessage).not.toHaveBeenCalled();
    expect(root.sent).toEqual([]);
    expect(h.paneRouter).not.toHaveBeenCalled();
  });

  // Story: Pane mirror errors, rejections, recorded_not_visible, and stalls never break or time out an already-emitted inline HTML card
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: pane router failures/timeouts failing files/open or tripping the outer FilesOpenCallBudget after the inline card is already posted
  it.each([
    ['throws an error', async() => { throw new Error('pane exploded') }, 'error'],
    ['returns rejected', async(): Promise<ChatPaneShowResult> => ({ status: 'rejected', reason: 'target-unresolved', message: 'cannot resolve' }), 'rejected'],
    ['returns recorded_not_visible', async(): Promise<ChatPaneShowResult> => ({ status: 'recorded_not_visible', requestId: 'req-1', threadId: 'thread-root', deduplicated: false }), 'recorded_not_visible'],
  ])('isolates inline HTML open when mirror router %s', async(_label, showImpl, expectedStatus) => {
    const mirrorPort: ChatPaneShowPort = { show: vi.fn(showImpl) };
    const { result, body, worker } = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { mirrorPaneRouter: async() => mirrorPort },
    );

    expect(result.success).toBe(true);
    expect(worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(body).toEqual({
      opened:         true,
      placement:      'inline',
      fileId:         'file-1',
      path:           'Projects/demo/mockup.html',
      name:           'mockup.html',
      mirroredToPane: false,
      paneStatus:     expectedStatus,
    });
  });

  // Story: Jonathon can retry a file open after pane delivery fails without getting a duplicate inline card
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: evicting the dedupe result after a pane failure or recorded_not_visible outcome once inline delivery succeeded
  it('preserves post-inline dedupe when the pane mirror is not visible', async() => {
    const registry = new RecentFileOpenRegistry(() => 1_000);
    const mirrorPort: ChatPaneShowPort = { show: vi.fn(async(): Promise<ChatPaneShowResult> => ({ status: 'recorded_not_visible', requestId: 'req-1', threadId: 'thread-root', deduplicated: false })) };
    const first = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { recentOpenRegistry: registry, mirrorPaneRouter: async() => mirrorPort },
    );
    const second = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { recentOpenRegistry: registry, mirrorPaneRouter: async() => mirrorPort },
    );

    expect(first.body).toMatchObject({ opened: true, mirroredToPane: false, paneStatus: 'recorded_not_visible' });
    expect(second.body).toEqual(first.body);
    expect(first.worker.sendChatMessage).toHaveBeenCalledTimes(1);
    expect(second.worker.sendChatMessage).not.toHaveBeenCalled();
    expect(mirrorPort.show).toHaveBeenCalledTimes(1);
  });

  // Story: A stalled pane mirror times out at its bounded local limit (1500ms or remaining budget minus 250ms) without tripping the outer FilesOpenCallBudget
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: a hung pane router stalling files/open until the outer 10.5s call budget aborts an already-delivered inline HTML card
  it('times out a stalled HTML pane mirror cleanly at both 1500ms and remaining-budget-minus-250ms without tripping outer budget', async() => {
    vi.useFakeTimers();
    const stalledPort: ChatPaneShowPort = { show: vi.fn(() => new Promise<ChatPaneShowResult>(() => {})) };

    // 1. Standard 10.5s budget -> mirror caps at 1500ms local timeout.
    const longBudgetPending = h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { mirrorPaneRouter: async() => stalledPort, openBudgetFactory: () => new FilesOpenCallBudget(10_500) },
    );
    await vi.advanceTimersByTimeAsync(1_500);
    const longResult = await longBudgetPending;
    expect(longResult.result.success).toBe(true);
    expect(longResult.body).toMatchObject({ opened: true, placement: 'inline', mirroredToPane: false, paneStatus: 'timeout' });

    // 2. Tight 600ms budget -> mirror caps at 600 - 250 = 350ms, finishing cleanly before the 600ms outer budget fires.
    const tightBudgetPending = h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { mirrorPaneRouter: async() => stalledPort, openBudgetFactory: () => new FilesOpenCallBudget(600) },
    );
    await vi.advanceTimersByTimeAsync(350);
    const tightResult = await tightBudgetPending;
    expect(tightResult.result.success).toBe(true);
    expect(tightResult.body).toMatchObject({ opened: true, placement: 'inline', mirroredToPane: false, paneStatus: 'timeout' });

    // 3. Budget <= 250ms remaining -> returns timeout immediately without even invoking the mirror router.
    const untouchedPort: ChatPaneShowPort = { show: vi.fn() };
    const tinyResult = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      { mirrorPaneRouter: async() => untouchedPort, openBudgetFactory: () => new FilesOpenCallBudget(200) },
    );
    expect(tinyResult.result.success).toBe(true);
    expect(tinyResult.body).toMatchObject({ opened: true, placement: 'inline', mirroredToPane: false, paneStatus: 'timeout' });
    expect(untouchedPort.show).not.toHaveBeenCalled();
  });

  // Story: If emitting the inline HTML card fails, the error propagates and the pane mirror is never called
  // Asked: 2026-12-19 · Source: Desktop HTML Mockup Inline + Single-Pane Mirror spec (Epic PR #4343)
  // Catches: opening the side pane as a side effect when inline card delivery failed
  it('propagates inline delivery failure and never calls the pane mirror router', async() => {
    const mirrorPort: ChatPaneShowPort = { show: vi.fn() };
    const { result } = await h.open(
      { threadId: 'thread-root', desktopChatVisible: true },
      { path: 'Projects/demo/mockup.html' },
      {
        mirrorPaneRouter: async() => mirrorPort,
        sendChatMessage:  vi.fn(async() => { throw new Error('inline transport down') }),
      },
    );

    expect(result.success).toBe(false);
    expect(result.error).toContain('inline transport down');
    expect(mirrorPort.show).not.toHaveBeenCalled();
  });
});

afterAll(() => toolDecisionPort.register(new UnavailableToolDecisionPort()));
