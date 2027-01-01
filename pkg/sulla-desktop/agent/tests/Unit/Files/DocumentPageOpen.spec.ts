// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
// Opening a saved document (e.g. a Supporting report) in the Paper tab: the real DocumentPage runs;
// the direct sulla-files:collections and sulla-files:metadata IPC calls are the faked boundaries.
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h } from 'vue';

const f = vi.hoisted(() => ({
  collections: (() => Promise.resolve([{ id: 'collection-home', name: 'Home' }])) as () => Promise<unknown>,
  metadata:    new Map<string, () => Promise<unknown>>(),
}));
vi.mock('electron', () => ({ ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn((channel: string, input?: { fileId?: string }) => {
      if (channel === 'sulla-files:collections') return f.collections();
      if (channel === 'sulla-files:metadata') {
        return (f.metadata.get(input?.fileId ?? '') ?? (() => Promise.reject(new Error('404 not found'))))();
      }
      return Promise.resolve(undefined);
    }),
    on:             vi.fn(),
    removeListener: vi.fn(),
    send:           vi.fn(),
    sendSync:       vi.fn(),
  },
}));

import DocumentPage from '@pkg/pages/DocumentPage.vue';
import { DesktopFilesDataSource } from '@pkg/pages/files/DesktopFilesDataSource';
import { DocumentTabLoader } from '@pkg/pages/files/DocumentTabLoader';
import DocumentLoadingState from '@pkg/pages/files/editor/DocumentLoadingState.vue';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

const COLLECTION = 'collection-home';
const record = (id: string, path: string, extra: Record<string, unknown> = {}) => ({
  id,
  path,
  collection_id:      COLLECTION,
  current_version_id: `${ id }-v1`,
  mime:               'text/markdown',
  size:               12,
  updated_at:         '2026-11-17T12:00:00Z',
  created_by_type:    'agent',
  created_by_id:      'codex-luna-worker',
  version_count:      1,
  ...extra,
});

function deferred<T = unknown>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((accept, deny) => {
    resolve = accept;
    reject = deny;
  });
  return { promise, resolve, reject };
}

function setCollections(collections: Array<{ id: string; name: string }> = [{ id: COLLECTION, name: 'Home' }]) {
  f.collections = () => Promise.resolve(collections);
}

// DocumentPage renders its editor inside the FilesPage layout's #editor slot (#5032). A shallow
// stub drops named slots, so this stub keeps the layout out of scope while still rendering the
// document states these stories assert on.
const FilesPageLayoutStub = defineComponent({
  name: 'FilesPage',
  setup(_props, { slots }) {
    return () => h('div', { class: 'files-page-layout-stub' }, slots.editor?.());
  },
});

const mounted: VueWrapper[] = [];
function open(fileId: string, path: string, collectionId: string | undefined = COLLECTION, reloadNonce?: number) {
  const wrapper = shallowMount(DocumentPage, {
    props: {
      tabId:        'paper-tab',
      documentFile: {
        fileId,
        path,
        ...(collectionId ? { collectionId } : {}),
        ...(reloadNonce !== undefined ? { reloadNonce } : {}),
      },
    },
    global: {
      stubs: {
        DocumentLoadingState: false,
        FilesPage:            FilesPageLayoutStub,
      },
    },
  });
  mounted.push(wrapper);
  return wrapper;
}
const shown = (wrapper: VueWrapper) => (wrapper.findComponent({ name: 'DocumentEditorShell' }).exists()
  ? (wrapper.findComponent({ name: 'DocumentEditorShell' }).props('item') as { id: string; path: string })
  : null);

beforeEach(() => {
  setCollections();
  f.metadata.clear();
  vi.mocked(ipcRenderer.invoke).mockClear();
});
afterEach(() => {
  mounted.splice(0).forEach(wrapper => wrapper.unmount());
  vi.restoreAllMocks();
});

