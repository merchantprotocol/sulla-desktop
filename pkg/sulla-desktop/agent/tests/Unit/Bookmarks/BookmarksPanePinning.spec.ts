// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { reactive, ref } from 'vue';

import type { BookmarkRecord } from '@pkg/agent/database/models/BrowserBookmarkModel';

const harness = vi.hoisted(() => {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  let rows: BookmarkRecord[] = [];
  let dockerResult: { available: boolean; links: Array<{ id: string; container: string; title: string; url: string }> } = {
    available: false,
    links:     [],
  };
  let nextId = 100;

  const calls = {
    create:        [] as unknown[],
    update:        [] as unknown[],
    reorderPinned: [] as string[][],
    delete:        [] as string[],
    move:          [] as unknown[],
  };

  function emit(channel: string, ...args: unknown[]): void {
    for (const fn of listeners.get(channel) ?? []) fn({}, ...args);
  }

  const ipcRenderer = {
    invoke: vi.fn(async(channel: string, ...args: unknown[]) => {
      switch (channel) {
      case 'bookmarks:list':
        return rows.map(r => ({ ...r }));
      case 'bookmarks:docker-links':
        return dockerResult;
      case 'bookmarks:create': {
        const input = args[0] as {
          kind:            'bookmark' | 'folder';
          title?:          string;
          url?:            string;
          parentId?:       string | null;
          pinned?:         boolean;
          pinnedPosition?: number | null;
        };
        calls.create.push(input);
        const created: BookmarkRecord = {
          id:             `bm-created-${ nextId++ }`,
          parent_id:      input.parentId ?? null,
          kind:           input.kind,
          title:          input.title || 'Untitled',
          url:            input.kind === 'bookmark' ? (input.url ?? null) : null,
          favicon:        null,
          position:       rows.length,
          pinned:         Boolean(input.pinned),
          pinnedPosition: input.pinned ? (input.pinnedPosition ?? rows.filter(r => r.pinned).length) : null,
          created_at:     '2026-12-17T12:00:00.000Z',
          updated_at:     '2026-12-17T12:00:00.000Z',
        };
        rows.push(created);

        return { ...created };
      }
      case 'bookmarks:update': {
        const [id, patch] = args as [string, Partial<BookmarkRecord>];
        calls.update.push({ id, patch });
        rows = rows.map(r => (r.id === id ? { ...r, ...patch } : r));

        return rows.find(r => r.id === id);
      }
      case 'bookmarks:reorder-pinned': {
        const [ids] = args as [string[]];
        calls.reorderPinned.push([...ids]);
        rows = rows.map((r) => {
          const idx = ids.indexOf(r.id);

          return idx >= 0 ? { ...r, pinned: true, pinnedPosition: idx } : r;
        });

        return true;
      }
      case 'bookmarks:delete': {
        const [id] = args as [string];
        calls.delete.push(id);
        rows = rows.filter(r => r.id !== id);

        return true;
      }
      case 'bookmarks:move': {
        calls.move.push(args);

        return true;
      }
      default:
        return undefined;
      }
    }),
    on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel)!.add(listener);
    }),
    removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
      listeners.get(channel)?.delete(listener);
    }),
    send: vi.fn(),
  };

  const routerPush = vi.fn(async() => undefined);
  const openDocumentTab = vi.fn();
  const openWorkspaceTab = vi.fn(async() => undefined);
  const openInPreviewTab = vi.fn((url: string, title?: string) => ({ id: `preview-${ url }`, url, title: title ?? url }));
  const promoteTab = vi.fn();
  const createTab = vi.fn((url: string) => ({ id: `tab-${ url }`, url }));
  const updateTab = vi.fn();

  return {
    ipcRenderer,
    routerPush,
    openDocumentTab,
    openWorkspaceTab,
    openInPreviewTab,
    promoteTab,
    createTab,
    updateTab,
    calls,
    emit,
    reset(seed: BookmarkRecord[], docker: typeof dockerResult = { available: false, links: [] }) {
      rows = seed.map(r => ({ ...r }));
      dockerResult = docker;
      nextId = 100;
      calls.create.length = 0;
      calls.update.length = 0;
      calls.reorderPinned.length = 0;
      calls.delete.length = 0;
      calls.move.length = 0;
      routerPush.mockClear();
      openDocumentTab.mockClear();
      openWorkspaceTab.mockClear();
      openInPreviewTab.mockClear();
      promoteTab.mockClear();
      createTab.mockClear();
      updateTab.mockClear();
    },
    setRows(seed: BookmarkRecord[]) {
      rows = seed.map(r => ({ ...r }));
    },
  };
});

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: harness.ipcRenderer }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: harness.routerPush }) }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({
  openDocumentTab:  harness.openDocumentTab,
  openWorkspaceTab: harness.openWorkspaceTab,
  useBrowserTabs:   () => ({
    tabs:             reactive([]),
    previewTabId:     ref<string | null>(null),
    openInPreviewTab: harness.openInPreviewTab,
    promoteTab:       harness.promoteTab,
    createTab:        harness.createTab,
    updateTab:        harness.updateTab,
  }),
}));
vi.mock('@pkg/pages/chat/services/historyRestore', () => ({
  restoreChatFromHistory: vi.fn(() => ({ id: 'restored-tab' })),
}));

