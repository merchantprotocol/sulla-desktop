// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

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
      _parent: HTMLElement,
      value: string,
      readOnly: boolean,
      _wrap: boolean,
      onChange: (value: string) => void,
    ) => {
      let doc = value;
      return {
        hasFocus: false,
        state:    {
          doc:      { toString: () => doc },
          readOnly,
        },
        dispatch: vi.fn((spec: { changes?: { from: number; to: number; insert: string } }) => {
          if (spec.changes) {
            doc = doc.slice(0, spec.changes.from) + spec.changes.insert + doc.slice(spec.changes.to);
            onChange(doc);
          }
        }),
        focus:   vi.fn(),
        destroy: vi.fn(),
      };
    }),
  };
});

import DocumentEditorShell from '@pkg/pages/files/editor/DocumentEditorShell.vue';
import { HtmlAssetBaseUrlResolver } from '@pkg/pages/files/editor/HtmlAssetBaseUrlResolver';
import HtmlEditingArea from '@pkg/pages/files/editor/HtmlEditingArea.vue';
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

function makeItem(overrides: Partial<FilesItem> = {}): FilesItem {
  return {
    id:               'file_hub_1',
    path:             'Projects/ripplecore-website/research-hub/index.html',
    mime:             'text/html',
    currentVersionId: 'ver-1',
    size:             512,
    updatedAt:        '2026-12-18T18:00:00Z',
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
      created_at:      '2026-12-18T18:00:00Z',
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
    preview:           vi.fn(async() => ({
      data: new TextEncoder().encode(
        '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Research Hub</h1><p>Intro paragraph</p><p>Second paragraph</p><img src="assets/logo.png" alt="Logo"></body></html>',
      ),
      mime: 'text/html',
    } as any)),
    history:           vi.fn(async() => []),
    saveContent:       vi.fn(async(input: { fileId: string; content: string }) => ({
      status:    'saved' as const,
      fileId:    input.fileId,
      path:      'Projects/ripplecore-website/research-hub/index.html',
      mime:      'text/html',
      versionId: 'ver-2',
      content:   input.content,
    })),
    mediaUrl:          vi.fn(async() => ''),
    openHtmlPreview:   vi.fn(async() => ({ token: 'tok-hub-1', url: 'sulla-files-preview://tok-hub-1/index.html' })),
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

const mountedWrappers: VueWrapper[] = [];
const mountedBuilders: Array<{ host: HTMLElement; builder: { destroy: () => void } }> = [];

afterEach(() => {
  mountedWrappers.splice(0).forEach(w => w.unmount());
  mountedBuilders.splice(0).forEach(({ host, builder }) => {
    builder.destroy();
    host.remove();
  });
  localStorage.clear();
  ipcInvoke.mockReset();
  ipcInvoke.mockResolvedValue({ ok: true, data: { hasManifest: false } });
  vi.restoreAllMocks();
});

describe('HtmlAssetBaseUrlResolver & SullaHtmlBuilder AssetBaseUrlResolver (EG-1, EG-3)', () => {
  // Story: Asset base URL resolvers allow only preview/http(s) URLs with a host, strip query/hash while preserving percent-encoding and nested paths, and reject unsafe schemes or control characters
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-3)
  // Catches: XSS or cross-origin scheme injection into <base href>, broken relative assets on percent-encoded or nested paths, or divergence between TypeScript and html-builder.js resolvers
  it('enforces strict scheme allowlist, strips query/hash, preserves percent-encoding/paths, and matches between TS and JS resolvers', () => {
    const tsResolver = new HtmlAssetBaseUrlResolver();
    const api = (globalThis as any).SullaHtmlBuilder;
    const jsResolver = new api._test.AssetBaseUrlResolver();

    const validCases: Array<[string, string]> = [
      [
        'sulla-files-preview://tok-1/research-hub/index.html?_r=2#hero',
        'sulla-files-preview://tok-1/research-hub/index.html',
      ],
      [
        '  sulla-files-preview://tok-1/nested/My%20Page.html?view=1#top  ',
        'sulla-files-preview://tok-1/nested/My%20Page.html',
      ],
      [
        'sulla-files-preview://tok-1/sub/dir/',
        'sulla-files-preview://tok-1/sub/dir/',
      ],
      [
        'https://vault.example:8443/org/docs/page.html?token=abc#sec',
        'https://vault.example:8443/org/docs/page.html',
      ],
      [
        'http://localhost:3000/preview/index.html#section',
        'http://localhost:3000/preview/index.html',
      ],
    ];

    for (const [input, expected] of validCases) {
      expect(tsResolver.normalize(input), `ts:${ input }`).toBe(expected);
      expect(tsResolver.resolve(input), `ts.resolve:${ input }`).toBe(expected);
      expect(jsResolver.normalize(input), `js:${ input }`).toBe(expected);
    }

    const rejectedCases: unknown[] = [
      '',
      '   ',
      null,
      undefined,
      42,
      'javascript:alert(1)',
      'data:text/html,<h1>pwn</h1>',
      'vbscript:msgbox(1)',
      'file:///etc/passwd',
      'app://./index.html',
      '//evil.example/assets/styles.css',
      '/relative/root.html',
      './styles.css',
      'styles.css',
      'sulla-files-preview:///no-host.html',
      'sulla-files-preview://',
      'https://',
      'http://',
      'sulla-files-preview://tok-1/a\nb.html',
      'sulla-files-preview://tok-1/a\rb.html',
      'sulla-files-preview://tok-1/a\u0000b.html',
      'sulla-files-preview://tok-1/a\u007Fb.html',
    ];

    for (const bad of rejectedCases) {
      expect(tsResolver.normalize(bad), `ts-reject:${ String(bad) }`).toBe('');
      expect(jsResolver.normalize(bad), `js-reject:${ String(bad) }`).toBe('');
    }

    // JS resolver prefers explicit base when valid and falls back to normalized previewUrl otherwise.
    expect(jsResolver.resolve('sulla-files-preview://explicit/a.html?q=1', 'sulla-files-preview://preview/b.html'))
      .toBe('sulla-files-preview://explicit/a.html');
    expect(jsResolver.resolve('', 'sulla-files-preview://preview/b.html?_r=3#s'))
      .toBe('sulla-files-preview://preview/b.html');
    expect(jsResolver.resolve('javascript:alert(1)', 'sulla-files-preview://preview/b.html'))
      .toBe('sulla-files-preview://preview/b.html');
  });

  // Story: Both TypeScript and html-builder.js asset base URL resolvers reject schemeless URLs, missing-slash schemes, backslashes, and authority userinfo while allowing '@' in paths
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-3)
  // Catches: URL parsing divergence or unsafe authority/backslash smuggling into <base href>, or falsely rejecting valid scoped paths containing '@'
  it('maintains strict URL parity across TS and JS resolvers for schemeless, missing-slash, backslash, userinfo, and @-in-path URLs (MF-2)', () => {
    const tsResolver = new HtmlAssetBaseUrlResolver();
    const api = (globalThis as any).SullaHtmlBuilder;
    const jsResolver = new api._test.AssetBaseUrlResolver();
    const injector = new api._test.HtmlDocumentInjector();

    const rejectedCases: string[] = [
      // Schemeless strings
      'example.com/index.html',
      'tok-1/research-hub/index.html',
      'nested/sub/page.html',
      // Missing '//' after scheme
      'http:example.com/a.html',
      'https:example.com/a.html',
      'sulla-files-preview:tok-1/a.html',
      // Backslashes in authority or path
      'http://example.com\\a.html',
      'https://vault.example/dir\\index.html',
      'sulla-files-preview://tok-1\\evil/index.html',
      'sulla-files-preview://tok-1/dir\\index.html',
      'http:\\\\example.com/a.html',
      // Authority userinfo ('@' in authority)
      'http://user@host/a.html',
      'http://user:pass@host:8080/a.html',
      'https://admin@vault.example/index.html',
      'sulla-files-preview://user@tok/a.html',
      'sulla-files-preview://user:pass@tok/a.html',
      'sulla-files-preview://@tok/a.html',
    ];

    for (const bad of rejectedCases) {
      expect(tsResolver.normalize(bad), `ts-reject:${ bad }`).toBe('');
      expect(tsResolver.resolve(bad), `ts.resolve-reject:${ bad }`).toBe('');
      expect(jsResolver.normalize(bad), `js-reject:${ bad }`).toBe('');
      expect(injector.inject('<html><head></head><body>Hi</body></html>', false, bad), `inject-reject:${ bad }`)
        .not.toContain('<base');
    }

    const allowedAtInPathCases: Array<[string, string]> = [
      [
        'sulla-files-preview://tok/@scope/index.html',
        'sulla-files-preview://tok/@scope/index.html',
      ],
      [
        'sulla-files-preview://tok/@scope/index.html?v=2#hero',
        'sulla-files-preview://tok/@scope/index.html',
      ],
      [
        'http://127.0.0.1:8080/user@dir/index.html',
        'http://127.0.0.1:8080/user@dir/index.html',
      ],
      [
        'https://vault.example:8443/org/@team/docs/page.html?tab=1#top',
        'https://vault.example:8443/org/@team/docs/page.html',
      ],
    ];

    for (const [input, expected] of allowedAtInPathCases) {
      expect(tsResolver.normalize(input), `ts-allow:${ input }`).toBe(expected);
      expect(tsResolver.resolve(input), `ts.resolve-allow:${ input }`).toBe(expected);
      expect(jsResolver.normalize(input), `js-allow:${ input }`).toBe(expected);
    }
  });
});

