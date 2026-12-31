// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import * as A from '@automerge/automerge';
import { Compartment, EditorState } from '@codemirror/state';
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

const ipcInvoke = vi.hoisted(() => vi.fn(async(_channel?: string, ..._args: unknown[]): Promise<unknown> => ({ ok: true, data: { hasManifest: false } })));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:             ipcInvoke,
    on:                 vi.fn(),
    once:               vi.fn(),
    send:               vi.fn(),
    sendSync:           vi.fn(),
    removeListener:     vi.fn(),
    removeAllListeners: vi.fn(),
  },
}));

vi.mock('@pkg/pages/files/editor/codeMirror', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/pages/files/editor/codeMirror')>();
  return {
    ...actual,
    createEditor: vi.fn((
      parent: HTMLElement,
      value: string,
      readOnly: boolean,
      _wrap: boolean,
      onChange: (value: string) => void,
      _extraExtensions: unknown[] = [],
      collab: unknown = null,
      readOnlyCompartment?: Compartment,
    ) => {
      let doc = value;
      let isReadOnly = readOnly;
      const stub = {
        parent,
        collab,
        hasFocus: false,
        state:    {
          doc: { toString: () => doc },
          get readOnly() { return isReadOnly },
        },
        dispatch: vi.fn((spec: { changes?: { from: number; to: number; insert: string }; effects?: unknown }) => {
          if (spec.changes) {
            doc = doc.slice(0, spec.changes.from) + spec.changes.insert + doc.slice(spec.changes.to);
            onChange(doc);
          }
          if (spec.effects && readOnlyCompartment) {
            const eff = spec.effects as { value?: unknown[] };
            if (Array.isArray(eff.value)) {
              // Compartment reconfigure effect carries EditorState.readOnly.of(next) + EditorView.editable.of(!next).
              const serialized = JSON.stringify(eff.value);
              if (serialized.includes('true') || serialized.includes('false')) {
                isReadOnly = !isReadOnly;
              }
            }
          }
        }),
        focus:   vi.fn(() => { stub.hasFocus = true }),
        destroy: vi.fn(),
      };
      return stub;
    }),
  };
});

import DocumentEditorShell from '@pkg/pages/files/editor/DocumentEditorShell.vue';
import DocumentLoadingState from '@pkg/pages/files/editor/DocumentLoadingState.vue';
import HtmlEditingArea from '@pkg/pages/files/editor/HtmlEditingArea.vue';
import { DocumentErrorFormatter } from '@pkg/pages/files/editor/DocumentErrorFormatter';
import { HtmlSourceEditorAdapter } from '@pkg/pages/files/editor/HtmlSourceEditorAdapter';
import { LiveDocumentSessionController, type LiveDocumentSessionHost } from '@pkg/pages/files/editor/LiveDocumentSessionController';
import { LiveDocument } from '@pkg/pages/files/editor/liveDocument';
import { LiveDocumentRecoveryStore } from '@pkg/pages/files/editor/LiveDocumentRecoveryStore';
import { createEditor as realCreateEditor, textPatch } from '@pkg/pages/files/editor/codeMirror';
import type { FilesLiveConnection, FilesLiveEvent } from '@pkg/pages/files/liveTypes';
import type { FilesDataSource, FilesDetail, FilesItem, FilesSnapshot } from '@pkg/pages/files/types';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const encode = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64');
const decode = (value: string) => new Uint8Array(Buffer.from(value, 'base64'));

function makeItem(overrides: Partial<FilesItem> = {}): FilesItem {
  return {
    id:               'file_html_1',
    path:             'Reports/dashboard.html',
    mime:             'text/html',
    currentVersionId: 'ver-1',
    size:             256,
    updatedAt:        '2026-12-18T12:00:00Z',
    capabilities:     { canEdit: true, canDelete: true, canShare: true },
    ...overrides,
  } as FilesItem;
}

function makeDetail(versionId = 'ver-1'): FilesDetail {
  return {
    provenance: { type: 'user', id: 'u1' },
    version:    {
      id:              versionId,
      versionNumber:   1,
      created_at:      '2026-12-18T12:00:00Z',
      created_by_type: 'user',
      created_by_id:   'u1',
    } as any,
    links:    [],
    activity: [],
    access:   { inherited: [] },
  };
}