import { useBookmarks } from '@pkg/composables/useBookmarks';
import BookmarksPane from '@pkg/pages/bookmarks/BookmarksPane.vue';

function record(overrides: Partial<BookmarkRecord> = {}): BookmarkRecord {
  return {
    id:             'bm-1',
    parent_id:      null,
    kind:           'bookmark',
    title:          'Morning Dashboard',
    url:            'sulla-file://file_dash1?path=Dashboards%2Fmorning.html&name=morning.html',
    favicon:        null,
    position:       0,
    pinned:         false,
    pinnedPosition: null,
    created_at:     '2026-12-17T10:00:00.000Z',
    updated_at:     '2026-12-17T10:00:00.000Z',
    ...overrides,
  };
}

const mounted: VueWrapper[] = [];

async function mountPane(
  seed: BookmarkRecord[],
  docker = { available: false, links: [] as Array<{ id: string; container: string; title: string; url: string }> },
): Promise<VueWrapper> {
  harness.reset(seed, docker);
  await useBookmarks().refresh();
  const wrapper = mount(BookmarksPane, { props: {} });
  mounted.push(wrapper);
  await flushPromises();

  return wrapper;
}

beforeEach(() => {
  localStorage.clear();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
});

describe('BookmarksPane pinning, reordering, prompt pill form, undo, and B1 guards', () => {
  // Story: BookmarksPane shows pinned bookmarks in pinnedPosition order with kind icons and updates live on bookmarks:changed
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A2)
  // Catches: pinned section showing stale items, wrong order, or missing kind indicators
  it('renders pinned bookmarks ordered by pinnedPosition with kind icons and updates live', async() => {
    const wrapper = await mountPane([]);
    expect(wrapper.find('.bm-pinned-count').text()).toBe('0');
    expect(wrapper.find('.bm-pinned-empty').exists()).toBe(true);

    harness.setRows([
      record({ id: 'p-prompt', title: 'Standup', url: 'sulla-prompt://Draft%20standup', pinned: true, pinnedPosition: 2 }),
      record({ id: 'p-file', title: 'Ops Dashboard', url: 'sulla-file://file_ops?path=Dashboards%2Fops.html&name=ops.html', pinned: true, pinnedPosition: 0 }),
      record({ id: 'p-web', title: 'Docs', url: 'https://sulladesktop.com', pinned: true, pinnedPosition: 1 }),
    ]);
    harness.emit('bookmarks:changed');
    await flushPromises();

    expect(wrapper.find('.bm-pinned-count').text()).toBe('3');
    const pinRows = wrapper.findAll('.bm-pin-row');
    expect(pinRows.map(row => row.attributes('data-pin-id'))).toEqual(['p-file', 'p-web', 'p-prompt']);
    expect(pinRows.map(row => row.find('[data-kind]').attributes('data-kind'))).toEqual(['file', 'url', 'prompt']);
  });

  // Story: Users can reorder pinned bookmarks with up/down controls and drag-and-drop
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A6)
  // Catches: broken reorder buttons, enabled boundary buttons, or drag-drop failing to persist new pinned order
  it('reorders pinned bookmarks via move-up, move-down, and drag-and-drop', async() => {
    const wrapper = await mountPane([
      record({ id: 'a', title: 'First', url: 'https://a.example', pinned: true, pinnedPosition: 0 }),
      record({ id: 'b', title: 'Second', url: 'https://b.example', pinned: true, pinnedPosition: 1 }),
      record({ id: 'c', title: 'Third', url: 'https://c.example', pinned: true, pinnedPosition: 2 }),
    ]);

    const firstRow = wrapper.find('.bm-pin-row[data-pin-id="a"]');
    const lastRow = wrapper.find('.bm-pin-row[data-pin-id="c"]');
    expect(firstRow.find('button[aria-label="Move up"]').attributes('disabled')).toBeDefined();
    expect(lastRow.find('button[aria-label="Move down"]').attributes('disabled')).toBeDefined();

    await firstRow.find('button[aria-label="Move down"]').trigger('click');
    await flushPromises();
    expect(harness.calls.reorderPinned[0]).toEqual(['b', 'a', 'c']);
    expect(wrapper.findAll('.bm-pin-row').map(r => r.attributes('data-pin-id'))).toEqual(['b', 'a', 'c']);

    // Drag third item ('c') onto first item ('b')
    const dataTransfer = { effectAllowed: '', dropEffect: '', setData: vi.fn() };
    await wrapper.find('.bm-pin-row[data-pin-id="c"]').trigger('dragstart', { dataTransfer });
    await wrapper.find('.bm-pin-row[data-pin-id="b"]').trigger('dragover', { dataTransfer });
    await wrapper.find('.bm-pin-row[data-pin-id="b"]').trigger('drop', { dataTransfer });
    await flushPromises();

    expect(harness.calls.reorderPinned[1]).toEqual(['c', 'b', 'a']);
    expect(wrapper.findAll('.bm-pin-row').map(r => r.attributes('data-pin-id'))).toEqual(['c', 'b', 'a']);
  });

  // Story: Clicking a prompt bookmark opens chat with its decoded prompt, and the inline prompt pill form validates and creates pinned prompts
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md (A5, B1)
  // Catches: prompt bookmarks opening a web preview tab or the prompt form submitting empty prompts
  it('routes prompt bookmark clicks to chat and validates inline prompt pill creation', async() => {
    const prompt = 'Summarize ☀️ calendar & unread mail';
    const wrapper = await mountPane([
      record({
        id:             'p-1',
        title:          'Morning Brief',
        url:            `sulla-prompt://${ encodeURIComponent(prompt) }`,
        pinned:         true,
        pinnedPosition: 0,
      }),
    ]);

    await wrapper.find('.bm-pin-row[data-pin-id="p-1"]').trigger('click');
    await flushPromises();

    expect(harness.openWorkspaceTab).toHaveBeenCalledWith({
      mode:              'chat',
      initialPrompt:     prompt,
      initialPromptMode: 'new-chat',
    });
    expect(harness.openInPreviewTab).not.toHaveBeenCalled();

    // Open inline prompt pill form and test invalid empty submission first
    await wrapper.find('.bm-add-prompt-trigger').trigger('click');
    await wrapper.find('form.bm-prompt-form').trigger('submit');
    await flushPromises();

    expect(wrapper.find('[role="alert"]').text()).toContain('cannot be empty');
    expect(harness.calls.create).toHaveLength(0);

    // Fill valid label and prompt and submit
    await wrapper.find('#bm-prompt-label-input').setValue('Evening Wrap');
    await wrapper.find('#bm-prompt-text-input').setValue('List open tasks for tomorrow');
    await wrapper.find('form.bm-prompt-form').trigger('submit');
    await flushPromises();

    expect(harness.calls.create).toHaveLength(1);
    expect(harness.calls.create[0]).toMatchObject({
      kind:   'bookmark',
      title:  'Evening Wrap',
      url:    `sulla-prompt://${ encodeURIComponent('List open tasks for tomorrow') }`,
      pinned: true,
    });
    expect(wrapper.find('form.bm-prompt-form').exists()).toBe(false);
  });

  // Story: Unpinning or deleting a pinned bookmark removes it immediately, and Undo restores its pinned state and position
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (A7)
  // Catches: unpin leaving stale pill, or Undo losing pinned=true / pinnedPosition after accidental deletion
  it('unpins immediately and preserves pinned state and pinnedPosition when undoing deletion', async() => {
    const wrapper = await mountPane([
      record({ id: 'p-a', title: 'Keep Me', url: 'https://keep.example', pinned: true, pinnedPosition: 0, position: 0 }),
      record({ id: 'p-b', title: 'Delete Me', url: 'https://del.example', pinned: true, pinnedPosition: 4.5, position: 1 }),
    ]);

    // Unpin p-a from the Pinned section
    await wrapper.find('.bm-pin-row[data-pin-id="p-a"] button[aria-label="Unpin from Start Page"]').trigger('click');
    await flushPromises();
    expect(wrapper.findAll('.bm-pin-row').map(r => r.attributes('data-pin-id'))).toEqual(['p-b']);

    // Delete p-b from the All Bookmarks list
    const treeRows = wrapper.findAll('.bm-row');
    const delRow = treeRows.find(r => r.text().includes('Delete Me'));
    expect(delRow).toBeDefined();
    await delRow!.find('button[aria-label="Delete"]').trigger('click');
    await flushPromises();

    expect(harness.calls.delete).toEqual(['p-b']);
    expect(wrapper.find('.bm-pinned-empty').exists()).toBe(true);
    expect(wrapper.find('.bm-toast').text()).toContain('Deleted');

    // Click Undo and verify pinned + pinnedPosition are preserved
    await wrapper.find('.bm-toast button').trigger('click');
    await flushPromises();

    expect(harness.calls.create).toHaveLength(1);
    expect(harness.calls.create[0]).toMatchObject({
      kind:           'bookmark',
      url:            'https://del.example',
      title:          'Delete Me',
      pinned:         true,
      pinnedPosition: 4.5,
    });
    expect(wrapper.find('.bm-pinned-count').text()).toBe('1');
  });

  // Story: Folders and readonly live Docker rows cannot be pinned, and malformed prompt bookmarks show an error cleanly
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/ACCEPTANCE-start-page-pills.md (B1)
  // Catches: exposing pin toggles on folders/Docker rows or crashing on malformed sulla-prompt:// links
  it('blocks pinning folders and readonly Docker rows and surfaces malformed prompt errors cleanly', async() => {
    const wrapper = await mountPane(
      [
        record({ id: 'folder-1', kind: 'folder', title: 'Work Folder', url: null, pinned: false, position: 0 }),
        record({ id: 'bad-prompt', kind: 'bookmark', title: 'Corrupt Prompt', url: 'sulla-prompt://%E0%A4%A', pinned: false, position: 1 }),
      ],
      {
        available: true,
        links:     [{ id: 'docker:c1', container: 'stirling', title: 'Stirling-PDF', url: 'http://localhost:30201' }],
      },
    );

    const rows = wrapper.findAll('.bm-row');
    const folderRow = rows.find(r => r.text().includes('Work Folder'))!;
    const dockerRow = rows.find(r => r.text().includes('Stirling-PDF'))!;
    const badPromptRow = rows.find(r => r.text().includes('Corrupt Prompt'))!;

    expect(folderRow.find('.bm-pin-btn').exists()).toBe(false);
    expect(dockerRow.find('.bm-pin-btn').exists()).toBe(false);

    // Folder context menu disables pinning explicitly
    await folderRow.trigger('contextmenu', { clientX: 20, clientY: 20 });
    await flushPromises();
    const disabledMenuBtn = wrapper.find('.bm-context-menu button[disabled]');
    expect(disabledMenuBtn.exists()).toBe(true);
    expect(disabledMenuBtn.text()).toContain("Folders can't be pinned");

    // Clicking malformed prompt bookmark shows an error toast instead of opening a browser preview tab
    await badPromptRow.trigger('click');
    await flushPromises();
    expect(wrapper.find('.bm-toast-error').text()).toContain('malformed');
    expect(harness.openWorkspaceTab).not.toHaveBeenCalled();
    expect(harness.openInPreviewTab).not.toHaveBeenCalled();
  });
});
