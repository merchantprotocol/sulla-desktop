// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';

const ipcInvoke = vi.hoisted(() => vi.fn(async(_channel?: string, ..._args: unknown[]): Promise<unknown> => []));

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

vi.mock('@pkg/pages/files/editor/codeMirror', () => ({
  createEditor: (_parent: HTMLElement, value: string) => ({
    state:    { doc: { toString: () => value } },
    dispatch: vi.fn(),
    focus:    vi.fn(),
    destroy:  vi.fn(),
  }),
  textPatch: () => ({ from: 0, to: 0, insert: '' }),
}));

import DocumentEditorShell from '@pkg/pages/files/editor/DocumentEditorShell.vue';
import HtmlEditingArea from '@pkg/pages/files/editor/HtmlEditingArea.vue';
import type { FilesDataSource, FilesDetail, FilesItem, FilesSnapshot } from '@pkg/pages/files/types';

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject:  (reason?: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

function makeHtmlItem(overrides: Partial<FilesItem> = {}): FilesItem {
  return {
    id:               'file_dash_1',
    path:             'Dashboards/kpi.html',
    mime:             'text/html',
    currentVersionId: 'version-1',
    size:             128,
    updatedAt:        '2026-12-17T12:00:00.000Z',
    capabilities:     { canEdit: true, canDelete: true, canShare: true },
    ...overrides,
  } as FilesItem;
}

function makeDetail(versionId: string): FilesDetail {
  return {
    provenance: { type: 'user', id: 'u1' },
    version:    {
      id:              versionId,
      versionNumber:   1,
      created_at:      '2026-12-17T12:00:00.000Z',
      created_by_type: 'user',
      created_by_id:   'u1',
    } as any,
    links:    [],
    activity: [],
    access:   { inherited: [] },
  };
}

function createFakeDataSource(options: {
  getHtml: () => string;
  getVersion: () => string;
  openHtmlPreview: (collectionId: string, fileId: string) => Promise<{ token: string; url: string }>;
  revokeHtmlPreview: (token: string) => Promise<void>;
}): FilesDataSource {
  const snapshot: FilesSnapshot = {
    collection: { id: 'col_1', name: 'Files', orgId: 'org_1', ownerUserId: 'u1' } as any,
    files:      [],
    status:     {} as any,
  } as any;

  return {
    capabilities:      {} as any,
    load:              vi.fn(async() => snapshot),
    detail:            vi.fn(async() => makeDetail(options.getVersion())),
    preview:           vi.fn(async() => ({ data: new TextEncoder().encode(options.getHtml()), mime: 'text/html' } as any)),
    history:           vi.fn(async() => []),
    saveContent:       vi.fn(async() => ({ status: 'saved' as const, fileId: 'file_dash_1', path: 'Dashboards/kpi.html', mime: 'text/html', versionId: options.getVersion(), content: options.getHtml() })),
    mediaUrl:          vi.fn(async() => ''),
    openHtmlPreview:   vi.fn(options.openHtmlPreview),
    revokeHtmlPreview: vi.fn(options.revokeHtmlPreview),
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
  };
}

const mountedWrappers: VueWrapper[] = [];
const mountedHosts: Array<{ host: HTMLElement; builder: { destroy: () => void } }> = [];

afterEach(() => {
  mountedWrappers.splice(0).forEach(wrapper => wrapper.unmount());
  mountedHosts.splice(0).forEach(({ host, builder }) => {
    builder.destroy();
    host.remove();
  });
  localStorage.clear();
  ipcInvoke.mockClear();
  vi.restoreAllMocks();
});

describe('HostChromeGestureIsolator & SullaHtmlBuilder preview bridge', () => {
  // Story: Clicking or pressing keys in the host HTML editor chrome invalidates any armed OS gesture before a sandboxed dashboard can piggyback on it (MF-3)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A8, B3; remediation b5f2df88 MF-3/COV-1)
  // Catches: host chrome mouseup/keydown failing to call onPreviewBeforeLoad in script-enabled preview mode, firing while editing/scripts-disabled, or leaking listeners after destroy()
  it('invokes onPreviewBeforeLoad on capture-phase mouseup/keydown only when scripts run outside edit mode and detaches on destroy', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    expect(api?._test?.HostChromeGestureIsolator).toBeTypeOf('function');

    // Direct isolator unit verification: capture-phase listener + shouldReset gating + clean detach.
    let shouldReset = true;
    const onReset = vi.fn();
    const isolator = new api._test.HostChromeGestureIsolator({
      documentRef: document,
      shouldReset: () => shouldReset,
      onReset,
    });
    const child = document.createElement('button');
    // Stop propagation in bubble phase to verify capture-phase interception still runs.
    child.addEventListener('mouseup', e => e.stopPropagation());
    child.addEventListener('keydown', e => e.stopPropagation());
    document.body.appendChild(child);

    isolator.attach();
    child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    child.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onReset).toHaveBeenCalledTimes(2);

    shouldReset = false;
    child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    child.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
    expect(onReset).toHaveBeenCalledTimes(2);

    shouldReset = true;
    isolator.detach();
    child.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    child.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onReset).toHaveBeenCalledTimes(2);
    child.remove();

    // End-to-end SullaHtmlBuilder.mount wiring: active when canRunScripts is enabled & not editing, silent when editing or scripts disabled, detached on destroy().
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onPreviewBeforeLoad = vi.fn();
    const builder = api.mount(host, {
      source:        '<h1>Dashboard</h1>',
      savedSource:   '<h1>Dashboard</h1>',
      previewUrl:    'sulla-files-preview://tok-1/index.html',
      canRunScripts: true,
      readOnly:      false,
      onPreviewBeforeLoad,
    });
    mountedHosts.push({ host, builder });
    onPreviewBeforeLoad.mockClear();

    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', metaKey: true, bubbles: true }));
    expect(onPreviewBeforeLoad).toHaveBeenCalledTimes(2);

    // Toggle editing on -> scripts pause, so host chrome input must NOT call onPreviewBeforeLoad.
    const editToggle = host.querySelector<HTMLButtonElement>('#editTog');
    expect(editToggle).not.toBeNull();
    editToggle!.click();
    onPreviewBeforeLoad.mockClear();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', bubbles: true }));
    expect(onPreviewBeforeLoad).not.toHaveBeenCalled();

    // Toggle editing off -> isolation resumes; then destroy() detaches listeners cleanly.
    editToggle!.click();
    onPreviewBeforeLoad.mockClear();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    expect(onPreviewBeforeLoad).toHaveBeenCalledTimes(1);

    builder.destroy();
    onPreviewBeforeLoad.mockClear();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(onPreviewBeforeLoad).not.toHaveBeenCalled();

    // Scripts-disabled preview mount never triggers host gesture resets.
    const noScriptsHost = document.createElement('div');
    document.body.appendChild(noScriptsHost);
    const noScriptsReset = vi.fn();
    const noScriptsBuilder = api.mount(noScriptsHost, {
      source:              '<h1>Read only</h1>',
      savedSource:         '<h1>Read only</h1>',
      previewUrl:          'sulla-files-preview://tok-ro/index.html',
      canRunScripts:       false,
      readOnly:            true,
      onPreviewBeforeLoad: noScriptsReset,
    });
    mountedHosts.push({ host: noScriptsHost, builder: noScriptsBuilder });
    noScriptsReset.mockClear();
    document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(noScriptsReset).not.toHaveBeenCalled();
  });

  // Story: Updating HTML content, savedSource, and previewUrl together coalesces into a single preview render with no double reload
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, B4; remediation b5f2df88 SF-1/COV-1)
  // Catches: simultaneous source/savedSource/previewUrl changes triggering two iframe reloads or reloadKey failing to force reload when content & URL are unchanged
  it('coalesces simultaneous source, savedSource, and previewUrl updates in syncPreview and forces reload via reloadKey', async() => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onPreviewBeforeLoad = vi.fn();
    const builder = api.mount(host, {
      source:        '<h1>v1</h1>',
      savedSource:   '<h1>v1</h1>',
      previewUrl:    'sulla-files-preview://tok-1/index.html',
      canRunScripts: true,
      onPreviewBeforeLoad,
    });
    mountedHosts.push({ host, builder });
    const iframe = host.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-1/index.html');
    onPreviewBeforeLoad.mockClear();

    // Simultaneous source + savedSource + previewUrl swap -> exactly ONE render (no double reload, no redundant nonce).
    builder.syncPreview('<h1>v2</h1>', '<h1>v2</h1>', 'sulla-files-preview://tok-2/index.html');
    expect(onPreviewBeforeLoad).toHaveBeenCalledTimes(1);
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-2/index.html');

    // Calling syncPreview again with identical values is a no-op.
    builder.syncPreview('<h1>v2</h1>', '<h1>v2</h1>', 'sulla-files-preview://tok-2/index.html');
    expect(onPreviewBeforeLoad).toHaveBeenCalledTimes(1);

    // Content change with unchanged previewUrl still forces a fresh cache-busted reload once.
    builder.syncPreview('<h1>v3</h1>', '<h1>v3</h1>', 'sulla-files-preview://tok-2/index.html');
    expect(onPreviewBeforeLoad).toHaveBeenCalledTimes(2);
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-2/index.html?_r=1');

    // Verify HtmlEditingArea.vue watcher coalescing & reloadKey -> builder.reload() wiring.
    const wrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:  '<h1>A</h1>',
        savedSource: '<h1>A</h1>',
        previewUrl:  'sulla-files-preview://tok-a/index.html',
        reloadKey:   0,
        readOnly:    false,
      },
    });
    mountedWrappers.push(wrapper);
    const areaIframe = wrapper.element.querySelector('iframe')!;
    expect(areaIframe.getAttribute('src')).toBe('sulla-files-preview://tok-a/index.html');
    ipcInvoke.mockClear();

    await wrapper.setProps({
      modelValue:  '<h1>B</h1>',
      savedSource: '<h1>B</h1>',
      previewUrl:  'sulla-files-preview://tok-b/index.html',
    });
    await nextTick();
    // Single mark-ready call proves syncPreview coalesced all three prop updates into one render.
    expect(ipcInvoke.mock.calls.filter(([channel]) => channel === 'dashboard-action:mark-ready')).toHaveLength(1);
    expect(areaIframe.getAttribute('src')).toBe('sulla-files-preview://tok-b/index.html');

    // When content and previewUrl do not change, bumping reloadKey invokes builder.reload() and adds ?_r=1.
    ipcInvoke.mockClear();
    await wrapper.setProps({ reloadKey: 1 });
    await nextTick();
    expect(ipcInvoke.mock.calls.filter(([channel]) => channel === 'dashboard-action:mark-ready')).toHaveLength(1);
    expect(areaIframe.getAttribute('src')).toBe('sulla-files-preview://tok-b/index.html?_r=1');
  });

  // Story: SullaHtmlBuilder forwards trusted hostContext (userActivationActive, iframeFocused) on dashboard actions and safely filters showToast inputs (Hop 2)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9), ACCEPTANCE-morning-report.md (M5)
  // Catches: missing/inverted hostContext breaking macOS AXPress Path 2 or non-string/whitespace/post-destroy showToast calls breaking the preview toast
  it('passes hostContext to onDashboardAction and safely ignores invalid or post-destroy showToast inputs', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onDashboardAction = vi.fn();
    const builder = api.mount(host, {
      source:        '<h1>Dashboard</h1>',
      savedSource:   '<h1>Dashboard</h1>',
      previewUrl:    'sulla-files-preview://tok-ctx/index.html',
      canRunScripts: true,
      sandboxFlags:  'allow-scripts allow-forms',
      onDashboardAction,
    });
    mountedHosts.push({ host, builder });

    const iframe = host.querySelector('iframe')!;
    const toastEl = host.querySelector<HTMLElement>('#toast')!;
    expect(iframe.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    const prevActivationDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'userActivation');
    const prevActiveElementDesc = Object.getOwnPropertyDescriptor(document, 'activeElement');
    let isActive = true;
    let focusedElement: Element | null = iframe;

    Object.defineProperty(globalThis.navigator, 'userActivation', {
      configurable: true,
      get:          () => ({ isActive }),
    });
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get:          () => focusedElement,
    });

    try {
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: '  Inspect Q4 KPIs  ', mode: 'prefill' },
      }));
      expect(onDashboardAction).toHaveBeenCalledTimes(1);
      expect(onDashboardAction).toHaveBeenLastCalledWith(
        { action: 'send-prompt', prompt: 'Inspect Q4 KPIs', mode: 'prefill' },
        { userActivationActive: true, iframeFocused: true },
      );

      isActive = false;
      focusedElement = document.body;
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: 'Second action' },
      }));
      expect(onDashboardAction).toHaveBeenCalledTimes(2);
      expect(onDashboardAction).toHaveBeenLastCalledWith(
        { action: 'send-prompt', prompt: 'Second action', mode: 'new-chat' },
        { userActivationActive: false, iframeFocused: false },
      );

      // showToast safely ignores non-strings and whitespace-only values, trims valid strings, and escapes HTML.
      toastEl.classList.remove('on');
      toastEl.innerHTML = '';
      builder.showToast(null);
      builder.showToast(123);
      builder.showToast('   \t\n  ');
      expect(toastEl.classList.contains('on')).toBe(false);
      expect(toastEl.textContent).toBe('');

      builder.showToast('  <img src=x onerror=alert(1)> Please wait  ');
      expect(toastEl.classList.contains('on')).toBe(true);
      expect(toastEl.textContent).toBe('<img src=x onerror=alert(1)> Please wait');
      expect(toastEl.querySelector('img')).toBeNull();

      // Calling showToast after destroy() is a safe no-op.
      builder.destroy();
      expect(() => builder.showToast('After destroy')).not.toThrow();
    } finally {
      if (prevActivationDesc) {
        Object.defineProperty(globalThis.navigator, 'userActivation', prevActivationDesc);
      } else {
        delete (globalThis.navigator as unknown as Record<string, unknown>).userActivation;
      }
      if (prevActiveElementDesc) {
        Object.defineProperty(document, 'activeElement', prevActiveElementDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).activeElement;
      }
    }
  });

  // Story: HtmlEditingArea forwards hostContext over IPC, logs concise rejection warnings without leaking prompt text, and displays static toasts only on failures (Hop 2)
  // Asked: 2026-12-18 · Source: START-PAGE-PILLS-BRIEF.md, MORNING-REPORT-BRIEF.md, ACCEPTANCE-start-page-pills.md (A9), ACCEPTANCE-morning-report.md (M5)
  // Catches: silent IPC rejection drops, prompt text leaking into console.warn, wrong toast shown on cooldown/rate-limited vs generic failures, or toast appearing on ok:true
  it('forwards hostContext from HtmlEditingArea, logs redacted warnings, and displays static rejection toasts only on failures', async() => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const wrapper = mount(HtmlEditingArea, {
      attachTo: document.body,
      props:    {
        modelValue:  '<h1>Morning Report</h1>',
        savedSource: '<h1>Morning Report</h1>',
        previewUrl:  'sulla-files-preview://tok-area/index.html',
        reloadKey:   0,
        readOnly:    false,
      },
    });
    mountedWrappers.push(wrapper);

    const iframe = wrapper.element.querySelector('iframe')!;
    const toastEl = wrapper.element.querySelector('#toast') as HTMLElement;
    const resetToast = () => {
      toastEl.classList.remove('on');
      toastEl.innerHTML = '';
    };

    const prevActivationDesc = Object.getOwnPropertyDescriptor(globalThis.navigator, 'userActivation');
    const prevActiveElementDesc = Object.getOwnPropertyDescriptor(document, 'activeElement');
    Object.defineProperty(globalThis.navigator, 'userActivation', {
      configurable: true,
      get:          () => ({ isActive: true }),
    });
    Object.defineProperty(document, 'activeElement', {
      configurable: true,
      get:          () => iframe,
    });

    try {
      // 1) Successful dispatch forwards hostContext and neither warns nor toasts.
      resetToast();
      ipcInvoke.mockClear();
      warnSpy.mockClear();
      ipcInvoke.mockResolvedValueOnce({ ok: true });
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: 'SECRET_OK_PROMPT', mode: 'new-chat' },
      }));
      await flushPromises();
      expect(ipcInvoke).toHaveBeenCalledWith(
        'dashboard-action:send-prompt',
        { action: 'send-prompt', prompt: 'SECRET_OK_PROMPT', mode: 'new-chat' },
        { userActivationActive: true, iframeFocused: true },
      );
      expect(warnSpy).not.toHaveBeenCalled();
      expect(toastEl.classList.contains('on')).toBe(false);

      // 2) Cooldown and rate-limited rejections show the wait toast and log reason without prompt text.
      for (const reason of ['cooldown', 'rate-limited']) {
        resetToast();
        warnSpy.mockClear();
        ipcInvoke.mockResolvedValueOnce({ ok: false, reason });
        const secretPrompt = `SECRET_${ reason }_PROMPT`;
        window.dispatchEvent(new MessageEvent('message', {
          source: iframe.contentWindow,
          data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: secretPrompt },
        }));
        await flushPromises();
        expect(warnSpy).toHaveBeenCalledWith('[HtmlEditingArea] dashboard-action:send-prompt rejected:', reason);
        expect(warnSpy.mock.calls.flat().join(' ')).not.toContain(secretPrompt);
        expect(toastEl.classList.contains('on')).toBe(true);
        expect(toastEl.textContent).toBe('Please wait a moment before sending another prompt.');
      }

      // 3) Non-rate-limit rejection shows generic static toast and logs reason without prompt text.
      resetToast();
      warnSpy.mockClear();
      ipcInvoke.mockResolvedValueOnce({ ok: false, reason: 'missing-user-gesture' });
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: 'SECRET_GESTURE_PROMPT' },
      }));
      await flushPromises();
      expect(warnSpy).toHaveBeenCalledWith('[HtmlEditingArea] dashboard-action:send-prompt rejected:', 'missing-user-gesture');
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('SECRET_GESTURE_PROMPT');
      expect(toastEl.classList.contains('on')).toBe(true);
      expect(toastEl.textContent).toBe('Could not send dashboard prompt to chat.');

      // 4) IPC invocation error shows generic static toast and logs error message without prompt text.
      resetToast();
      warnSpy.mockClear();
      ipcInvoke.mockRejectedValueOnce(new Error('ipc channel closed'));
      window.dispatchEvent(new MessageEvent('message', {
        source: iframe.contentWindow,
        data:   { type: 'sulla-dashboard-action', action: 'send-prompt', prompt: 'SECRET_IPC_ERR_PROMPT' },
      }));
      await flushPromises();
      expect(warnSpy).toHaveBeenCalledWith('[HtmlEditingArea] dashboard-action:send-prompt rejected:', 'ipc channel closed');
      expect(warnSpy.mock.calls.flat().join(' ')).not.toContain('SECRET_IPC_ERR_PROMPT');
      expect(toastEl.classList.contains('on')).toBe(true);
      expect(toastEl.textContent).toBe('Could not send dashboard prompt to chat.');

      // 5) dashboard-action:mark-ready failure logs console.warn cleanly.
      warnSpy.mockClear();
      ipcInvoke.mockRejectedValueOnce(new Error('mark-ready unavailable'));
      await wrapper.setProps({ reloadKey: 1 });
      await flushPromises();
      expect(warnSpy).toHaveBeenCalledWith('[HtmlEditingArea] dashboard-action:mark-ready failed:', 'mark-ready unavailable');
    } finally {
      if (prevActivationDesc) {
        Object.defineProperty(globalThis.navigator, 'userActivation', prevActivationDesc);
      } else {
        delete (globalThis.navigator as unknown as Record<string, unknown>).userActivation;
      }
      if (prevActiveElementDesc) {
        Object.defineProperty(document, 'activeElement', prevActiveElementDesc);
      } else {
        delete (document as unknown as Record<string, unknown>).activeElement;
      }
    }
  });
});