describe('HtmlDocumentInjector & injectDocument (EG-1, EG-3)', () => {
  // Story: HtmlDocumentInjector places <base href> accurately inside real <head> (or after <html> / <!DOCTYPE>) without being fooled by comments, raw-text tags, nested templates, quoted attributes, <basefont>, or <header>, and preserves author <base href>
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-3)
  // Catches: <base> injected inside HTML comments or <script>/<template>/attributes, duplicate <base href>, broken standards mode on headless <!DOCTYPE> documents, or skipping <base href> when only <base target="_blank"> exists
  it('handles tricky HTML structures, tag boundaries, existing <base> variants, and <!DOCTYPE> standards mode', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const injector = new api._test.HtmlDocumentInjector();
    const base = 'sulla-files-preview://tok-1/research-hub/index.html?_r=4#top';
    const expectedTag = '<base href="sulla-files-preview://tok-1/research-hub/index.html">';

    // 1. Commented-out <head> before real <head>: injects after real <head>, never inside comment.
    const commented = '<!doctype html><!-- <head><base href="https://fake.example/"></head> --><html><head data-real="1"><link rel="stylesheet" href="styles.css"></head><body>Hi</body></html>';
    const outCommented = injector.inject(commented, false, base);
    expect(outCommented.indexOf(expectedTag)).toBeGreaterThan(outCommented.indexOf('<head data-real="1">'));
    expect(outCommented.indexOf(expectedTag)).toBeLessThan(outCommented.indexOf('<link rel="stylesheet"'));

    // 2. <head> and <base href> inside <script>, <style>, <textarea>, <title>, <noscript>, nested <template>, and quoted attributes are ignored.
    const tricky = [
      '<!doctype html><html><head>',
      '<title><base href="https://fake-title.example/"></title>',
      '<style>/* <base href="https://fake-style.example/"> */</style>',
      '<script>var tpl = "<head><base href=\\"https://fake-script.example/\\">";</script>',
      '<noscript><base href="https://fake-noscript.example/"></noscript>',
      '<template><template><base href="https://fake-inner.example/"></template><base href="https://fake-outer.example/"></template>',
      '</head><body>',
      '<textarea><base href="https://fake-ta.example/"></textarea>',
      '<div data-tpl="<base href=\'https://fake-attr.example/\'>"></div>',
      '</body></html>',
    ].join('');
    const outTricky = injector.inject(tricky, false, base);
    expect(outTricky.startsWith(`<!doctype html><html><head>${ expectedTag }`)).toBe(true);

    // 3. <base target="_blank"> (no href) and <base data-href="..."> STILL receive injected <base href>.
    const targetOnly = '<!doctype html><html><head><base target="_blank"><base data-href="/nope"></head><body>Hi</body></html>';
    const outTargetOnly = injector.inject(targetOnly, false, base);
    expect(outTargetOnly).toContain(`<head>${ expectedTag }<base target="_blank">`);

    // 4. Existing <base href="..."> (including mixed case / single-quoted / alongside target) is NOT duplicated.
    const hasBase = '<!doctype html><html><head><base target="_blank" HREF=\'https://cdn.example.com/\'></head><body>Hi</body></html>';
    const outHasBase = injector.inject(hasBase, false, base);
    expect(outHasBase).toBe(hasBase);

    // 5. Tag boundaries: <basefont> is not <base>, and <header> is not <head>.
    const boundaries = '<!doctype html><html><body><header>Top</header><basefont size="3"><p>Body</p></body></html>';
    const outBoundaries = injector.inject(boundaries, false, base);
    expect(outBoundaries).toBe(`<!doctype html><html>${ expectedTag }<body><header>Top</header><basefont size="3"><p>Body</p></body></html>`);

    // 6. No <head> and no <html> with <!DOCTYPE html>: inserts AFTER <!DOCTYPE html> (preserving standards mode) with <base> BEFORE run navigation bridge.
    const doctypeOnly = '<!DOCTYPE html><link rel="stylesheet" href="styles.css"><h1>No Head Or Html</h1>';
    const outDoctypeRun = injector.inject(doctypeOnly, true, base);
    expect(outDoctypeRun.startsWith(`<!DOCTYPE html>${ expectedTag }<script>`)).toBe(true);
    expect(outDoctypeRun.indexOf(expectedTag)).toBeLessThan(outDoctypeRun.indexOf('<script>'));

    // 7. Plain fragment without <!DOCTYPE>, <html>, or <head>: inserts at offset 0.
    expect(injector.inject('<h1>Fragment</h1>', false, base)).toBe(`${ expectedTag }<h1>Fragment</h1>`);

    // 8. Disallowed schemes never inject a <base> tag.
    for (const unsafeBase of ['javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'app://./index.html', '//evil.example/x', 'sulla-files-preview:///empty-host']) {
      expect(injector.inject('<html><head></head><body>Hi</body></html>', false, unsafeBase), unsafeBase)
        .not.toContain('<base');
    }
  });

  // Story: injectDocument scans HTML5 quoted/unquoted attributes, comments, CDATA, processing instructions, and nested templates accurately and preserves a leading UTF-8 BOM on fragment fallback
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-3)
  // Catches: premature tag termination on '>' inside quoted attributes corrupting markup or missing author <base href>, injection inside raw-text/template subtrees, or UTF-8 BOM placed after injected <base>
  it('handles quoted ">" attributes, unquoted attributes, CDATA/PI/nested templates, and UTF-8 BOM fragment fallback (MF-3)', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const base = 'sulla-files-preview://tok-mf3/research-hub/index.html?v=1#sec';
    const expectedTag = '<base href="sulla-files-preview://tok-mf3/research-hub/index.html">';

    // 1. Double- and single-quoted '>' inside <head> and <meta> attributes never terminate tag scanning early.
    const doubleQuotedHead = '<!doctype html><html><head data-x="a>b"><link rel="stylesheet" href="styles.css"></head><body>Hi</body></html>';
    expect(api._test.injectDocument(doubleQuotedHead, false, base)).toBe(
      `<!doctype html><html><head data-x="a>b">${ expectedTag }<link rel="stylesheet" href="styles.css"></head><body>Hi</body></html>`,
    );

    const singleQuotedMeta = '<!doctype html><html><head data-y=\'1>0\'><meta content=\'1>0\' name=\'cmp\'><link rel="stylesheet" href="styles.css"></head><body>Hi</body></html>';
    expect(api._test.injectDocument(singleQuotedMeta, false, base)).toBe(
      `<!doctype html><html><head data-y='1>0'>${ expectedTag }<meta content='1>0' name='cmp'><link rel="stylesheet" href="styles.css"></head><body>Hi</body></html>`,
    );

    // 2. Existing <base> with '>' inside double- or single-quoted attributes before href is still detected (no duplicate <base>).
    const baseWithQuotedGt = '<!doctype html><html><head><meta content=\'1>0\'><base data-x="a>b" href="https://author.example/"></head><body>Hi</body></html>';
    expect(api._test.injectDocument(baseWithQuotedGt, false, base)).toBe(baseWithQuotedGt);

    const baseWithSingleQuotedGt = '<!doctype html><html><head><base data-y=\'a>b\' href=\'https://author.example/\'></head><body>Hi</body></html>';
    expect(api._test.injectDocument(baseWithSingleQuotedGt, false, base)).toBe(baseWithSingleQuotedGt);

    // A <base> with quoted '>' and NO href attribute still receives injected <base href>.
    const baseNoHrefQuotedGt = '<!doctype html><html><head><base data-x="a>b" target="_blank"></head><body>Hi</body></html>';
    expect(api._test.injectDocument(baseNoHrefQuotedGt, false, base)).toBe(
      `<!doctype html><html><head>${ expectedTag }<base data-x="a>b" target="_blank"></head><body>Hi</body></html>`,
    );

    // 3. Unquoted attributes, comments, CDATA, processing instructions, and nested <template> with quoted '>' are preserved untouched.
    const complexDoc = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<?pi-ignore <head><base href="https://fake-pi.example/">?>',
      '<!-- <head data-x="a>b"><base href="https://fake-comment.example/"></head> -->',
      '<![CDATA[<head><base href="https://fake-cdata.example/"></head>]]>',
      '<!doctype html>',
      '<html lang=en data-mode=preview>',
      '<head data-env=prod data-expr="x>y">',
      '<meta name=viewport content=\'width=device-width,1>0\'>',
      '<template data-t="a>b">',
      '<template data-inner=\'c>d\'><base href="https://fake-nested-tpl.example/"></template>',
      '<script>const x = "</template><base href=\\"https://fake-tpl-script.example/\\">";</script>',
      '</template>',
      '<link rel=stylesheet href=styles.css>',
      '</head>',
      '<body><p>OK</p></body>',
      '</html>',
    ].join('');
    const outComplex = api._test.injectDocument(complexDoc, false, base);
    const headCloseMarker = '<head data-env=prod data-expr="x>y">';
    expect(outComplex).toContain(`${ headCloseMarker }${ expectedTag }<meta name=viewport content='width=device-width,1>0'>`);
    expect(outComplex).toContain('<![CDATA[<head><base href="https://fake-cdata.example/"></head>]]>');
    expect(outComplex).toContain('<?pi-ignore <head><base href="https://fake-pi.example/">?>');
    expect(outComplex).toContain('<template data-t="a>b"><template data-inner=\'c>d\'><base href="https://fake-nested-tpl.example/"></template>');
    expect(outComplex.split(expectedTag)).toHaveLength(2);

    // Unquoted href on existing <base> is also recognized.
    const unquotedBaseHref = '<html><head><base target=_blank href=https://author.example/></head><body>Hi</body></html>';
    expect(api._test.injectDocument(unquotedBaseHref, false, base)).toBe(unquotedBaseHref);

    // 4. Leading UTF-8 BOM (\uFEFF) stays at index 0 for BOM-only, BOM + plain fragment (run=false and run=true), and BOM + <!DOCTYPE>.
    expect(api._test.injectDocument('\uFEFF', false, base)).toBe(`\uFEFF${ expectedTag }`);
    expect(api._test.injectDocument('\uFEFF<p>Plain fragment</p>', false, base)).toBe(
      `\uFEFF${ expectedTag }<p>Plain fragment</p>`,
    );
    const bomRunFragment = api._test.injectDocument('\uFEFF<p>Plain fragment</p>', true, base);
    expect(bomRunFragment.startsWith(`\uFEFF${ expectedTag }<script>`)).toBe(true);
    expect(bomRunFragment.endsWith('<p>Plain fragment</p>')).toBe(true);
    expect(api._test.injectDocument('\uFEFF<!DOCTYPE html><p>Standards</p>', false, base)).toBe(
      `\uFEFF<!DOCTYPE html>${ expectedTag }<p>Standards</p>`,
    );
  });

  // Story: In unsaved run=true previews with <base> injected, clicking #hash links scrolls in-frame instead of navigating to the base URL while external http(s) and relative links route through sulla-files-nav
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-3)
  // Catches: broken #anchor clicks navigating iframe away when <base href> is present, or broken ^https?:// regex escaping failing to classify external links
  it('scrolls #hash anchors in-frame when <base> is injected and routes external/relative links correctly', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const htmlWithBase = api._test.injectDocument(
      '<!doctype html><html><head></head><body><a href="#sec-2">Jump</a></body></html>',
      true,
      'sulla-files-preview://tok-nav/index.html',
    );
    const scriptStart = htmlWithBase.indexOf('<script>') + '<script>'.length;
    const scriptEnd = htmlWithBase.indexOf('</script>');
    const scriptBody = htmlWithBase.slice(scriptStart, scriptEnd);

    const posted: unknown[] = [];
    const scrollIntoView = vi.fn();
    const scrollTo = vi.fn();
    let clickHandler: ((event: any) => void) | undefined;

    const elementsById: Record<string, { scrollIntoView: ReturnType<typeof vi.fn> }> = {
      'sec-2':     { scrollIntoView },
      'my section': { scrollIntoView },
    };
    const fakeDocument = {
      addEventListener: (_type: string, fn: (event: any) => void) => { clickHandler = fn },
      getElementById:   (id: string) => elementsById[id] ?? null,
      getElementsByName: (name: string) => (name === 'named-anchor' ? [{ scrollIntoView }] : []),
    };
    const fakeWindow = { scrollTo };
    const fakeParent = { postMessage: (msg: unknown) => posted.push(msg) };

    new Function('document', 'window', 'parent', scriptBody)(fakeDocument, fakeWindow, fakeParent);
    expect(clickHandler).toBeTypeOf('function');

    const dispatchClick = (href: string) => {
      const preventDefault = vi.fn();
      clickHandler!({
        target: { closest: () => ({ getAttribute: () => href }) },
        preventDefault,
      });
      return preventDefault.mock.calls.length;
    };

    // #hash links prevent default and scroll in-frame without emitting sulla-files-nav.
    expect(dispatchClick('#sec-2')).toBe(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(posted).toHaveLength(0);

    expect(dispatchClick('#my%20section')).toBe(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(2);

    expect(dispatchClick('#named-anchor')).toBe(1);
    expect(scrollIntoView).toHaveBeenCalledTimes(3);

    expect(dispatchClick('#')).toBe(1);
    expect(dispatchClick('#top')).toBe(1);
    expect(scrollTo).toHaveBeenCalledTimes(2);
    expect(posted).toHaveLength(0);

    // External http(s) links classify as kind: 'external' (verifying ^https?:// regex escaping).
    expect(dispatchClick('https://example.com/report')).toBe(1);
    expect(posted.at(-1)).toEqual({ type: 'sulla-files-nav', kind: 'external', href: 'https://example.com/report' });

    // Relative file links classify as kind: 'relative'.
    expect(dispatchClick('sub/detail.html')).toBe(1);
    expect(posted.at(-1)).toEqual({ type: 'sulla-files-nav', kind: 'relative', href: 'sub/detail.html' });

    // mailto: and protocol-relative // links pass through untouched.
    const countBefore = posted.length;
    expect(dispatchClick('mailto:ops@example.com')).toBe(0);
    expect(dispatchClick('//cdn.example.com/lib.js')).toBe(0);
    expect(posted).toHaveLength(countBefore);
  });
});

