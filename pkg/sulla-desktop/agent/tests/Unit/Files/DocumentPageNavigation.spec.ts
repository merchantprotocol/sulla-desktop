// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const harness = vi.hoisted(() => ({
  collections:   [] as Array<{ id: string; name: string }>,
  metadata:      new Map<string, () => Promise<unknown>>(),
  folders:       new Map<string, () => Promise<{ files: unknown[]; nextCursor: string | null; hasMore: boolean }>>(),
  shellMounts:   0,
  shellUnmounts: 0,
}));

vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn((channel: string, input?: { fileId?: string; path?: string; collectionId?: string }) => {
      if (channel === 'sulla-files:collections') return Promise.resolve(harness.collections);
      if (channel === 'sulla-files:metadata') {
        return (harness.metadata.get(input?.fileId ?? '') ?? (() => Promise.reject(new Error('404 not found'))))();
      }
      if (channel === 'sulla-files:list-page') {
        const key = `${ input?.collectionId ?? '' }|${ input?.path ?? '' }`;
        const provider = harness.folders.get(key) ?? harness.folders.get(input?.path ?? '');
        return provider ? provider() : Promise.resolve({ files: [], nextCursor: null, hasMore: false });
      }
      return Promise.resolve(undefined);
    }),
    on:             vi.fn(),
    removeListener: vi.fn(),
    send:           vi.fn(),
    sendSync:       vi.fn(),
  },
}));

vi.mock('@pkg/pages/files/editor/DocumentEditorShell.vue', async() => {
  const { defineComponent, h, onMounted, onUnmounted } = await import('vue');
  return {
    default: defineComponent({
      name:  'DocumentEditorShell',
      props: {
        dataSource:   { type: Object, required: true },
        collectionId: { type: String, default: '' },
        item:         { type: Object, required: true },
        reloadKey:    { type: Number, default: undefined },
        canBack:      { type: Boolean, default: false },
        canForward:   { type: Boolean, default: false },
      },
      emits: ['back', 'navigate', 'openExternal', 'navigateHistory', 'saved'],
      setup(props) {
        onMounted(() => { harness.shellMounts += 1 });
        onUnmounted(() => { harness.shellUnmounts += 1 });
        return () => h('div', {
          class:           'stub-editor-shell',
          'data-file-id':  (props.item as { id: string }).id,
          'data-path':     (props.item as { path: string }).path,
          'data-can-back': String(props.canBack),
          'data-can-fwd':  String(props.canForward),
        });
      },
    }),
  };
});

import { useBrowserTabs } from '@pkg/composables/useBrowserTabs';
import { WorkspaceTabLauncher } from '@pkg/composables/WorkspaceTabLauncher';
import DocumentPage from '@pkg/pages/DocumentPage.vue';
import { DesktopFilesDataSource } from '@pkg/pages/files/DesktopFilesDataSource';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const COL_A = 'col-alpha';
const COL_B = 'col-beta';