function makeDataSource(overrides: Partial<FilesDataSource> = {}): FilesDataSource {
  const snapshot: FilesSnapshot = {
    collection: { id: 'col_1', name: 'Files', orgId: 'org_1', ownerUserId: 'u1' } as any,
    files:      [],
    status:     {} as any,
  } as any;

  return {
    capabilities:      {} as any,
    load:              vi.fn(async() => snapshot),
    detail:            vi.fn(async() => makeDetail('ver-1')),
    preview:           vi.fn(async() => ({ data: new TextEncoder().encode('<!doctype html><html><body><h1>Live HTML</h1></body></html>'), mime: 'text/html' } as any)),
    history:           vi.fn(async() => []),
    saveContent:       vi.fn(async(input: { fileId: string; content: string }) => ({
      status:    'saved' as const,
      fileId:    input.fileId,
      path:      'Reports/dashboard.html',
      mime:      'text/html',
      versionId: 'ver-2',
      content:   input.content,
    })),
    mediaUrl:          vi.fn(async() => ''),
    openHtmlPreview:   vi.fn(async() => ({ token: 'tok-1', url: 'sulla-files-preview://tok-1/dashboard.html' })),
    revokeHtmlPreview: vi.fn(async() => undefined),
    search:            vi.fn(async() => ({ files: [], coverage: {} as any })),
    reindex:           vi.fn(async() => undefined),
    setPaused:         vi.fn(async() => ({} as any)),
    chooseUpload:      vi.fn(async() => 0),
    uploadPaths:       vi.fn(async() => 0),
    createFolder:      vi.fn(async() => undefined),
    openFolder:        vi.fn(async() => undefined),
    openFile:          vi.fn(async() => undefined),
    downloadFile:      vi.fn(async() => true),
    downloadFiles:     vi.fn(async() => ({ count: 0 })),
    listStars:         vi.fn(async() => []),
    setStar:           vi.fn(async() => undefined),
    operate:           vi.fn(async() => undefined),
    restoreVersion:    vi.fn(async() => undefined),
    trashFile:         vi.fn(async() => undefined),
    ...overrides,
  };
}

class FakeLivePeer {
  doc: A.Doc<{ text: string }>;
  private state = A.initSyncState();
  openCalls = 0;

  constructor(initialText: string) {
    this.doc = A.from<{ text: string }>({ text: initialText });
  }

  openLive = async(_fileId: string, _onEvent: (event: FilesLiveEvent) => void): Promise<FilesLiveConnection> => {
    this.openCalls += 1;
    this.state = A.initSyncState();
    return {
      join:  { peerId: 'peer-1', editable: true, versionId: 'ver-1', lineage: A.getHistory(this.doc)[0].change.hash },
      close: async() => undefined,
      sync:  async(message: string) => {
        [this.doc, this.state] = A.receiveSyncMessage(this.doc, this.state, decode(message));
        const [state, reply] = A.generateSyncMessage(this.doc, this.state);
        this.state = state;
        return { message: reply ? encode(reply) : null };
      },
    };
  };
}

const mounted: VueWrapper[] = [];

afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
  localStorage.clear();
  ipcInvoke.mockReset();
  ipcInvoke.mockResolvedValue({ ok: true, data: { hasManifest: false } });
  vi.restoreAllMocks();
});