describe('SullaHtmlBuilder.mount · Edit-mode <base>, no-op gating, save hygiene & mode parity (EG-1..EG-4)', () => {
  // Story: Toggling Editing ON injects normalized <base href> with sandbox="allow-same-origin" only, supports previewUrl fallback, re-renders on token rotation, clears revoked tokens, and avoids redundant reloads
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-2, EG-4)
  // Catches: missing <base href> on edit toggle, allow-scripts + allow-same-origin coexisting, stale token surviving revocation, or redundant iframe reloads on no-op prop updates
  it('injects <base href> in edit mode, enforces sandbox security, gates no-op renders, and clears revoked assetBaseUrl', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const onFrameRender = vi.fn();
    const docHtml = '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Hub</h1></body></html>';

    // Omit assetBaseUrl initially to verify normalized previewUrl fallback.
    const builder = api.mount(host, {
      source:        docHtml,
      savedSource:   docHtml,
      previewUrl:    'sulla-files-preview://tok-1/research-hub/index.html?_r=1#hero',
      canRunScripts: true,
      readOnly:      false,
      onFrameRender,
    });
    mountedBuilders.push({ host, builder });

    const frame = host.querySelector('iframe')!;
    const editTog = host.querySelector<HTMLButtonElement>('#editTog')!;

    // Editing OFF: uses saved previewUrl with scripts sandboxed and NEVER allow-same-origin.
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-1/research-hub/index.html?_r=1#hero');
    expect(frame.getAttribute('srcdoc')).toBeNull();
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');

    // Changing assetBaseUrl while Editing OFF (useSavedUrl=true) must NOT reload frame.src.
    onFrameRender.mockClear();
    builder.setAssetBaseUrl('sulla-files-preview://tok-explicit-1/research-hub/index.html');
    expect(onFrameRender).not.toHaveBeenCalled();
    builder.syncPreview(docHtml, docHtml, 'sulla-files-preview://tok-1/research-hub/index.html?_r=1#hero', {
      assetBaseUrl: 'sulla-files-preview://tok-explicit-2/research-hub/index.html',
    });
    expect(onFrameRender).not.toHaveBeenCalled();

    // Flip Editing ON: switches to srcdoc with <base href> and strict sandbox="allow-same-origin" only.
    editTog.click();
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-explicit-2/research-hub/index.html">');

    // Token rotation while Editing ON (clean) re-renders srcdoc with new token.
    onFrameRender.mockClear();
    builder.setAssetBaseUrl('sulla-files-preview://tok-2/research-hub/index.html');
    expect(onFrameRender).toHaveBeenCalledTimes(1);
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-2/research-hub/index.html">');

    // Token rotation while Editing ON (dirty: src !== savedSource) also re-renders srcdoc with new token.
    const dirtyHtml = docHtml.replace('<h1>Hub</h1>', '<h1>Dirty Hub</h1>');
    builder.syncPreview(dirtyHtml, docHtml, 'sulla-files-preview://tok-3/research-hub/index.html', {
      assetBaseUrl: 'sulla-files-preview://tok-3/research-hub/index.html',
    });
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-3/research-hub/index.html">');
    expect(frame.getAttribute('srcdoc')).toContain('<h1>Dirty Hub</h1>');

    // Query/hash-only previewUrl change while in srcdoc mode does NOT reload frame.srcdoc.
    onFrameRender.mockClear();
    builder.setPreviewUrl('sulla-files-preview://tok-3/research-hub/index.html?_r=9#footer');
    expect(onFrameRender).not.toHaveBeenCalled();

    // Revoking/clearing assetBaseUrl + previewUrl clears stale <base> token completely.
    builder.syncPreview(dirtyHtml, docHtml, '', { assetBaseUrl: '' });
    expect(frame.getAttribute('srcdoc')).not.toContain('tok-3');
    expect(frame.getAttribute('srcdoc')).not.toContain('<base');

    // Fallback to previewUrl when explicit assetBaseUrl is empty.
    builder.syncPreview(docHtml, docHtml, 'sulla-files-preview://tok-fallback/sub/My%20Page.html?x=1#s');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-fallback/sub/My%20Page.html">');

    // Flip Editing OFF: restores sandboxed previewUrl without allow-same-origin.
    editTog.click();
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-fallback/sub/My%20Page.html?x=1#s');
    expect(frame.getAttribute('srcdoc')).toBeNull();
    expect(frame.getAttribute('sandbox')).toContain('allow-scripts');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');
  });

  // Story: Inline visual edits and Source view produce zero <base href="sulla-files-preview://..."> leakage while keyOf/elOf/locate target the exact intended element
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-3)
  // Catches: runtime <base href> leaking into saved HTML or Source view, or off-by-one element mapping corrupting the wrong element when <base> is injected
  it('maps inline visual edits accurately with <base> injected and never leaks <base> into onChange or Source view', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const changes: string[] = [];
    const originalHtml = [
      '<!doctype html>',
      '<html>',
      '<head><link rel="stylesheet" href="styles.css"></head>',
      '<body>',
      '<section><h1>Research Hub</h1><p>First paragraph</p><p>Second paragraph</p></section>',
      '</body>',
      '</html>',
    ].join('\n');

    const builder = api.mount(host, {
      source:       originalHtml,
      savedSource:  originalHtml,
      previewUrl:   'sulla-files-preview://tok-edit/research-hub/index.html',
      assetBaseUrl: 'sulla-files-preview://tok-edit/research-hub/index.html',
      readOnly:     false,
      onChange:     (value: string) => changes.push(value),
    });
    mountedBuilders.push({ host, builder });

    // Enter Edit mode -> srcdoc gets runtime <base href>.
    host.querySelector<HTMLButtonElement>('#editTog')!.click();
    const frame = host.querySelector('iframe')!;
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-edit/research-hub/index.html">');

    // Hydrate jsdom iframe contentDocument from srcdoc and trigger load so SullaHtmlBuilder binds visual edit handlers.
    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.getAttribute('srcdoc')!);
    doc.close();
    frame.dispatchEvent(new Event('load'));

    expect(doc.head.querySelector('base')?.getAttribute('href')).toBe('sulla-files-preview://tok-edit/research-hub/index.html');

    // Click the SECOND <p> to enter inline editing, edit its text, and blur to commit.
    const paragraphs = doc.querySelectorAll('p');
    expect(paragraphs).toHaveLength(2);
    paragraphs[1].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    expect(paragraphs[1].contentEditable).toBe('true');

    paragraphs[1].innerHTML = 'Updated second paragraph';
    paragraphs[1].dispatchEvent(new FocusEvent('blur'));

    expect(changes).toHaveLength(1);
    const saved = changes[0];
    expect(saved).toContain('<h1>Research Hub</h1>');
    expect(saved).toContain('<p>First paragraph</p>');
    expect(saved).toContain('<p>Updated second paragraph</p>');
    expect(saved).not.toContain('sulla-files-preview://');
    expect(saved).not.toContain('<base');

    // Opening Source view shows clean edited source with zero <base> leakage.
    host.querySelector<HTMLButtonElement>('#bSource')!.click();
    const textarea = host.querySelector<HTMLTextAreaElement>('#ta');
    expect(textarea?.value).toBe(saved);
    expect(textarea?.value).not.toContain('<base');
  });

  // Story: Strict-CSP / Cloud mode (canRunScripts: false, styleMode: 'cssom') keeps sandbox="allow-same-origin", injects <base href>, and applies CSSOM styles without regression
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-4)
  // Catches: Cloud/strict-CSP preview dropping CSSOM style re-application or enabling allow-scripts when canRunScripts is false
  it('preserves canRunScripts: false and styleMode: cssom behavior alongside <base href> injection', () => {
    const api = (globalThis as any).SullaHtmlBuilder;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const styledHtml = '<!doctype html><html><head><style>.card { color: red; }</style></head><body><div class="card" style="padding: 12px">Cloud Card</div></body></html>';

    const builder = api.mount(host, {
      source:        styledHtml,
      savedSource:   styledHtml,
      assetBaseUrl:  'https://vault.example/doc/index.html?v=1',
      canRunScripts: false,
      styleMode:     'cssom',
      readOnly:      false,
    });
    mountedBuilders.push({ host, builder });

    const frame = host.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="https://vault.example/doc/index.html">');

    const doc = frame.contentDocument!;
    doc.open();
    doc.write(frame.getAttribute('srcdoc')!);
    doc.close();

    // Provide a synthetic CSSStyleSheet + adoptedStyleSheets on the iframe document to verify applyCssomStyles runs on load.
    const replacedRules: string[] = [];
    class FakeCssStyleSheet {
      replaceSync(css: string) { replacedRules.push(css); }
    }
    const adopted: unknown[] = [];
    Object.defineProperty(doc.defaultView!, 'CSSStyleSheet', { value: FakeCssStyleSheet, configurable: true });
    Object.defineProperty(doc, 'adoptedStyleSheets', {
      configurable: true,
      get:          () => adopted,
      set:          (sheets: unknown[]) => { adopted.splice(0, adopted.length, ...sheets); },
    });

    frame.dispatchEvent(new Event('load'));
    expect(replacedRules).toEqual(['.card { color: red; }']);
    expect(adopted).toHaveLength(1);

    // Toggling Editing ON preserves allow-same-origin and <base href>.
    host.querySelector<HTMLButtonElement>('#editTog')!.click();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="https://vault.example/doc/index.html">');
  });
});