describe('DocumentEditorShell · B4 refreshInPlace token rotation, forced reload & race revocation', () => {
  // Story: Re-clicking a pinned HTML dashboard rotates to a fresh preview token, revokes the old token, forces reload when unchanged, and revokes leaked tokens on stale/unmount races (B4, SF-1..3)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, B4; remediation b5f2df88 SF-1/SF-2/SF-3/COV-1)
  // Catches: expired 60-min preview tokens on refresh, leaked unrevoked tokens on swap/overlap/unmount, or unchanged dashboards failing to reload
  it('rotates preview tokens, revokes previous tokens, and bumps htmlReloadSeq when content and URL are unchanged', async() => {
    let html = '<h1>Initial</h1>';
    let version = 'version-1';
    let grantSeq = 0;
    let failNextGrant = false;
    const revokedTokens: string[] = [];

    const dataSource = createFakeDataSource({
      getHtml:    () => html,
      getVersion: () => version,
      openHtmlPreview: async() => {
        if (failNextGrant) throw new Error('preview grant unavailable');
        grantSeq += 1;

        return { token: `tok-${ grantSeq }`, url: `sulla-files-preview://tok-${ grantSeq }/index.html` };
      },
      revokeHtmlPreview: async(token: string) => {
        revokedTokens.push(token);
      },
    });

    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource,
        item:         makeHtmlItem(),
        collectionId: 'col_1',
        reloadKey:    1,
      },
      global: {
        stubs: { ShareSheet: true },
      },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    const iframe = wrapper.element.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-1/index.html');
    expect(revokedTokens).toEqual([]);

    // 1) Re-clicking pinned pill (reloadKey 1 -> 2) with updated HTML rotates token (tok-1 -> tok-2), revokes tok-1, and performs ONE render.
    html = '<h1>Updated Dashboard</h1>';
    version = 'version-2';
    ipcInvoke.mockClear();
    await wrapper.setProps({ reloadKey: 2 });
    await flushPromises();
    await nextTick();

    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-2/index.html');
    expect(revokedTokens).toEqual(['tok-1']);
    expect(ipcInvoke.mock.calls.filter(([channel]) => channel === 'dashboard-action:mark-ready')).toHaveLength(1);

    // 2) When both content AND previewUrl remain unchanged (e.g., openHtmlPreview fails so existing tok-2 URL stays),
    //    htmlReloadSeq increments -> reloadKey -> builder.reload() forces an iframe reload with ?_r=1.
    failNextGrant = true;
    ipcInvoke.mockClear();
    await wrapper.setProps({ reloadKey: 3 });
    await flushPromises();
    await nextTick();

    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-2/index.html?_r=1');
    expect(revokedTokens).toEqual(['tok-1']);
    expect(ipcInvoke.mock.calls.filter(([channel]) => channel === 'dashboard-action:mark-ready')).toHaveLength(1);
  });

  // Story: Overlapping refreshInPlace calls and unmount races revoke stale newly granted preview tokens instead of leaking them (SF-3)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A3, B4; remediation b5f2df88 SF-3/COV-1)
  // Catches: stale concurrent openHtmlPreview grants overwriting newer tokens or leaking unrevoked capability tokens after supersede or unmount
  it('revokes newly granted tokens if superseded by a newer refreshInPlace or if DocumentEditorShell unmounts mid-refresh', async() => {
    const html = '<h1>Race Test</h1>';
    const version = 'version-1';
    const pendingGrants: Array<Deferred<{ token: string; url: string }>> = [];
    const revokedTokens: string[] = [];
    let grantCall = 0;

    const dataSource = createFakeDataSource({
      getHtml:    () => html,
      getVersion: () => version,
      openHtmlPreview: () => {
        grantCall += 1;
        if (grantCall === 1) {
          return Promise.resolve({ token: 'tok-initial', url: 'sulla-files-preview://tok-initial/index.html' });
        }
        const gate = deferred<{ token: string; url: string }>();
        pendingGrants.push(gate);

        return gate.promise;
      },
      revokeHtmlPreview: async(token: string) => {
        revokedTokens.push(token);
      },
    });

    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource,
        item:         makeHtmlItem(),
        collectionId: 'col_1',
        reloadKey:    1,
      },
      global: {
        stubs: { ShareSheet: true },
      },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    const iframe = wrapper.element.querySelector('iframe')!;
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-initial/index.html');

    // Trigger refresh #1 (pendingGrants[0]) then immediately supersede with refresh #2 (pendingGrants[1]).
    await wrapper.setProps({ reloadKey: 2 });
    await flushPromises();
    expect(pendingGrants).toHaveLength(1);

    await wrapper.setProps({ reloadKey: 3 });
    await flushPromises();
    expect(pendingGrants).toHaveLength(2);

    // Refresh #2 finishes first with tok-fresh -> swaps in tok-fresh and revokes tok-initial.
    pendingGrants[1].resolve({ token: 'tok-fresh', url: 'sulla-files-preview://tok-fresh/index.html' });
    await flushPromises();
    await nextTick();
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-fresh/index.html');
    expect(revokedTokens).toEqual(['tok-initial']);

    // Stale refresh #1 finally resolves with tok-stale -> must be revoked immediately and NOT overwrite tok-fresh.
    pendingGrants[0].resolve({ token: 'tok-stale', url: 'sulla-files-preview://tok-stale/index.html' });
    await flushPromises();
    await nextTick();
    expect(iframe.getAttribute('src')).toBe('sulla-files-preview://tok-fresh/index.html');
    expect(revokedTokens).toEqual(['tok-initial', 'tok-stale']);

    // Trigger refresh #3 (pendingGrants[2]), then unmount before it resolves -> tok-fresh revoked on unmount,
    // and tok-after-unmount revoked as soon as its promise settles.
    await wrapper.setProps({ reloadKey: 4 });
    await flushPromises();
    expect(pendingGrants).toHaveLength(3);

    wrapper.unmount();
    expect(revokedTokens).toEqual(['tok-initial', 'tok-stale', 'tok-fresh']);

    pendingGrants[2].resolve({ token: 'tok-after-unmount', url: 'sulla-files-preview://tok-after-unmount/index.html' });
    await flushPromises();
    expect(revokedTokens).toEqual(['tok-initial', 'tok-stale', 'tok-fresh', 'tok-after-unmount']);
  });
});