describe('DocumentEditorShell · parallel non-blocking HTML preview, lazy source & non-HTML compatibility', () => {
  // Story: Opening an HTML document in preview mode runs detail/inspect/preview setup in parallel without awaiting preview() body download or LiveDocument.start()
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N4, N5, N13)
  // Catches: HTML preview blocking on slow/hanging openLive or redundant dataSource.preview() full-body downloads before iframe mount
  it('mounts the HTML preview iframe immediately without calling dataSource.preview() or awaiting hanging openLive()', async() => {
    const neverLive = deferred<FilesLiveConnection>();
    const detailGate = deferred<FilesDetail>();
    const previewGrantGate = deferred<{ token: string; url: string }>();

    const dataSource = makeDataSource({
      detail:          vi.fn(() => detailGate.promise),
      openHtmlPreview: vi.fn(() => previewGrantGate.promise),
      openLive:        vi.fn(() => neverLive.promise),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem(), collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // Both detail and openHtmlPreview started in parallel while unified DocumentLoadingState is shown with no editor-bar or legacy bars.
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(true);
    expect(wrapper.find('.document-loading-shell[role="status"][aria-live="polite"]').exists()).toBe(true);
    const loadingCard = wrapper.find('.document-loading-card');
    const loadingTrack = loadingCard.find('.document-loading-track[aria-hidden="true"]');
    const loadingMsg = loadingCard.find('.document-loading-message');
    expect(loadingTrack.exists()).toBe(true);
    expect(wrapper.findAll('.document-loading-bar')).toHaveLength(1);
    expect(loadingMsg.text()).toBe('Loading document…');
    expect(Array.from(loadingCard.element.children).indexOf(loadingTrack.element))
      .toBeLessThan(Array.from(loadingCard.element.children).indexOf(loadingMsg.element));
    expect(wrapper.find('header.editor-bar').exists()).toBe(false);
    expect(wrapper.find('.editor-loading-bar, .document-progress-bar, .editor-state').exists()).toBe(false);
    expect(dataSource.detail).toHaveBeenCalledTimes(1);
    expect(dataSource.openHtmlPreview).toHaveBeenCalledTimes(1);
    expect(dataSource.preview).not.toHaveBeenCalled();
    expect(dataSource.openLive).not.toHaveBeenCalled();

    detailGate.resolve(makeDetail('ver-1'));
    previewGrantGate.resolve({ token: 'tok-fast', url: 'sulla-files-preview://tok-fast/dashboard.html' });
    await flushPromises();
    await nextTick();

    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(false);
    expect(wrapper.find('[role="status"]').exists()).toBe(false);
    const iframe = wrapper.element.querySelector('iframe');
    expect(iframe).not.toBeNull();
    expect(iframe!.getAttribute('src')).toBe('sulla-files-preview://tok-fast/dashboard.html');
    // Zero full-body preview() downloads and zero blocking openLive() calls on initial preview render.
    expect(dataSource.preview).not.toHaveBeenCalled();
    expect(dataSource.openLive).not.toHaveBeenCalled();
  });

  // Story: Switching an HTML preview to Edit or Source lazy-loads exact HTML source without blank flash, enables editing, and saves cleanly even if openLive hangs
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N4, N5)
  // Catches: blank source editor on Edit/Source click, double preview() fetch, or lost Cmd+S edits while openLive is still connecting
  it('lazy-loads exact HTML source on Edit/Source, deduplicates in-flight loads, and saves via HTTP when openLive hangs', async() => {
    const sourceHtml = '<!doctype html><html><body><h1>Original KPI</h1></body></html>';
    const previewGate = deferred<{ data: Uint8Array; mime: string }>();
    const neverLive = deferred<FilesLiveConnection>();

    const dataSource = makeDataSource({
      preview:  vi.fn(() => previewGate.promise as any),
      openLive: vi.fn(() => neverLive.promise),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem(), collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    expect(dataSource.preview).not.toHaveBeenCalled();

    // Clicking Edit triggers lazy source load once (and clicking Source while in-flight deduplicates to the same promise).
    const editBtn = wrapper.element.querySelector('#editTog') as HTMLButtonElement | null;
    expect(editBtn).not.toBeNull();
    editBtn!.click();
    const sourceViewBtn = wrapper.element.querySelector('[data-v="source"]') as HTMLButtonElement | null;
    sourceViewBtn?.click();
    await flushPromises();

    expect(dataSource.preview).toHaveBeenCalledTimes(1);

    previewGate.resolve({ data: new TextEncoder().encode(sourceHtml), mime: 'text/html' });
    await flushPromises();
    await nextTick();

    // Source loaded cleanly, openLive started non-blockingly in the background, and Cmd+S saves exact edited HTML via HTTP.
    expect(dataSource.openLive).toHaveBeenCalledTimes(1);

    // Trigger edit + Cmd+S save through the mounted HTML editing area while openLive is still pending.
    const htmlArea = wrapper.findComponent({ name: 'HtmlEditingArea' });
    const updatedHtml = '<!doctype html><html><body><h1>Edited KPI</h1></body></html>';
    htmlArea.vm.$emit('update:modelValue', updatedHtml);
    await nextTick();
    await wrapper.trigger('keydown', { key: 's', metaKey: true });
    await flushPromises();

    expect(dataSource.saveContent).toHaveBeenCalledWith(expect.objectContaining({
      fileId:        'file_html_1',
      baseVersionId: 'ver-1',
      content:       updatedHtml,
    }));
  });

  // Story: Parallel HTML preview setup failure revokes granted tokens, strips Electron IPC error wrappers, and offers a working Refresh button
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N5, N12, N13)
  // Catches: leaked preview token when detail() rejects after openHtmlPreview() succeeds, raw "Error invoking remote method" text, or broken Refresh recovery
  it('revokes preview token on parallel detail failure, formats clean error copy, and recovers via Refresh button', async() => {
    let shouldFail = true;
    const dataSource = makeDataSource({
      detail: vi.fn(async() => {
        if (shouldFail) {
          throw new Error("Error invoking remote method 'sulla-files:detail': Error: Temporarily unavailable");
        }
        return makeDetail('ver-1');
      }),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem(), collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // Token granted in parallel was revoked on failure; error copy uses shared DocumentLoadingState error variant alongside editor-bar.
    expect(dataSource.revokeHtmlPreview).toHaveBeenCalledWith('tok-1');
    expect(wrapper.find('header.editor-bar').exists()).toBe(true);
    const loadingError = wrapper.findComponent(DocumentLoadingState);
    expect(loadingError.exists()).toBe(true);
    expect(wrapper.find('.editor-error-state.document-loading-shell.is-error').exists()).toBe(true);
    expect(wrapper.find('.document-loading-track, .document-loading-bar').exists()).toBe(false);
    const alert = wrapper.find('.document-loading-card[role="alert"]');
    expect(alert.exists()).toBe(true);
    expect(alert.find('.document-loading-message.is-error').text()).toContain('Temporarily unavailable');
    expect(alert.text()).not.toContain('Error invoking remote method');

    const refreshBtn = alert.find('button.document-loading-refresh');
    expect(refreshBtn.exists()).toBe(true);
    expect(refreshBtn.text().trim()).toBe('Refresh');
    shouldFail = false;
    await refreshBtn.trigger('click');
    await flushPromises();
    await nextTick();

    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(false);
    expect(wrapper.find('[role="alert"]').exists()).toBe(false);
    expect(wrapper.element.querySelector('iframe')).not.toBeNull();
  });

  // Story: Unmounting or emitting an edit before HTML source is loaded never overwrites the file with an empty string
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N5)
  // Catches: queueSave, saveNow, or onBeforeUnmount saving blank content over an HTML file whose source was never loaded
  it('guards queueSave and unmount flush when HTML source has not been loaded yet', async() => {
    const dataSource = makeDataSource();
    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem(), collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    const htmlArea = wrapper.findComponent({ name: 'HtmlEditingArea' });
    htmlArea.vm.$emit('update:modelValue', '');
    await nextTick();
    wrapper.unmount();
    await flushPromises();

    expect(dataSource.saveContent).not.toHaveBeenCalled();
  });

  // Story: refreshInPlace() on an HTML document whose source was not yet loaded skips preview() download and invalidates stale in-flight source fetches on version bump
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N5, N7)
  // Catches: refreshInPlace downloading HTML body unnecessarily or stale v1 lazy source overwriting v2 after reload
  it('skips preview() in refreshInPlace when HTML source is unloaded and ignores stale v1 lazy source after version change', async() => {
    let version = 'ver-1';
    let tokenSeq = 0;
    const v1Source = deferred<{ data: Uint8Array; mime: string }>();

    const dataSource = makeDataSource({
      detail:          vi.fn(async() => makeDetail(version)),
      openHtmlPreview: vi.fn(async() => {
        tokenSeq += 1;
        return { token: `tok-${ tokenSeq }`, url: `sulla-files-preview://tok-${ tokenSeq }/dashboard.html` };
      }),
      preview: vi.fn((_id: string, ver?: string) => {
        if (ver === 'ver-1') return v1Source.promise as any;
        return Promise.resolve({ data: new TextEncoder().encode('<h1>v2 fresh</h1>'), mime: 'text/html' } as any);
      }),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem(), collectionId: 'col_1', reloadKey: 1 },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // Start lazy source fetch for v1 (stays in flight), then reload with v2 before v1 finishes.
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement).click();
    await flushPromises();
    expect(dataSource.preview).toHaveBeenCalledTimes(1);

    version = 'ver-2';
    await wrapper.setProps({ reloadKey: 2 });
    await flushPromises();
    await nextTick();

    // refreshInPlace did NOT re-download preview because htmlSourceLoaded was still false; it rotated the token.
    expect(dataSource.preview).toHaveBeenCalledTimes(1);
    expect(wrapper.element.querySelector('iframe')!.getAttribute('src')).toBe('sulla-files-preview://tok-2/dashboard.html');

    // Late v1 lazy source resolves -> must be discarded because htmlSourceGeneration bumped on version change.
    v1Source.resolve({ data: new TextEncoder().encode('<h1>stale v1</h1>'), mime: 'text/html' });
    await flushPromises();
    expect(dataSource.saveContent).not.toHaveBeenCalled();

    // Clicking Edit now fetches v2 fresh.
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement).click();
    await flushPromises();
    expect(dataSource.preview).toHaveBeenCalledWith('file_html_1', 'ver-2');
  });

  // Story: Non-HTML documents hide .editor-bar while loading and render the shared DocumentLoadingState so there is zero vertical jump on handoff from DocumentPage
  // Asked: 2026-12-18 · Source: Sulla Desktop chat / Epic C Product Owner brief (Story 1, Story 2)
  // Catches: .editor-bar rendering while Markdown/text is loading (causing a vertical jump) or duplicate/legacy progress-bar DOM
  it('hides .editor-bar during Markdown loading, renders shared DocumentLoadingState, and reveals .editor-bar once loaded', async() => {
    const mdItem = makeItem({ id: 'file_md_loading', path: 'Notes/handoff.md', mime: 'text/markdown' });
    const detailGate = deferred<FilesDetail>();
    const previewGate = deferred<{ data: Uint8Array; mime: string }>();

    const dataSource = makeDataSource({
      detail:  vi.fn(() => detailGate.promise),
      preview: vi.fn(() => previewGate.promise as any),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: mdItem, collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // While loading === true, .editor-bar is hidden and shared DocumentLoadingState is mounted with a single progress bar above the message.
    expect(wrapper.find('header.editor-bar').exists()).toBe(false);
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
    expect(wrapper.find('.editor-loading-bar, .document-progress-bar, .editor-state').exists()).toBe(false);

    detailGate.resolve(makeDetail('ver-1'));
    previewGate.resolve({ data: new TextEncoder().encode('# Handoff\n\nReady'), mime: 'text/markdown' });
    await flushPromises();
    await nextTick();

    // Once loaded, DocumentLoadingState unmounts and .editor-bar appears above the paper sheet.
    expect(wrapper.findComponent(DocumentLoadingState).exists()).toBe(false);
    expect(wrapper.find('header.editor-bar').exists()).toBe(true);
    expect(wrapper.findComponent({ name: 'RichMarkdownEditingArea' }).exists()).toBe(true);
  });

  // Story: Non-HTML documents (Markdown/text) still load eagerly, connect live sync, and save cleanly via Cmd+S
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N10)
  // Catches: HTML lazy-source changes regressing eager loading, live sync, or HTTP save for Markdown/text files
  it('loads Markdown documents eagerly, connects live sync, and preserves HTTP Cmd+S fallback when openLive is absent', async() => {
    const mdItem = makeItem({ id: 'file_md_1', path: 'Notes/plan.md', mime: 'text/markdown' });
    const dataSource = makeDataSource({
      preview:     vi.fn(async() => ({ data: new TextEncoder().encode('# Plan\n\nInitial'), mime: 'text/markdown' } as any)),
      saveContent: vi.fn(async(input: { fileId: string; content: string }) => ({
        status:    'saved' as const,
        fileId:    input.fileId,
        path:      'Notes/plan.md',
        mime:      'text/markdown',
        versionId: 'ver-md-2',
        content:   input.content,
      })),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: mdItem, collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // Markdown loads preview eagerly (unlike HTML preview mode) and does not call openHtmlPreview.
    expect(dataSource.detail).toHaveBeenCalledTimes(1);
    expect(dataSource.preview).toHaveBeenCalledTimes(1);
    expect(dataSource.openHtmlPreview).not.toHaveBeenCalled();

    // Emitting an edit + Cmd+S saves via HTTP.
    const mdArea = wrapper.findComponent({ name: 'RichMarkdownEditingArea' });
    expect(mdArea.exists()).toBe(true);
    mdArea.vm.$emit('update:modelValue', '# Plan\n\nUpdated');
    await nextTick();
    await wrapper.trigger('keydown', { key: 's', metaKey: true });
    await flushPromises();

    expect(dataSource.saveContent).toHaveBeenCalledWith(expect.objectContaining({
      fileId:        'file_md_1',
      baseVersionId: 'ver-1',
      content:       '# Plan\n\nUpdated',
    }));
  });

  // Story: Lazy HTML source hydration passes hydrateOnly so the live preview iframe does not flicker or reload while source loads in the background
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N5; PR #4261)
  // Catches: sourceLoaded flipping false -> true triggering a redundant iframe reload/re-render while staying on the same saved previewUrl
  it('skips redundant preview iframe re-render on lazy source hydration (sourceLoaded false -> true) and still re-renders on URL change', async() => {
    const onFrameRender = vi.fn();
    const wrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:   '',
        savedSource:  '',
        previewUrl:   'sulla-files-preview://tok-hydrate/dashboard.html',
        sourceLoaded: false,
        readOnly:     false,
        onFrameRender,
      },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();

    // Initial mount renders the preview iframe once.
    expect(onFrameRender).toHaveBeenCalledTimes(1);
    onFrameRender.mockClear();

    // Hydrating clean source with same previewUrl (sourceLoaded: false -> true) passes { hydrateOnly: true } and skips re-rendering the iframe.
    await wrapper.setProps({
      modelValue:   '<!doctype html><html><body><h1>Hydrated</h1></body></html>',
      savedSource:  '<!doctype html><html><body><h1>Hydrated</h1></body></html>',
      sourceLoaded: true,
    });
    await flushPromises();
    await nextTick();
    expect(onFrameRender).not.toHaveBeenCalled();

    // Genuine previewUrl rotation still triggers a real iframe render.
    await wrapper.setProps({
      previewUrl: 'sulla-files-preview://tok-hydrate-2/dashboard.html',
    });
    await flushPromises();
    await nextTick();
    expect(onFrameRender).toHaveBeenCalledTimes(1);
  });

  // Story: Switching documents shows loading immediately before async Files App teardown settles and ignores stale loads whose teardown finishes late
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N8, N13; PR #4261)
  // Catches: delayed loading indicator while teardownFilesApp awaits IPC, or a stale load continuing past teardownFilesApp and overwriting a newer document
  it('sets loading immediately before teardownFilesApp completes and discards stale loads after teardownFilesApp', async() => {
    const closeGate = deferred<{ ok: true; data: { closed: boolean } }>();
    let closeCalls = 0;

    ipcInvoke.mockImplementation(async(channel?: string, payload?: any) => {
      if (channel === 'files-app:inspect') {
        if (payload?.fileId === 'file_app_1') {
          return {
            ok:   true,
            data: {
              hasManifest:    true,
              valid:          true,
              collectionId:   'col_1',
              rootFolder:     'Apps/a',
              requestedPage:  'index.html',
              pageAllowed:    true,
              manifestSha256: 'a'.repeat(64),
              agentAvailable: true,
              manifest:       { version: 1, name: 'App A', entry: 'index.html', pages: [], allowedPages: ['index.html'] },
            },
          };
        }
        return { ok: true, data: { hasManifest: false } };
      }
      if (channel === 'files-app:open-session') {
        return {
          ok:   true,
          data: {
            sessionId:      'sess_a',
            scopeId:        'scope_a',
            collectionId:   'col_1',
            rootFolder:     'Apps/a',
            activePage:     'index.html',
            resolvedFileId: 'file_app_1',
            previewUrl:     'sulla-files-preview://tok-app-a/index.html',
            nonce:          'b'.repeat(64),
            manifest:       { version: 1, name: 'App A', entry: 'index.html', pages: [], allowedPages: ['index.html'] },
            manifestSha256: 'a'.repeat(64),
            allowedPages:   ['index.html'],
          },
        };
      }
      if (channel === 'files-app:close-session') {
        closeCalls += 1;
        if (closeCalls === 1) return closeGate.promise;
        return { ok: true, data: { closed: true } };
      }
      return { ok: true, data: {} };
    });

    const dataSource = makeDataSource({
      openHtmlPreview: vi.fn(async(_colId: string, fileId: string) => ({
        token: `tok-${ fileId }`,
        url:   `sulla-files-preview://tok-${ fileId }/page.html`,
      })),
    });

    const wrapper = mount(DocumentEditorShell, {
      props:  { dataSource, item: makeItem({ id: 'file_app_1', path: 'Apps/a/index.html' }), collectionId: 'col_1' },
      global: { stubs: { ShareSheet: true } },
    });
    mounted.push(wrapper);
    await flushPromises();
    await nextTick();
    expect(wrapper.element.querySelector('iframe')?.getAttribute('src')).toBe('sulla-files-preview://tok-app-a/index.html');

    // Navigate to file_b: close-session hangs -> loading indicator MUST already be true up front before close-session resolves.
    await wrapper.setProps({ item: makeItem({ id: 'file_b', path: 'Reports/b.html' }) });
    await nextTick();
    expect(wrapper.find('[role="status"]').exists()).toBe(true);

    // Rapidly navigate to file_c while file_b is still awaiting teardownFilesApp.
    await wrapper.setProps({ item: makeItem({ id: 'file_c', path: 'Reports/c.html' }) });
    await flushPromises();
    await nextTick();

    // file_c finishes cleanly.
    expect(wrapper.element.querySelector('iframe')?.getAttribute('src')).toBe('sulla-files-preview://tok-file_c/page.html');

    // Now stale close-session from file_b settles -> file_b MUST NOT run openHtmlPreview or overwrite file_c!
    closeGate.resolve({ ok: true, data: { closed: true } });
    await flushPromises();
    await nextTick();

    expect(dataSource.openHtmlPreview).not.toHaveBeenCalledWith('col_1', 'file_b');
    expect(wrapper.element.querySelector('iframe')?.getAttribute('src')).toBe('sulla-files-preview://tok-file_c/page.html');
  });
});

describe('LiveDocumentSessionController · pending fallback & CRDT reconciliation (N4)', () => {
  function makeHost(initialContent: string, initialSaved = initialContent) {
    const state = {
      generation:           1,
      content:              initialContent,
      savedContent:         initialSaved,
      saving:               false,
      pendingSave:          false,
      localEditsBeforeLive: false,
      conflict:             false,
      clearedPendingSaves:  0,
      liveBinding:          null as unknown,
      liveState:            null as string | null,
      peers:                [] as unknown[],
      recoveryDrafts:       [] as readonly string[],
      editingBlocked:       false,
    };

    const host: LiveDocumentSessionHost = {
      getGeneration:           () => state.generation,
      getContent:              () => state.content,
      getSavedContent:         () => state.savedContent,
      isSaving:                () => state.saving,
      hasPendingSave:          () => state.pendingSave,
      hasLocalEditsBeforeLive: () => state.localEditsBeforeLive,
      hasConflict:             () => state.conflict,
      clearPendingHttpSave:    () => { state.clearedPendingSaves += 1; state.pendingSave = false },
      setContent:              v => { state.content = v },
      setSavedContent:         v => { state.savedContent = v },
      setLiveBinding:          b => { state.liveBinding = b },
      setLiveState:            s => { state.liveState = s },
      setPeers:                p => { state.peers = p },
      setRemoteEdit:           () => undefined,
      setRecoveryDrafts:       d => { state.recoveryDrafts = d },
      setEditingBlocked:       b => { state.editingBlocked = b },
    };

    return { state, host };
  }

  // Story: Edits typed while LiveDocument.start() is still pending fall through to HTTP save and reconcile into CRDT without data loss once live connects
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N4)
  // Catches: pending live session swallowing edits before init, overwriting unsaved local edits with stale CRDT text, or failing to clear pending HTTP save timer
  it('falls through to HTTP while pending and reconciles dirty local edits into CRDT once connected', async() => {
    const peer = new FakeLivePeer('<h1>Server v1</h1>');
    const gate = deferred<FilesLiveConnection>();
    const source = {
      openLive: vi.fn((fileId: string, onEvent: (e: FilesLiveEvent) => void) => gate.promise.then(() => peer.openLive(fileId, onEvent))),
    } as unknown as FilesDataSource;

    const { state, host } = makeHost('<h1>Server v1</h1>');
    const store = new LiveDocumentRecoveryStore();
    const controller = new LiveDocumentSessionController(
      host,
      (src, id, text, status, presence, recovered, blocked) => new LiveDocument(src, id, text, status, presence, store, recovered, blocked),
    );

    const connecting = controller.connect(source, 'file-1', 1);
    expect(controller.isPending).toBe(true);
    expect(controller.isActive).toBe(false);

    // Edit while pending -> edit() returns false so caller falls through to HTTP save.
    state.content = '<h1>User typed offline</h1>';
    state.pendingSave = true;
    state.localEditsBeforeLive = true;
    expect(controller.edit(state.content)).toBe(false);

    // Live connects now -> must push local edit into CRDT and clear pending HTTP timer rather than clobbering user text.
    gate.resolve({} as FilesLiveConnection);
    await connecting;

    expect(controller.isPending).toBe(false);
    expect(controller.isActive).toBe(true);
    expect(state.clearedPendingSaves).toBe(1);
    expect(state.content).toBe('<h1>User typed offline</h1>');
    expect(state.liveBinding).not.toBeNull();

    await controller.closeAll();
    expect(peer.doc.text).toBe('<h1>User typed offline</h1>');
  });

  // Story: Connecting live sync when the editor has no local edits adopts CRDT state without clobbering LiveDocumentRecoveryStore offline drafts
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N4)
  // Catches: clean editor overwriting a recovered offline draft in LiveDocumentRecoveryStore when live sync finishes connecting
  it('preserves LiveDocumentRecoveryStore offline draft when local editor is clean on live connect', async() => {
    const peer = new FakeLivePeer('<h1>Server v1</h1>');
    const recovery = new LiveDocumentRecoveryStore();
    // Seed an offline draft on the same lineage in recovery store.
    const offlineDoc = A.change(A.clone(peer.doc), d => { A.splice(d, ['text'], 0, d.text.length, '<h1>Recovered Draft</h1>') });
    recovery.set('file-1', A.save(offlineDoc));

    const source = { openLive: peer.openLive } as unknown as FilesDataSource;
    const { state, host } = makeHost('<h1>Server v1</h1>');
    const controller = new LiveDocumentSessionController(
      host,
      (src, id, text, status, presence, recovered, blocked) => new LiveDocument(src, id, text, status, presence, recovery, recovered, blocked),
    );

    await controller.connect(source, 'file-1', 1);

    expect(controller.isActive).toBe(true);
    expect(state.content).toBe('<h1>Recovered Draft</h1>');

    await controller.closeAll();
  });
});