describe('opening a saved document in the Paper tab (direct load)', () => {
  // Story: Opening a Sulla Files document resolves its collection and metadata directly without cold-booting DesktopFilesDataSource.load()
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N13)
  // Catches: DocumentPage falling back to full File Manager DesktopFilesDataSource.load() or flashing "This file is no longer available" before loading resolves
  it('opens a nested report directly by exact id without calling DesktopFilesDataSource.load and never flashes unavailable while loading', async() => {
    const loadSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'load');
    const pendingMetadata = deferred();
    f.metadata.set('audit-report', () => pendingMetadata.promise);

    const wrapper = open('audit-report', 'Reports/Frontend/frontend-safety-audit.md');
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(true);
    expect(wrapper.find('.document-loading-shell[role="status"][aria-live="polite"]').exists()).toBe(true);
    const card = wrapper.find('.document-loading-card');
    const track = card.find('.document-loading-track[aria-hidden="true"]');
    const message = card.find('.document-loading-message');
    expect(track.exists()).toBe(true);
    expect(wrapper.findAll('.document-loading-bar')).toHaveLength(1);
    expect(message.text()).toBe('Loading document…');
    expect(Array.from(card.element.children).indexOf(track.element))
      .toBeLessThan(Array.from(card.element.children).indexOf(message.element));
    expect(wrapper.find('.document-loading-refresh').exists()).toBe(false);
    expect(wrapper.find('.document-progress-bar, .editor-loading-bar, .document-state-card').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('This file is no longer available');
    expect(shown(wrapper)).toBeNull();

    pendingMetadata.resolve(record('audit-report', 'Reports/Frontend/frontend-safety-audit.md'));
    await flushPromises();

    expect(loadSpy).not.toHaveBeenCalled();
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(false);
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: 'Reports/Frontend/frontend-safety-audit.md' });
    expect(wrapper.text()).not.toContain('This file is no longer available');
  });

  // Story: Opening a root document resolves directly through collections + metadata without invoking DesktopFilesDataSource.load()
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1)
  // Catches: root documents triggering full File Manager cold-boot or failing to open by exact id
  it('opens a root document directly via metadata without calling DesktopFilesDataSource.load', async() => {
    const loadSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'load');
    f.metadata.set('root-note', () => Promise.resolve(record('root-note', 'notes.md')));

    const wrapper = open('root-note', 'notes.md');
    await flushPromises();

    expect(loadSpy).not.toHaveBeenCalled();
    expect(shown(wrapper)).toMatchObject({ id: 'root-note', path: 'notes.md' });
  });

  // Story: Missing, deleted, and cross-collection documents fail closed and never open in DocumentEditorShell
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N9)
  // Catches: deleted files, missing files, or another collection's fileId opening in the editor
  it.each([
    ['a missing file', () => undefined],
    ['a deleted file', () => f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', 'Reports/a.md', { deleted_at: '2026-11-17T12:30:00Z' })))],
    ['a file in another collection', () => f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', 'Reports/a.md', { collection_id: 'someone-elses' })))],
  ])('shows the unavailable state for %s', async(_label, arrange) => {
    arrange();
    const wrapper = open('audit-report', 'Reports/a.md');
    await flushPromises();
    expect(shown(wrapper)).toBeNull();
    expect(wrapper.text()).toContain('This file is no longer available');
  });

  // Story: A document tab whose requested collection is inaccessible fails closed even if another collection is accessible
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N9)
  // Catches: DocumentTabLoader falling back to a default collection when the saved collection is unavailable
  it('fails closed when the saved collection is not accessible', async() => {
    setCollections([{ id: 'default-collection', name: 'Default' }]);
    f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', 'Reports/a.md', { collection_id: 'default-collection' })));
    const wrapper = open('audit-report', 'Reports/a.md', COLLECTION);
    await flushPromises();
    expect(shown(wrapper)).toBeNull();
    expect(wrapper.text()).toContain('This file is no longer available');
  });

  // Story: Direct document resolution rejects a metadata payload whose record id does not match the requested fileId
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N9)
  // Catches: mismatched record.id substituting a different file at the same path
  it('does not accept a metadata record with a different file id', async() => {
    f.metadata.set('audit-report', () => Promise.resolve(record('different-file', 'Reports/a.md')));
    const wrapper = open('audit-report', 'Reports/a.md');
    await flushPromises();
    expect(shown(wrapper)).toBeNull();
    expect(wrapper.text()).toContain('This file is no longer available');
  });

  // Story: Rapidly switching document targets ensures slower earlier responses never overwrite the newer document
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8)
  // Catches: out-of-order metadata responses painting an older document over the latest selection
  it('never paints the previous document when its slower load finishes after a switch', async() => {
    const slow = deferred();
    f.metadata.set('first-report', () => slow.promise);
    f.metadata.set('second-report', () => Promise.resolve(record('second-report', 'Reports/second.md')));
    const wrapper = open('first-report', 'Reports/first.md');
    await flushPromises();
    await wrapper.setProps({ documentFile: { fileId: 'second-report', path: 'Reports/second.md', collectionId: COLLECTION } });
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'second-report' });
    slow.resolve(record('first-report', 'Reports/first.md'));
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'second-report' });
  });
});