function htmlRecord(id: string, path: string, collectionId = COL_A, extra: Record<string, unknown> = {}) {
  return {
    id,
    path,
    collection_id:      collectionId,
    current_version_id: `${ id }-v1`,
    mime:               'text/html',
    size:               64,
    updated_at:         '2026-12-18T12:00:00Z',
    created_by_type:    'user',
    created_by_id:      'u1',
    version_count:      1,
    ...extra,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const store = useBrowserTabs();
const mounted: VueWrapper[] = [];

beforeEach(() => {
  harness.collections = [{ id: COL_A, name: 'Alpha' }, { id: COL_B, name: 'Beta' }];
  harness.metadata.clear();
  harness.folders.clear();
  harness.shellMounts = 0;
  harness.shellUnmounts = 0;
  vi.mocked(ipcRenderer.invoke).mockClear();
  // jsdom has no ResizeObserver; FilesBrowserLifecycle.mount needs one for the grid.
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  for (const tab of [...store.tabs]) store.releaseTab(tab.id);
});

afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
  for (const tab of [...store.tabs]) store.releaseTab(tab.id);
  WorkspaceTabLauncher.resetShared();
  window.history.replaceState({}, '', '/');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('DocumentPage single-pass direct load, relative link navigation, Back/Forward & race resilience', () => {
  // Story: Opening a document without collectionId backfills collectionId once without double-loading or remounting DocumentEditorShell
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1)
  // Catches: syncTabDocument backfilling collectionId triggering the documentFile watcher to clear item, unmount the shell, or re-fetch collections/metadata
  it('backfills collectionId on initial load without double-loading or remounting DocumentEditorShell', async() => {
    const loadSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'load');
    const sidebarSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'loadSidebar');
    const pageA = htmlRecord('file-a', 'Dashboards/morning.html', COL_A);
    harness.metadata.set('file-a', () => Promise.resolve(pageA));

    const tab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'morning.html',
      documentFile: { fileId: 'file-a', path: 'Dashboards/morning.html' },
    });

    const wrapper = mount(DocumentPage, {
      props: { tabId: tab.id, documentFile: { ...tab.documentFile! } },
    });
    mounted.push(wrapper);
    await flushPromises();

    // Tab store received backfilled collectionId.
    expect(tab.documentFile?.collectionId).toBe(COL_A);
    // Simulate parent propagating the updated tab.documentFile prop back down.
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();

    expect(loadSpy).not.toHaveBeenCalled();
    // The editor-hosted FilesBrowser loads the sidebar exactly once (#5088); that is its only
    // collections fetch, so DocumentPage itself must still fetch collections only once.
    expect(sidebarSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([ch]) => ch === 'sulla-files:collections')).toHaveLength(2);
    expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([ch]) => ch === 'sulla-files:metadata')).toHaveLength(1);
    expect(harness.shellMounts).toBe(1);
    expect(harness.shellUnmounts).toBe(0);
  });

  // Story: Clicking relative links and Back/Forward updates the document in-place without unmounting DocumentEditorShell or calling DesktopFilesDataSource.load()
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N2, N3)
  // Catches: relative link navigation or Back/Forward remounting the editor shell, cold-booting File Manager, or failing to keep canBack/canForward reactive
  it('navigates A -> B -> C and Back/Forward in-place with zero shell unmounts and zero File Manager load() calls', async() => {
    const loadSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'load');
    const sidebarSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'loadSidebar');
    const pageA = htmlRecord('file-a', 'Reports/a.html');
    const pageB = htmlRecord('file-b', 'Reports/b.html');
    const pageC = htmlRecord('file-c', 'Reports/sub/c.html');
    harness.metadata.set('file-a', () => Promise.resolve(pageA));
    harness.folders.set(`${ COL_A }|Reports`, () => Promise.resolve({ files: [pageA, pageB], nextCursor: null, hasMore: false }));
    harness.folders.set(`${ COL_A }|Reports/sub`, () => Promise.resolve({ files: [pageC], nextCursor: null, hasMore: false }));

    const tab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'a.html',
      documentFile: { fileId: 'file-a', path: 'Reports/a.html', collectionId: COL_A },
    });

    const wrapper = mount(DocumentPage, {
      props: { tabId: tab.id, documentFile: { ...tab.documentFile! } },
    });
    mounted.push(wrapper);
    await flushPromises();

    const shell = () => wrapper.findComponent({ name: 'DocumentEditorShell' });
    expect(shell().props('item')).toMatchObject({ id: 'file-a', path: 'Reports/a.html' });
    expect(shell().props('canBack')).toBe(false);
    expect(shell().props('canForward')).toBe(false);

    // Navigate A -> B
    shell().vm.$emit('navigate', './b.html');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-b', path: 'Reports/b.html' });
    expect(tab.title).toBe('b.html');
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(false);

    // Navigate B -> C
    shell().vm.$emit('navigate', 'sub/c.html');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-c', path: 'Reports/sub/c.html' });
    expect(tab.title).toBe('c.html');
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(false);

    // Back C -> B -> A
    shell().vm.$emit('navigateHistory', 'back');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-b', path: 'Reports/b.html' });
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(true);

    shell().vm.$emit('navigateHistory', 'back');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-a', path: 'Reports/a.html' });
    expect(shell().props('canBack')).toBe(false);
    expect(shell().props('canForward')).toBe(true);

    // Forward A -> B -> C
    shell().vm.$emit('navigateHistory', 'forward');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-b', path: 'Reports/b.html' });

    shell().vm.$emit('navigateHistory', 'forward');
    await flushPromises();
    await wrapper.setProps({ documentFile: { ...tab.documentFile! } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-c', path: 'Reports/sub/c.html' });
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(false);

    expect(loadSpy).not.toHaveBeenCalled();
    // In-place navigation must not re-run the sidebar load either.
    expect(sidebarSpy).toHaveBeenCalledTimes(1);
    expect(harness.shellMounts).toBe(1);
    expect(harness.shellUnmounts).toBe(0);
  });

  // Story: Failed Back navigation rolls back history index cleanly and switching collections resets navigation history
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N3)
  // Catches: failed Back leaving history pointer corrupted/desynced or stale history surviving across a collection switch
  it('rolls back Back history index if the previous file was deleted, and resets history on external collection switch', async() => {
    const pageA = htmlRecord('file-a', 'Reports/a.html', COL_A);
    const pageB = htmlRecord('file-b', 'Reports/b.html', COL_A);
    const pageOtherCol = htmlRecord('file-beta', 'Other/beta.html', COL_B);
    let aDeleted = false;

    harness.metadata.set('file-a', () => Promise.resolve(pageA));
    harness.metadata.set('file-beta', () => Promise.resolve(pageOtherCol));
    harness.folders.set(`${ COL_A }|Reports`, () => Promise.resolve({
      files:      [aDeleted ? { ...pageA, deleted_at: '2026-12-18T13:00:00Z' } : pageA, pageB],
      nextCursor: null,
      hasMore:    false,
    }));

    const tab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'a.html',
      documentFile: { fileId: 'file-a', path: 'Reports/a.html', collectionId: COL_A },
    });

    const wrapper = mount(DocumentPage, {
      props: { tabId: tab.id, documentFile: { ...tab.documentFile! } },
    });
    mounted.push(wrapper);
    await flushPromises();

    const shell = () => wrapper.findComponent({ name: 'DocumentEditorShell' });
    shell().vm.$emit('navigate', 'b.html');
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-b' });
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(false);

    // Delete pageA, then press Back -> should fail gracefully, keep pageB, and roll back canBack=true / canForward=false.
    aDeleted = true;
    shell().vm.$emit('navigateHistory', 'back');
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-b' });
    expect(shell().props('canBack')).toBe(true);
    expect(shell().props('canForward')).toBe(false);
    expect(wrapper.find('[role="alert"]').text()).toContain('File not found: Reports/a.html');

    // Switch externally to a file in COL_B -> navigation history must reset.
    await wrapper.setProps({ documentFile: { fileId: 'file-beta', path: 'Other/beta.html', collectionId: COL_B } });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-beta', path: 'Other/beta.html' });
    expect(shell().props('canBack')).toBe(false);
    expect(shell().props('canForward')).toBe(false);
  });

  // Story: Rapid relative link clicks resolving out of order never overwrite the latest page, missing links show a dismissible notice, and https:// links open in a browser tab
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8)
  // Catches: stale link lookup painting over the newest target, missing links destroying current page, or external links failing to open browser tabs
  it('enforces generation guards on rapid out-of-order link clicks, keeps current page on missing links, and opens https links in browser tabs', async() => {
    const pageA = htmlRecord('file-a', 'Site/a.html');
    const pageB = htmlRecord('file-b', 'Site/dir1/b.html');
    const pageC = htmlRecord('file-c', 'Site/dir2/c.html');
    const pageD = htmlRecord('file-d', 'Site/dir3/d.html');
    const dir1 = deferred<{ files: unknown[]; nextCursor: string | null; hasMore: boolean }>();
    const dir2 = deferred<{ files: unknown[]; nextCursor: string | null; hasMore: boolean }>();
    const dir3 = deferred<{ files: unknown[]; nextCursor: string | null; hasMore: boolean }>();

    harness.metadata.set('file-a', () => Promise.resolve(pageA));
    harness.folders.set(`${ COL_A }|Site/dir1`, () => dir1.promise);
    harness.folders.set(`${ COL_A }|Site/dir2`, () => dir2.promise);
    harness.folders.set(`${ COL_A }|Site/dir3`, () => dir3.promise);
    harness.folders.set(`${ COL_A }|Site`, () => Promise.resolve({ files: [pageA], nextCursor: null, hasMore: false }));

    const tab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'a.html',
      documentFile: { fileId: 'file-a', path: 'Site/a.html', collectionId: COL_A },
    });

    const wrapper = mount(DocumentPage, {
      props: { tabId: tab.id, documentFile: { ...tab.documentFile! } },
    });
    mounted.push(wrapper);
    await flushPromises();

    const shell = () => wrapper.findComponent({ name: 'DocumentEditorShell' });

    // Fire 3 rapid link clicks before any resolve.
    shell().vm.$emit('navigate', 'dir1/b.html');
    shell().vm.$emit('navigate', 'dir2/c.html');
    shell().vm.$emit('navigate', 'dir3/d.html');

    // Latest resolves first, older responses resolve afterward.
    dir3.resolve({ files: [pageD], nextCursor: null, hasMore: false });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-d', path: 'Site/dir3/d.html' });

    dir1.resolve({ files: [pageB], nextCursor: null, hasMore: false });
    dir2.resolve({ files: [pageC], nextCursor: null, hasMore: false });
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-d', path: 'Site/dir3/d.html' });

    // Clicking a missing relative link shows a dismissible notice without destroying current page.
    shell().vm.$emit('navigate', '../missing.html');
    await flushPromises();
    expect(shell().props('item')).toMatchObject({ id: 'file-d', path: 'Site/dir3/d.html' });
    const alert = wrapper.find('[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.text()).toContain('File not found: Site/missing.html');
    await alert.find('button[aria-label="Dismiss notice"]').trigger('click');
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);

    // External https:// links open in a browser tab; non-http(s) schemes are ignored.
    const navigateEvents: string[] = [];
    const onNav = (ev: Event) => navigateEvents.push((ev as CustomEvent<{ tabId: string }>).detail.tabId);
    window.addEventListener('sulla:navigate-tab', onNav);
    try {
      shell().vm.$emit('openExternal', 'javascript:alert(1)');
      expect(navigateEvents).toHaveLength(0);

      shell().vm.$emit('openExternal', 'https://sulladesktop.com/docs');
      await flushPromises();
      expect(navigateEvents).toHaveLength(1);
      const browserTab = store.tabs.find(t => t.id === navigateEvents[0]);
      expect(browserTab?.mode).toBe('browser');
      expect(browserTab?.url).toBe('https://sulladesktop.com/docs');
    } finally {
      window.removeEventListener('sulla:navigate-tab', onNav);
    }
  });

  // Story: External http(s) links and Back to Files inside an isolated Paper tab forward through internal-tab-view:open-workspace-tab while rejecting unsafe schemes, and still work locally in the main window
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8)
  // Catches: external links or Back to Files opening dead local tabs inside an isolated tabHost=1 renderer, or unsafe schemes (javascript:, data:, file:, ftp:, sulla-file:, app:) leaking to open-workspace-tab
  it('forwards external http(s) links and backToFiles via open-workspace-tab when isolated (tabHost=1) and handles both locally in the main window', async() => {
    const nestedPage = htmlRecord('file-nested', 'Reports/Sub/summary.html', COL_A);
    const rootPage = htmlRecord('file-root', 'notes.html', COL_A);
    harness.metadata.set('file-nested', () => Promise.resolve(nestedPage));
    harness.metadata.set('file-root', () => Promise.resolve(rootPage));

    // 1. Isolated Paper tab (tabHost=1): openExternal and backToFiles forward over IPC to host owner.
    window.history.replaceState({}, '', '/?tabHost=1&tabId=paper-iso-n8');
    const isolatedTab = store.createTab('about:blank', {
      mode:         'paper',
      title:        'summary.html',
      documentFile: { fileId: 'file-nested', path: 'Reports/Sub/summary.html', collectionId: COL_A },
    });
    const wrapper = mount(DocumentPage, {
      props: { tabId: isolatedTab.id, documentFile: { ...isolatedTab.documentFile! } },
    });
    mounted.push(wrapper);
    await flushPromises();

    vi.mocked(ipcRenderer.invoke).mockClear();
    const tabCountBefore = store.tabs.length;
    const shell = () => wrapper.findComponent({ name: 'DocumentEditorShell' });

    // Unsafe and malformed schemes must be rejected with zero IPC calls.
    for (const badUrl of [
      '',
      '   ',
      'not a url',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'file:///etc/passwd',
      'ftp://example.com/archive.zip',
      'sulla-file://file_1?path=index.html',
      'app://./index.html',
    ]) {
      shell().vm.$emit('openExternal', badUrl);
    }
    await flushPromises();
    expect(vi.mocked(ipcRenderer.invoke)).not.toHaveBeenCalled();

    // Valid https:// and http:// links forward cleanly to host owner window.
    shell().vm.$emit('openExternal', '  https://sulladesktop.com/guide?ref=paper  ');
    shell().vm.$emit('openExternal', 'http://localhost:30201/status');
    await flushPromises();

    const workspaceCalls = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([ch]) => ch === 'internal-tab-view:open-workspace-tab');
    expect(workspaceCalls()).toEqual([
      ['internal-tab-view:open-workspace-tab', {
        mode:  'browser',
        url:   'https://sulladesktop.com/guide?ref=paper',
        title: 'https://sulladesktop.com/guide?ref=paper',
      }],
      ['internal-tab-view:open-workspace-tab', {
        mode:  'browser',
        url:   'http://localhost:30201/status',
        title: 'http://localhost:30201/status',
      }],
    ]);
    expect(store.tabs).toHaveLength(tabCountBefore);

    // backToFiles() on a nested document forwards parent folder path + section: 'files' + collectionId.
    shell().vm.$emit('back');
    await flushPromises();
    expect(workspaceCalls().at(-1)).toEqual([
      'internal-tab-view:open-workspace-tab',
      {
        mode:            'files',
        title:           'File Manager',
        filesNavigation: { path: 'Reports/Sub', section: 'files', collectionId: COL_A },
      },
    ]);

    // backToFiles() on a root document forwards empty root path ''.
    await wrapper.setProps({ documentFile: { fileId: 'file-root', path: 'notes.html', collectionId: COL_A } });
    await flushPromises();
    vi.mocked(ipcRenderer.invoke).mockClear();
    shell().vm.$emit('back');
    await flushPromises();
    expect(workspaceCalls()).toEqual([
      ['internal-tab-view:open-workspace-tab', {
        mode:            'files',
        title:           'File Manager',
        filesNavigation: { path: '', section: 'files', collectionId: COL_A },
      }],
    ]);

    // 2. Main window (no tabHost=1): backToFiles opens a local files tab with folder navigation.
    window.history.replaceState({}, '', '/');
    const navigateEvents: string[] = [];
    const onNav = (ev: Event) => navigateEvents.push((ev as CustomEvent<{ tabId: string }>).detail.tabId);
    window.addEventListener('sulla:navigate-tab', onNav);
    try {
      await wrapper.setProps({ documentFile: { fileId: 'file-nested', path: 'Reports/Sub/summary.html', collectionId: COL_A } });
      await flushPromises();
      vi.mocked(ipcRenderer.invoke).mockClear();

      shell().vm.$emit('back');
      await flushPromises();
      expect(workspaceCalls()).toHaveLength(0);
      expect(navigateEvents).toHaveLength(1);
      const filesTab = store.tabs.find(t => t.id === navigateEvents[0]);
      expect(filesTab?.mode).toBe('files');
      expect(filesTab?.filesNavigation).toEqual({ path: 'Reports/Sub', section: 'files', collectionId: COL_A });
    } finally {
      window.removeEventListener('sulla:navigate-tab', onNav);
    }
  });
});