describe('HtmlSourceEditorAdapter & DocumentErrorFormatter (N5, N13)', () => {
  // Story: HtmlSourceEditorAdapter toggles CodeMirror readOnly dynamically via Compartment and rebinds cleanly when async live collaboration arrives
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N5)
  // Catches: CodeMirror staying locked read-only after entering Edit mode or losing editor text/focus when live collaboration binds asynchronously
  it('toggles readOnly via Compartment and preserves text/focus across async rebindLive()', () => {
    const parent = document.createElement('div');
    const changes: string[] = [];
    const createdViews: Array<{ readOnly: boolean; collab: unknown; compartment?: Compartment; view: any }> = [];

    const mockCreateEditor = vi.fn((
      el: HTMLElement,
      value: string,
      readOnly: boolean,
      _wrap: boolean,
      onChange: (next: string) => void,
      _extra: unknown[] = [],
      collab: unknown = null,
      compartment?: Compartment,
    ) => {
      let state = EditorState.create({
        doc:        value,
        extensions: compartment ? [compartment.of([EditorState.readOnly.of(readOnly)])] : [],
      });
      const view = {
        hasFocus: false,
        get state() { return state },
        dispatch: vi.fn((tr: any) => {
          state = state.update(tr).state;
          if (tr.changes) onChange(state.doc.toString());
        }),
        focus:   vi.fn(() => { view.hasFocus = true }),
        destroy: vi.fn(),
      };
      createdViews.push({ readOnly, collab, compartment, view });
      return view as any;
    });

    const adapter = new HtmlSourceEditorAdapter({
      parent,
      value:          '<h1>Initial</h1>',
      readOnly:       true,
      onChange:       v => changes.push(v),
      createEditorFn: mockCreateEditor as unknown as typeof realCreateEditor,
      textPatchFn:    textPatch,
    });

    expect(adapter.isReadOnly).toBe(true);
    expect(createdViews[0].view.state.readOnly).toBe(true);

    // Toggle readOnly -> false dynamically without remounting the view.
    adapter.setReadOnly(false);
    expect(adapter.isReadOnly).toBe(false);
    expect(createdViews).toHaveLength(1);
    expect(createdViews[0].view.state.readOnly).toBe(false);

    // Focus, update value, then rebind async live collaboration -> preserves text and focus.
    adapter.focus();
    adapter.setValue('<h1>Edited</h1>');
    const collab = { ytext: {} as any, undoManager: {} as any };
    adapter.rebindLive(collab);

    expect(createdViews).toHaveLength(2);
    expect(createdViews[0].view.destroy).toHaveBeenCalledTimes(1);
    expect(createdViews[1].collab).toBe(collab);
    expect(adapter.getValue()).toBe('<h1>Edited</h1>');
    expect(createdViews[1].view.focus).toHaveBeenCalledTimes(1);

    adapter.destroy();
    expect(adapter.isDestroyed).toBe(true);
    expect(createdViews[1].view.destroy).toHaveBeenCalledTimes(1);
  });

  // Story: DocumentErrorFormatter strips nested Electron IPC wrapper prefixes so editor error cards show plain-English messages
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N13)
  // Catches: raw "Error invoking remote method 'sulla-files:...': Error: ..." leaking into DocumentEditorShell error UI
  it('strips nested Electron IPC remote method wrappers and falls back cleanly for empty errors', () => {
    const formatter = new DocumentErrorFormatter();
    expect(
      formatter.format(new Error("Error invoking remote method 'sulla-files:detail': Error: Permission denied")),
    ).toBe('Permission denied');
    expect(
      formatter.format("Error invoking remote method 'a': TypeError: Error invoking remote method 'b': Error: Disk offline"),
    ).toBe('Disk offline');
    expect(formatter.format('', 'Could not load document.')).toBe('Could not load document.');
  });
});