// A restored Paper tab can mount before Files has finished unlocking. Its first reads fail with
// transient startup/unlock errors; DocumentPage polls continuously with capped backoff, exposes a
// calm loading status + Refresh button, and opens the exact document automatically once ready.
describe('opening a restored document while Files is still starting (boot polling & Refresh)', () => {
  const NESTED = 'Reports/Frontend/frontend-safety-audit.md';
  const shuttingDown = () => new Error("Error invoking remote method 'sulla-files:collections': Error: Files is shutting down");
  const superseded = () => new Error("Error invoking remote method 'sulla-files:collections': Error: Files unlock was superseded");
  const refreshButton = (wrapper: VueWrapper) => wrapper.findAll('button').find(button => button.text().trim() === 'Refresh');
  const status = (wrapper: VueWrapper) => wrapper.find('[role="status"]');
  const collectionsCallCount = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'sulla-files:collections').length;

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) });
  afterEach(() => { vi.useRealTimers() });

  // Story: A restored Paper tab hitting transient startup or unlock-superseded errors shows calm progress UX and loads automatically once ready
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11, N13)
  // Catches: tab getting stuck on raw IPC error strings or failing to auto-recover after "Files unlock was superseded" / "Files is shutting down"
  it('shows a calm connecting state on superseded/shutting-down errors and opens the exact nested report automatically once ready', async() => {
    const loadSpy = vi.spyOn(DesktopFilesDataSource.prototype, 'load');
    let attempt = 0;
    f.collections = () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(superseded());
      if (attempt === 2) return Promise.reject(shuttingDown());
      return Promise.resolve([{ id: COLLECTION, name: 'Home' }]);
    };
    f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', NESTED)));

    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(true);
    expect(status(wrapper).exists()).toBe(true);
    expect(wrapper.findAll('.document-loading-bar')).toHaveLength(1);
    expect(wrapper.find('.document-loading-message').text()).toBe('Starting Sulla Files…');
    expect(wrapper.find('.document-progress-bar, .editor-loading-bar').exists()).toBe(false);
    expect(wrapper.text()).not.toContain('Error invoking remote method');
    expect(wrapper.text()).not.toContain('superseded');
    expect(wrapper.text()).not.toContain('shutting down');
    expect(refreshButton(wrapper)?.attributes('type')).toBe('button');
    expect(shown(wrapper)).toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(loadSpy).not.toHaveBeenCalled();
    expect(collectionsCallCount()).toBe(3);
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: NESTED });
    expect(status(wrapper).exists()).toBe(false);
  });

  // Story: A transient metadata readiness failure retries instead of declaring the document missing
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11)
  // Catches: transient startup errors from sulla-files:metadata being misinterpreted as 404 unavailable
  it('waits out a transient failure of the exact-id metadata lookup instead of declaring the file gone', async() => {
    let calls = 0;
    f.metadata.set('audit-report', () => (++calls === 1 ? Promise.reject(shuttingDown()) : Promise.resolve(record('audit-report', NESTED))));
    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    expect(wrapper.text()).not.toContain('This file is no longer available');
    expect(status(wrapper).exists()).toBe(true);
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: NESTED });
  });

  // Story: An empty collection list during boot is treated as transient startup so polling continues until collections appear
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N11)
  // Catches: empty sulla-files:collections response during early boot permanently declaring a valid file unavailable
  it('polls continuously with capped backoff when collections are empty or unavailable and supports manual Refresh immediately', async() => {
    let ready = false;
    f.collections = () => (ready
      ? Promise.resolve([{ id: COLLECTION, name: 'Home' }])
      : Promise.resolve([]));
    f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', NESTED)));

    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    expect(status(wrapper).exists()).toBe(true);
    expect(collectionsCallCount()).toBe(1);

    // Backoff schedule: 500ms, 1000ms, 2000ms, 3000ms, then continuous 3000ms ticks (never stops polling).
    await vi.advanceTimersByTimeAsync(500);
    await flushPromises();
    expect(collectionsCallCount()).toBe(2);

    await vi.advanceTimersByTimeAsync(1_000);
    await flushPromises();
    expect(collectionsCallCount()).toBe(3);

    await vi.advanceTimersByTimeAsync(2_000);
    await flushPromises();
    expect(collectionsCallCount()).toBe(4);

    await vi.advanceTimersByTimeAsync(6_000);
    await flushPromises();
    expect(collectionsCallCount()).toBe(6);
    expect(status(wrapper).exists()).toBe(true);

    // Clicking Refresh triggers an immediate reload without waiting for the next timer tick.
    ready = true;
    await refreshButton(wrapper)!.trigger('click');
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: NESTED });
    expect(status(wrapper).exists()).toBe(false);
  });

  // Story: Truly missing or deleted files stop immediately without polling and allow manual Refresh to re-check
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N12, N13)
  // Catches: background polling loops firing forever for a missing/deleted file or missing Refresh button in terminal error state
  it.each([
    ['a missing file', () => undefined],
    ['a deleted file', () => f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', 'Reports/a.md', { deleted_at: '2026-11-17T12:30:00Z' })))],
  ])('does not poll for %s and offers an accessible Refresh button', async(_label, arrange) => {
    arrange();
    const wrapper = open('audit-report', 'Reports/a.md');
    await flushPromises();
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(true);
    expect(wrapper.find('.document-loading-shell.is-error').exists()).toBe(true);
    expect(wrapper.find('.document-loading-card[role="alert"]').exists()).toBe(true);
    expect(wrapper.find('.document-loading-track, .document-loading-bar').exists()).toBe(false);
    expect(wrapper.find('.document-loading-message.is-error').text()).toContain('This file is no longer available');
    expect(status(wrapper).exists()).toBe(false);
    expect(refreshButton(wrapper)?.attributes('type')).toBe('button');

    await vi.advanceTimersByTimeAsync(60_000);
    expect(collectionsCallCount()).toBe(1);

    // If the file is restored and the user clicks Refresh, it loads immediately.
    f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', 'Reports/a.md')));
    await refreshButton(wrapper)!.trigger('click');
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: 'Reports/a.md' });
  });

  // Story: Permission errors fail immediately without retry polling and strip Electron IPC wrapper noise
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N1, N11, N13)
  // Catches: 403 permission failures getting retried endlessly or masked by metadata 404 or showing raw "Error invoking remote method"
  it('does not retry a permission failure and strips Electron IPC wrapper prefixes even when metadata also rejects 404', async() => {
    f.collections = () => Promise.reject(
      new Error("Error invoking remote method 'sulla-files:collections': Error: 403 You do not have access to this collection"),
    );
    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(collectionsCallCount()).toBe(1);
    expect(wrapper.text()).toContain('You do not have access');
    expect(wrapper.text()).not.toContain('Error invoking remote method');
    expect(status(wrapper).exists()).toBe(false);
    expect(refreshButton(wrapper)?.attributes('type')).toBe('button');
  });

  // Story: Tab Reload (reloadNonce bump) actively reloads a Paper tab even while it is in a connecting or error state
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N12)
  // Catches: reloadNonce changes being ignored when DocumentEditorShell is not yet mounted (connecting or error state)
  it('reloads actively when documentFile.reloadNonce increments in connecting or error states', async() => {
    let available = false;
    f.metadata.set('audit-report', () => (available
      ? Promise.resolve(record('audit-report', NESTED))
      : Promise.reject(new Error('404 not found'))));

    const wrapper = open('audit-report', NESTED, COLLECTION, 0);
    await flushPromises();
    expect(shown(wrapper)).toBeNull();
    expect(wrapper.text()).toContain('This file is no longer available');

    available = true;
    await wrapper.setProps({ documentFile: { fileId: 'audit-report', path: NESTED, collectionId: COLLECTION, reloadNonce: 1 } });
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: NESTED });
  });

  // Story: Switching to another document while one is waiting on startup cancels the old retry timer and never paints the old document
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8, N11)
  // Catches: stale startup retry timers firing after the user switches to a different document
  it('never paints the waiting document after a switch to another document', async() => {
    let calls = 0;
    f.collections = () => (++calls === 1 ? Promise.reject(shuttingDown()) : Promise.resolve([{ id: COLLECTION, name: 'Home' }]));
    f.metadata.set('first-report', () => Promise.resolve(record('first-report', 'Reports/first.md')));
    f.metadata.set('second-report', () => Promise.resolve(record('second-report', 'Reports/second.md')));

    const wrapper = open('first-report', 'Reports/first.md');
    await flushPromises();
    expect(status(wrapper).exists()).toBe(true);

    await wrapper.setProps({ documentFile: { fileId: 'second-report', path: 'Reports/second.md', collectionId: COLLECTION } });
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'second-report' });

    const settled = collectionsCallCount();
    await vi.advanceTimersByTimeAsync(60_000);
    await flushPromises();
    expect(shown(wrapper)).toMatchObject({ id: 'second-report' });
    expect(collectionsCallCount()).toBe(settled);
  });

  // Story: Closing a Paper tab while it is polling for Sulla Files boot cancels all scheduled retry timers
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11)
  // Catches: leaked setTimeout polling loops continuing after DocumentPage unmounts
  it('stops polling when the tab is closed', async() => {
    f.collections = () => Promise.reject(shuttingDown());
    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    expect(collectionsCallCount()).toBe(1);
    mounted.splice(mounted.indexOf(wrapper), 1);
    wrapper.unmount();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(collectionsCallCount()).toBe(1);
  });

  // Story: DocumentTabLoader classifies FILES_LOCKED and Files service identity unavailable as transient startup errors so Paper tabs recover automatically, while keeping 401/403/404 permanent fail-fast
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N11, N12)
  // Catches: FILES_LOCKED or Files service identity unavailable during app boot permanently failing a Paper tab instead of polling, or 401/403/404 errors being misclassified as transient
  it('classifies FILES_LOCKED and Files service identity unavailable as transient while keeping 401/403/404 permanent fail-fast', async() => {
    const loader = new DocumentTabLoader(ipcRenderer);

    expect(loader.isTransientStartupError(new Error('FILES_LOCKED'))).toBe(true);
    expect(loader.isTransientStartupError(new Error("Error invoking remote method 'sulla-files:collections': Error: FILES_LOCKED: unlock required"))).toBe(true);
    expect(loader.isTransientStartupError(new Error('Files service identity unavailable'))).toBe(true);
    expect(loader.isTransientStartupError(new Error("Error invoking remote method 'sulla-files:metadata': Error: Files service identity unavailable"))).toBe(true);

    expect(loader.isTransientStartupError(Object.assign(new Error('FILES_LOCKED'), { status: 401 }))).toBe(false);
    expect(loader.isTransientStartupError(Object.assign(new Error('Files service identity unavailable'), { status: 403 }))).toBe(false);
    expect(loader.isTransientStartupError(Object.assign(new Error('not found'), { status: 404 }))).toBe(false);
    expect(loader.isTransientStartupError(new Error('401 Unauthorized'))).toBe(false);
    expect(loader.isTransientStartupError(new Error('403 Forbidden'))).toBe(false);
    expect(loader.isTransientStartupError(new Error('404 Not Found'))).toBe(false);

    // End-to-end boot recovery through DocumentPage when collections/metadata hit FILES_LOCKED then identity unavailable.
    let attempt = 0;
    f.collections = () => {
      attempt += 1;
      if (attempt === 1) return Promise.reject(new Error("Error invoking remote method 'sulla-files:collections': Error: FILES_LOCKED"));
      if (attempt === 2) return Promise.reject(new Error("Error invoking remote method 'sulla-files:collections': Error: Files service identity unavailable"));
      return Promise.resolve([{ id: COLLECTION, name: 'Home' }]);
    };
    f.metadata.set('audit-report', () => Promise.resolve(record('audit-report', NESTED)));

    const wrapper = open('audit-report', NESTED);
    await flushPromises();
    expect(status(wrapper).exists()).toBe(true);
    expect(shown(wrapper)).toBeNull();

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(collectionsCallCount()).toBe(3);
    expect(shown(wrapper)).toMatchObject({ id: 'audit-report', path: NESTED });
    expect(status(wrapper).exists()).toBe(false);
  });
});