describe('HtmlEditingArea.vue · assetBaseUrl propagation, revocation, omission & hydrateOnly (EG-2)', () => {
  // Story: HtmlEditingArea propagates assetBaseUrl updates, clears revoked tokens, omits assetBaseUrl when never supplied, and preserves hydrateOnly during lazy hydration
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-2)
  // Catches: HtmlEditingArea dropping assetBaseUrl updates, failing to clear revoked tokens, breaking previewUrl fallback when prop omitted, or defeating hydrateOnly lazy hydration
  it('propagates and clears assetBaseUrl while omitting the option when unset and preserving hydrateOnly', async() => {
    const syncPreview = vi.fn();
    const realMount = (globalThis as any).SullaHtmlBuilder.mount;
    const mountSpy = vi.spyOn((globalThis as any).SullaHtmlBuilder, 'mount').mockImplementation((...args: any[]) => {
      const [host, opts] = args as [HTMLElement, Record<string, unknown>];
      const real = realMount(host, opts);
      return {
        ...real,
        syncPreview,
      };
    });

    // 1. When assetBaseUrl is never supplied, syncPreview omits assetBaseUrl (preserving previewUrl fallback & 3-arg signature).
    const omittedWrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:   '',
        savedSource:  '',
        previewUrl:   'sulla-files-preview://tok-omit/index.html',
        sourceLoaded: false,
        readOnly:     false,
      },
    });
    mountedWrappers.push(omittedWrapper);
    await nextTick();
    expect(mountSpy).toHaveBeenCalledTimes(1);
    expect((mountSpy.mock.calls[0][1] as Record<string, unknown> | undefined)?.assetBaseUrl).toBeUndefined();

    // Lazy hydration with unset assetBaseUrl passes only { hydrateOnly: true }.
    await omittedWrapper.setProps({
      modelValue:   '<h1>Loaded</h1>',
      savedSource:  '<h1>Loaded</h1>',
      sourceLoaded: true,
    });
    await nextTick();
    expect(syncPreview).toHaveBeenLastCalledWith(
      '<h1>Loaded</h1>',
      '<h1>Loaded</h1>',
      'sulla-files-preview://tok-omit/index.html',
      { hydrateOnly: true },
    );

    // 2. When assetBaseUrl is supplied, updates propagate, lazy hydration preserves hydrateOnly, and clearing back to undefined sends { assetBaseUrl: '' }.
    syncPreview.mockClear();
    const explicitWrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:   '',
        savedSource:  '',
        previewUrl:   'sulla-files-preview://tok-1/index.html',
        assetBaseUrl: 'sulla-files-preview://tok-1/index.html',
        sourceLoaded: false,
        readOnly:     false,
      },
    });
    mountedWrappers.push(explicitWrapper);
    await nextTick();

    // Lazy hydration with unchanged assetBaseUrl keeps hydrateOnly: true.
    await explicitWrapper.setProps({
      modelValue:   '<h1>Hydrated</h1>',
      savedSource:  '<h1>Hydrated</h1>',
      sourceLoaded: true,
    });
    await nextTick();
    expect(syncPreview).toHaveBeenLastCalledWith(
      '<h1>Hydrated</h1>',
      '<h1>Hydrated</h1>',
      'sulla-files-preview://tok-1/index.html',
      { hydrateOnly: true, assetBaseUrl: 'sulla-files-preview://tok-1/index.html' },
    );

    // Rotating assetBaseUrl sends new token.
    await explicitWrapper.setProps({
      previewUrl:   'sulla-files-preview://tok-2/index.html',
      assetBaseUrl: 'sulla-files-preview://tok-2/index.html',
    });
    await nextTick();
    expect(syncPreview).toHaveBeenLastCalledWith(
      '<h1>Hydrated</h1>',
      '<h1>Hydrated</h1>',
      'sulla-files-preview://tok-2/index.html',
      { assetBaseUrl: 'sulla-files-preview://tok-2/index.html' },
    );

    // Revoking/clearing assetBaseUrl back to undefined still explicitly passes { assetBaseUrl: '' } so stale token is cleared.
    await explicitWrapper.setProps({
      previewUrl:   '',
      assetBaseUrl: undefined,
    });
    await nextTick();
    expect(syncPreview).toHaveBeenLastCalledWith(
      '<h1>Hydrated</h1>',
      '<h1>Hydrated</h1>',
      '',
      { assetBaseUrl: '' },
    );
  });

  // Story: Coalesced sandboxFlags changes alongside previewUrl or assetBaseUrl (both with syncPreview and on the fallback path without syncPreview) always re-render with updated iframe sandbox flags, while Editing ON enforces sandbox="allow-same-origin" only
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-2, EG-4)
  // Catches: dropped iframe re-renders leaving stale sandbox flags when sandboxFlags updates in the same Vue flush as assetBaseUrl/previewUrl, or Editing ON inheriting allow-scripts
  it('never drops coalesced sandboxFlags forceRender with syncPreview or on the fallback path without syncPreview (MF-1)', async() => {
    const docHtml = '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>Sandbox Parity</h1></body></html>';

    // 1. Coalesced syncPreview path: sandboxFlags + assetBaseUrl change in the same flush while Editing OFF (savedUrl mode).
    const coalescedWrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:   docHtml,
        savedSource:  docHtml,
        previewUrl:   'sulla-files-preview://tok-sb-1/index.html',
        assetBaseUrl: 'sulla-files-preview://tok-sb-1/index.html',
        sandboxFlags: 'allow-scripts allow-forms',
        sourceLoaded: true,
        readOnly:     false,
      },
    });
    mountedWrappers.push(coalescedWrapper);
    await nextTick();

    const frame = coalescedWrapper.element.querySelector('iframe')!;
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    // Without forceRender, changing only sandboxFlags + assetBaseUrl in savedUrl mode would hit the no-op guard and leave stale sandbox flags.
    await coalescedWrapper.setProps({
      sandboxFlags: 'allow-scripts allow-forms allow-modals',
      assetBaseUrl: 'sulla-files-preview://tok-sb-2/index.html',
    });
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');

    // Coalesced sandboxFlags + previewUrl change in the same flush updates both sandbox and src immediately.
    await coalescedWrapper.setProps({
      sandboxFlags: 'allow-scripts allow-popups',
      previewUrl:   'sulla-files-preview://tok-sb-3/index.html',
      assetBaseUrl: 'sulla-files-preview://tok-sb-3/index.html',
    });
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-popups');
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-sb-3/index.html');

    // Flip Editing ON: ALWAYS enforces sandbox="allow-same-origin" only, even when sandboxFlags + assetBaseUrl change together in the same batch.
    (coalescedWrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-sb-3/index.html">');

    await coalescedWrapper.setProps({
      sandboxFlags: 'allow-scripts allow-forms allow-modals',
      assetBaseUrl: 'sulla-files-preview://tok-sb-4/index.html',
    });
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-sb-4/index.html">');

    // Flip Editing OFF: restores the latest sandboxFlags without allow-same-origin.
    (coalescedWrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');
    expect(frame.getAttribute('sandbox')).not.toContain('allow-same-origin');

    // 2. Fallback path without syncPreview: setSandboxFlags receives shouldRender=true and updates iframe sandbox immediately.
    const realMount = (globalThis as any).SullaHtmlBuilder.mount;
    vi.spyOn((globalThis as any).SullaHtmlBuilder, 'mount').mockImplementation((...args: any[]) => {
      const [host, opts] = args as [HTMLElement, Record<string, unknown>];
      const real = realMount(host, opts);
      return {
        ...real,
        syncPreview: undefined,
      };
    });

    const fallbackWrapper = mount(HtmlEditingArea, {
      props: {
        modelValue:   docHtml,
        savedSource:  docHtml,
        previewUrl:   'sulla-files-preview://tok-fb-1/index.html',
        assetBaseUrl: 'sulla-files-preview://tok-fb-1/index.html',
        sandboxFlags: 'allow-scripts allow-forms',
        sourceLoaded: true,
        readOnly:     false,
      },
    });
    mountedWrappers.push(fallbackWrapper);
    await nextTick();

    const fallbackFrame = fallbackWrapper.element.querySelector('iframe')!;
    expect(fallbackFrame.getAttribute('sandbox')).toBe('allow-scripts allow-forms');

    await fallbackWrapper.setProps({
      sandboxFlags: 'allow-scripts allow-forms allow-modals',
      assetBaseUrl: 'sulla-files-preview://tok-fb-2/index.html',
    });
    await nextTick();
    expect(fallbackFrame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');

    await fallbackWrapper.setProps({
      sandboxFlags: 'allow-scripts allow-popups',
      previewUrl:   'sulla-files-preview://tok-fb-3/index.html',
      assetBaseUrl: 'sulla-files-preview://tok-fb-3/index.html',
    });
    await nextTick();
    expect(fallbackFrame.getAttribute('sandbox')).toBe('allow-scripts allow-popups');
    expect(fallbackFrame.getAttribute('src')).toBe('sulla-files-preview://tok-fb-3/index.html');

    // Editing ON on fallback path still strictly enforces sandbox="allow-same-origin" only with latest <base href>.
    (fallbackWrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await nextTick();
    expect(fallbackFrame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(fallbackFrame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-fb-3/index.html">');
  });
});

describe('DocumentEditorShell.vue · End-to-end HTML Edit styling, async tokens, file switch & Files App (EG-1..EG-4)', () => {
  // Story: Opening a regular HTML file (with spaces/nested path), flipping Editing ON, rotating tokens, switching files, and saving preserves <base href> without leaking stale tokens or <base> into saved source
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-2, EG-3, EG-4)
  // Catches: DocumentEditorShell omitting :asset-base-url, stale File A token leaking into File B, token rotation not updating edit srcdoc, or <base> leaking into Cmd+S saved HTML
  it('propagates async/rotated assetBaseUrl in Edit mode, prevents cross-file token leakage, and saves clean HTML', async() => {
    let grantSeq = 0;
    const revoked: string[] = [];
    const fileBPreviewGate = deferred<{ token: string; url: string }>();

    const dataSource = makeDataSource({
      openHtmlPreview: vi.fn((_colId: string, fileId: string) => {
        if (fileId === 'file_folder_b') return fileBPreviewGate.promise;
        grantSeq += 1;
        return Promise.resolve({
          token: `tok-a-${ grantSeq }`,
          url:   `sulla-files-preview://tok-a-${ grantSeq }/Research%20Hub/index.html?v=${ grantSeq }#top`,
        });
      }),
      revokeHtmlPreview: vi.fn(async(token: string) => { revoked.push(token) }),
      preview:           vi.fn(async(fileId: string) => ({
        data: new TextEncoder().encode(
          fileId === 'file_folder_b'
            ? '<!doctype html><html><head><link rel="stylesheet" href="b.css"></head><body><h1>File B</h1></body></html>'
            : '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>File A</h1><img src="assets/logo.png" alt="Logo"></body></html>',
        ),
        mime: 'text/html',
      } as any)),
    });

    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource,
        item:         makeItem({ id: 'file_folder_a', path: 'Projects/Research Hub/index.html' }),
        collectionId: 'col_1',
        reloadKey:    1,
      },
      global: { stubs: { ShareSheet: true } },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    const frame = wrapper.element.querySelector('iframe')!;
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-a-1/Research%20Hub/index.html?v=1#top');

    // Flip Editing ON -> lazy loads HTML source and injects stripped <base href> preserving %20 encoding.
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await flushPromises();
    await nextTick();

    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-a-1/Research%20Hub/index.html">');
    expect(frame.getAttribute('srcdoc')).toContain('<link rel="stylesheet" href="styles.css">');
    expect(frame.getAttribute('srcdoc')).toContain('<img src="assets/logo.png" alt="Logo">');

    // Token rotation while Editing is ON updates srcdoc to tok-a-2 and revokes tok-a-1.
    await wrapper.setProps({ reloadKey: 2 });
    await flushPromises();
    await nextTick();
    expect(revoked).toContain('tok-a-1');
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-a-2/Research%20Hub/index.html">');

    // Save edited HTML via Cmd+S -> saved source contains edit and ZERO <base> or sulla-files-preview:// leakage.
    const editedHtml = '<!doctype html><html><head><link rel="stylesheet" href="styles.css"></head><body><h1>File A Edited</h1><img src="assets/logo.png" alt="Logo"></body></html>';
    wrapper.findComponent(HtmlEditingArea).vm.$emit('update:modelValue', editedHtml);
    await nextTick();
    await wrapper.trigger('keydown', { key: 's', metaKey: true });
    await flushPromises();

    expect(dataSource.saveContent).toHaveBeenCalledWith(expect.objectContaining({
      fileId:  'file_folder_a',
      content: editedHtml,
    }));
    const savedArg = (dataSource.saveContent as ReturnType<typeof vi.fn>).mock.calls[0][0].content as string;
    expect(savedArg).not.toContain('<base');
    expect(savedArg).not.toContain('sulla-files-preview://');

    // Switch to File B in a different folder: tok-a-2 is revoked immediately; File B's pending grant never inherits tok-a-2.
    await wrapper.setProps({
      item: makeItem({ id: 'file_folder_b', path: 'Projects/FolderB/page.html' }),
    });
    await flushPromises();
    await nextTick();
    expect(revoked).toContain('tok-a-2');

    // Resolve File B's async preview grant -> enter Edit mode -> srcdoc uses ONLY tok-b, never tok-a-2.
    fileBPreviewGate.resolve({ token: 'tok-b', url: 'sulla-files-preview://tok-b/page.html?tab=2#main' });
    await flushPromises();
    await nextTick();

    const frameB = wrapper.element.querySelector('iframe')!;
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await flushPromises();
    await nextTick();

    expect(frameB.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frameB.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-b/page.html">');
    expect(frameB.getAttribute('srcdoc')).not.toContain('tok-a-2');
  });

  // Story: Approved Files App HTML pages inject stripped <base href> and switch to sandbox="allow-same-origin" when Editing is toggled ON, and restore Files App sandbox flags when Editing is toggled OFF
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1, EG-4)
  // Catches: Files App pages missing <base href> in Edit mode or retaining allow-scripts alongside allow-same-origin while Editing is ON
  it('injects <base href> in Edit mode for Files Apps and preserves strict sandbox parity across Edit ON/OFF', async() => {
    ipcInvoke.mockImplementation(async(channel?: string) => {
      if (channel === 'files-app:inspect') {
        return {
          ok:   true,
          data: {
            hasManifest:    true,
            valid:          true,
            collectionId:   'col_1',
            rootFolder:     'Projects/goal-journal',
            requestedPage:  'index.html',
            pageAllowed:    true,
            grantStatus:    'granted',
            manifestSha256: 'a'.repeat(64),
            agentAvailable: true,
            manifest:       { version: 1, name: 'Goal Journal', entry: 'index.html', pages: [], allowedPages: ['index.html'] },
          },
        };
      }
      if (channel === 'files-app:open-session') {
        return {
          ok:   true,
          data: {
            sessionId:      'sess_app_1',
            grantId:        'grant_1',
            collectionId:   'col_1',
            rootFolder:     'Projects/goal-journal',
            activePage:     'index.html',
            resolvedFileId: 'file_app_1',
            previewUrl:     'sulla-files-preview://tok-files-app/index.html?day=1#top',
            nonce:          'b'.repeat(64),
            manifest:       { version: 1, name: 'Goal Journal', entry: 'index.html', pages: [], allowedPages: ['index.html'] },
            manifestSha256: 'a'.repeat(64),
            allowedPages:   ['index.html'],
          },
        };
      }
      if (channel === 'files-app:close-session') {
        return { ok: true, data: { closed: true } };
      }
      return { ok: true, data: {} };
    });

    const dataSource = makeDataSource();
    const wrapper = mount(DocumentEditorShell, {
      props: {
        dataSource,
        item:         makeItem({ id: 'file_app_1', path: 'Projects/goal-journal/index.html' }),
        collectionId: 'col_1',
      },
      global: { stubs: { ShareSheet: true } },
    });
    mountedWrappers.push(wrapper);
    await flushPromises();
    await nextTick();

    const frame = wrapper.element.querySelector('iframe')!;
    // Editing OFF: Files App runs with allow-scripts allow-forms allow-modals (NEVER allow-same-origin).
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-files-app/index.html?day=1#top');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');

    // Editing ON: switches to sandbox="allow-same-origin" ONLY and injects stripped <base href>.
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await flushPromises();
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-same-origin');
    expect(frame.getAttribute('src')).toBeNull();
    expect(frame.getAttribute('srcdoc')).toContain('<base href="sulla-files-preview://tok-files-app/index.html">');

    // Editing OFF again: restores Files App sandbox without allow-same-origin.
    (wrapper.element.querySelector('#editTog') as HTMLButtonElement)!.click();
    await flushPromises();
    await nextTick();
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-forms allow-modals');
    expect(frame.getAttribute('src')).toBe('sulla-files-preview://tok-files-app/index.html?day=1#top');
  });
});
