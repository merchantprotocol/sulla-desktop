// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { FilesPreviewTokenRegistry } from '@pkg/main/FilesPreviewTokenRegistry';
import { SullaFilesIpcPreviewService } from '@pkg/main/SullaFilesIpcPreviewService';
import type { FilesAppSessionRecord } from '@pkg/main/filesApp/FilesAppSessionRegistry';
import type { FilesAppManifest } from '@pkg/shared/filesAppBridge';

function makeManifest(): FilesAppManifest {
  return {
    version:      1,
    name:         'Goal Journal',
    description:  'Morning report and check-in funnel',
    entry:        'morning-report.html',
    pages:        ['checkin.html'],
    allowedPages: ['morning-report.html', 'checkin.html'],
    files:        {
      enabled:      true,
      read:         ['.json'],
      write:        ['.json'],
      maxFileBytes: 1024 * 1024,
    },
    chat: {
      enabled:           true,
      agentId:           'goal-coach',
      allowedThreadKeys: ['morning-report', 'checkin'],
      maxTurnsPerMinute: 6,
      maxMessageBytes:   32 * 1024,
    },
  };
}

function makeSession(token: string, activePage = 'morning-report.html'): FilesAppSessionRecord {
  return {
    sessionId:          'sess_preview_1',
    ownerWebContentsId: 101,
    authorityId:        'acct_alpha',
    scopeId:            'scope_goal_journal',
    collectionId:       'col_home',
    rootFolder:         'Projects/goal-journal',
    manifestSha256:     'a'.repeat(64),
    manifest:           makeManifest(),
    activePage,
    resolvedFileId:     'file_morning',
    previewToken:       token,
    nonce:              'c'.repeat(64),
    createdAt:          1_765_100_000_000,
  };
}

function makePreviewHarness(sessionMap = new Map<string, FilesAppSessionRecord>()) {
  let handler: ((request: Request) => Promise<Response>) | undefined;
  const protocol = {
    isProtocolHandled: () => false,
    handle:            (_scheme: string, callback: typeof handler) => { handler = callback; },
  };
  const files = [
    { id: 'f_morning', path: 'Projects/goal-journal/morning-report.html' },
    { id: 'f_checkin', path: 'Projects/goal-journal/checkin.html' },
    { id: 'f_spaced', path: 'Projects/goal-journal/My Report.html' },
    { id: 'f_commented', path: 'Projects/goal-journal/commented-head.html' },
    { id: 'f_css', path: 'Projects/goal-journal/style.css' },
    { id: 'f_js', path: 'Projects/goal-journal/app.js' },
    { id: 'f_font', path: 'Projects/goal-journal/assets/inter.woff2' },
    { id: 'f_png', path: 'Projects/goal-journal/assets/logo.png' },
    { id: 'f_htm', path: 'Projects/goal-journal/legacy.htm' },
  ];
  const contents: Record<string, string> = {
    f_morning:   '<!doctype html><html><head><title>Morning</title></head><body><h1>Morning</h1></body></html>',
    f_checkin:   '<!doctype html><html><head><title>Check-In</title></head><body><h1>Check-In</h1></body></html>',
    f_spaced:    '<!doctype html><html><body><h1>No Head</h1></body></html>',
    f_commented: '<!doctype html><!-- <head><title>Fake</title> --><html><head data-real="1"><title>Real</title></head><body><h1>Real</h1></body></html>',
    f_css:       'body { color: #111; }',
    f_js:        'console.log("app");',
    f_font:      'wOF2-synthetic-font',
    f_png:       'PNG-synthetic-image',
    f_htm:       '<!doctype html><html><head></head><body>Legacy</body></html>',
  };
  const api = {
    listingRequest: vi.fn(async () => new Response(JSON.stringify(files), { status: 200 })),
    client:         {
      stream: vi.fn(async (endpoint: string) => {
        const match = /^\/v1\/files\/([^/?]+)\/preview/.exec(endpoint);
        const id = match ? decodeURIComponent(match[1]) : '';
        const text = contents[id];

        if (text === undefined) {
          return new Response(null, { status: 404 });
        }

        return new Response(text, { status: 200 });
      }),
    },
    json: vi.fn(),
  };
  const tokens = new FilesPreviewTokenRegistry();
  const service = new SullaFilesIpcPreviewService(
    protocol as never,
    api as never,
    tokens,
    undefined,
    undefined,
    undefined,
    { getByPreviewToken: (token) => sessionMap.get(token) ?? null },
  );

  service.initialize();

  return {
    service,
    tokens,
    api,
    fetchPreview(url: string, method = 'GET', headers?: Headers) {
      return handler!((headers ? { url, method, headers } : { url, method }) as Request);
    },
  };
}

describe('SullaFilesIpcPreviewService (Files App isolation & shim injection)', () => {
  // Story: Untrusted HTML files stay read-only with zero Files App shim or Files App connect-src 'none' CSP while receiving Epic A's per-token preview CSP
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 1 untrusted HTML invariant); Projects/sulla-desktop/START-PAGE-PILLS-BRIEF.md & ACCEPTANCE-start-page-pills.md (A9 per-token preview CSP)
  // Catches: accidentally injecting window.sullaApp or Files App connect-src 'none' CSP into ordinary read-only HTML previews, omitting per-token preview CSP, or blocking sibling HTML navigation on non-app tokens
  it('keeps non-filesApp preview tokens free of FilesAppClientShim script and Files App CSP while enforcing per-token preview CSP', async () => {
    const { tokens, fetchPreview } = makePreviewHarness();
    const plainToken = tokens.issue('col_home', 'Projects/goal-journal', 'morning-report.html');
    const plainOrigin = `sulla-files-preview://${ plainToken }`;

    expect(tokens.resolve(plainToken)?.filesApp).toBeUndefined();

    const docRes = await fetchPreview(`${ plainOrigin }/morning-report.html`);
    const docHtml = await docRes.text();
    const docCsp = docRes.headers.get('content-security-policy') ?? '';

    expect(docRes.status).toBe(200);
    expect(docCsp).toContain(`connect-src ${ plainOrigin }`);
    expect(docCsp).not.toContain("connect-src 'none'");
    expect(docHtml).not.toContain('sullaApp');
    expect(docHtml).not.toContain('sulla-app-hello');
    expect(docHtml).toContain('sulla-files-nav');

    // Sibling HTML files remain readable under plain preview tokens with the same per-token preview CSP (not Files App CSP).
    const siblingRes = await fetchPreview(`${ plainOrigin }/checkin.html`);
    const siblingCsp = siblingRes.headers.get('content-security-policy') ?? '';

    expect(siblingRes.status).toBe(200);
    expect(siblingCsp).toContain(`connect-src ${ plainOrigin }`);
    expect(siblingCsp).not.toContain("connect-src 'none'");
  });

  // Story: Files App tokens fail closed with 403 when no live session exists or when requesting a sibling HTML document
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 1 & 2 fail-closed filesApp preview)
  // Catches: serving a revoked/orphaned filesApp preview token or letting a granted page load a sibling .html document with the wrong page scope
  it('fails closed (403) for filesApp tokens without a live session and blocks sibling .html files', async () => {
    const sessionMap = new Map<string, FilesAppSessionRecord>();
    const { tokens, fetchPreview } = makePreviewHarness(sessionMap);

    // Token issued with filesApp=true but no live session registered -> 403.
    const orphanToken = tokens.issue('col_home', 'Projects/goal-journal', 'morning-report.html', true);
    const orphanRes = await fetchPreview(`sulla-files-preview://${ orphanToken }/morning-report.html`);

    expect(orphanRes.status).toBe(403);
    expect(orphanRes.headers.get('cache-control')).toBe('no-store');

    // Register live session for activePage='morning-report.html'.
    const liveToken = tokens.issue('col_home', 'Projects/goal-journal', 'morning-report.html', true);

    sessionMap.set(liveToken, makeSession(liveToken, 'morning-report.html'));

    // Requesting sibling HTML (checkin.html) under morning-report.html's token fails closed with 403.
    const siblingHtmlRes = await fetchPreview(`sulla-files-preview://${ liveToken }/checkin.html`);

    expect(siblingHtmlRes.status).toBe(403);

    // Path traversal out of rootFolder fails closed with 404.
    const traversalRes = await fetchPreview(`sulla-files-preview://${ liveToken }/../secret.json`);

    expect(traversalRes.status).toBe(404);

    // Revoking session immediately causes subsequent fetches on the same token to fail with 403.
    sessionMap.delete(liveToken);
    const afterRevoke = await fetchPreview(`sulla-files-preview://${ liveToken }/morning-report.html`);

    expect(afterRevoke.status).toBe(403);
  });

  // Story: Active Files App pages receive strict per-token CSP and the window.sullaApp bootstrap shim, while assets receive CSP without shim injection
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 CSP & shim injection)
  // Catches: missing CSP on HTML or subresources, injecting HTML shim into CSS/JS assets, or failing to inject into percent-encoded/headless HTML docs
  it('injects per-token CSP and bootstrap shim into the active Files App HTML document only, including URL-encoded headless docs', async () => {
    const sessionMap = new Map<string, FilesAppSessionRecord>();
    const { tokens, fetchPreview, service } = makePreviewHarness(sessionMap);

    const token = tokens.issue('col_home', 'Projects/goal-journal', 'morning-report.html', true);

    sessionMap.set(token, makeSession(token, 'morning-report.html'));

    expect(service.allowsCapabilityOrigin(new URL(`sulla-files-preview://${ token }/morning-report.html`))).toBe(true);
    expect(service.allowsCapabilityOrigin(new URL(`https://example.com/`))).toBe(false);

    // Active HTML document gets strict per-token CSP + bootstrap shim + navigation bridge inside <head>.
    const htmlRes = await fetchPreview(`sulla-files-preview://${ token }/morning-report.html`);
    const html = await htmlRes.text();
    const csp = htmlRes.headers.get('content-security-policy') ?? '';

    expect(htmlRes.status).toBe(200);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain('frame-ancestors app:');
    expect(csp).toContain(`sulla-files-preview://${ token }`);
    expect(html).toContain('sulla-app-hello');
    expect(html).toContain('sulla-files-nav');
    expect(html.indexOf('<head>')).toBeLessThan(html.indexOf('sulla-app-hello'));
    expect(html.indexOf('sulla-app-hello')).toBeLessThan(html.indexOf('<title>Morning</title>'));

    // Same-folder CSS and JS assets receive the per-token CSP header but NEVER the bootstrap script.
    const cssRes = await fetchPreview(`sulla-files-preview://${ token }/style.css`);
    const css = await cssRes.text();

    expect(cssRes.status).toBe(200);
    expect(cssRes.headers.get('content-security-policy')).toBe(csp);
    expect(css).toBe('body { color: #111; }');

    const jsRes = await fetchPreview(`sulla-files-preview://${ token }/app.js`);
    const js = await jsRes.text();

    expect(jsRes.status).toBe(200);
    expect(jsRes.headers.get('content-security-policy')).toBe(csp);
    expect(js).toBe('console.log("app");');

    // URL-encoded filename without <head> still receives prepended shim + CSP.
    const spacedToken = tokens.issue('col_home', 'Projects/goal-journal', 'My Report.html', true);

    sessionMap.set(spacedToken, makeSession(spacedToken, 'My Report.html'));
    const spacedRes = await fetchPreview(`sulla-files-preview://${ spacedToken }/My%20Report.html`);
    const spacedHtml = await spacedRes.text();

    expect(spacedRes.status).toBe(200);
    expect(spacedRes.headers.get('content-security-policy')).toContain(`sulla-files-preview://${ spacedToken }`);
    expect(spacedHtml.startsWith('<script>')).toBe(true);
    expect(spacedHtml).toContain('<h1>No Head</h1>');

    // Non-GET methods fail closed.
    const postRes = await fetchPreview(`sulla-files-preview://${ token }/morning-report.html`, 'POST');

    expect(postRes.status).toBe(404);
  });

  // Story: HTML files containing a commented-out `<head>` tag still receive the bootstrap shim and navigation bridge inside the real `<head>` element
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md & ACCEPTANCE.md (Story 2 comment-safe shim injection, SHOULD-5)
  // Catches: injecting the bootstrap shim inside `<!-- <head> -->` comments where browsers ignore the script completely
  it('skips HTML comments containing <head> before injecting bootstrap shim and navigation bridge into the real <head>', async () => {
    const sessionMap = new Map<string, FilesAppSessionRecord>();
    const { tokens, fetchPreview } = makePreviewHarness(sessionMap);

    // Granted Files App page: shim lands after real `<head data-real="1">`, not inside the comment.
    const appToken = tokens.issue('col_home', 'Projects/goal-journal', 'commented-head.html', true);

    sessionMap.set(appToken, makeSession(appToken, 'commented-head.html'));
    const appRes = await fetchPreview(`sulla-files-preview://${ appToken }/commented-head.html`);
    const appHtml = await appRes.text();
    const realHeadIdx = appHtml.indexOf('<head data-real="1">');
    const shimIdx = appHtml.indexOf('sulla-app-hello');
    const titleIdx = appHtml.indexOf('<title>Real</title>');

    expect(appRes.status).toBe(200);
    expect(appHtml).toContain('<!-- <head><title>Fake</title> -->');
    expect(realHeadIdx).toBeGreaterThan(0);
    expect(shimIdx).toBeGreaterThan(realHeadIdx);
    expect(shimIdx).toBeLessThan(titleIdx);

    // Ordinary read-only HTML preview: navigation bridge also skips `<!-- <head> -->` comments.
    const plainToken = tokens.issue('col_home', 'Projects/goal-journal', 'commented-head.html');
    const plainRes = await fetchPreview(`sulla-files-preview://${ plainToken }/commented-head.html`);
    const plainHtml = await plainRes.text();

    expect(plainRes.status).toBe(200);
    expect(plainHtml).not.toContain('sulla-app-hello');
    expect(plainHtml.indexOf('sulla-files-nav')).toBeGreaterThan(plainHtml.indexOf('<head data-real="1">'));
    expect(plainHtml.indexOf('sulla-files-nav')).toBeLessThan(plainHtml.indexOf('<title>Real</title>'));
  });

  // Story: Files App non-HTML static assets (fonts, CSS, images) return Origin-scoped CORS for app://. so HTML Edit mode srcdoc frames can load them without exposing HTML pages or wildcard CORS
  // Asked: 2026-12-18 · Source: Memory/ripplecore-research-hub/EPIC-G-BRIEF.md & EPIC-G-ACCEPTANCE.md (EG-1)
  // Catches: broken @font-face/CSS/image loads in Files App Edit mode, wildcard `*` CORS on Files App assets, CORS leaking onto .html/.htm documents or foreign origins, or crashes on headerless mock requests
  it('sets access-control-allow-origin: app://. and vary: origin only for Files App non-HTML assets requested by app://.', async () => {
    const sessionMap = new Map<string, FilesAppSessionRecord>();
    const { tokens, fetchPreview } = makePreviewHarness(sessionMap);

    const token = tokens.issue('col_home', 'Projects/goal-journal', 'morning-report.html', true);
    sessionMap.set(token, makeSession(token, 'morning-report.html'));

    const appOriginHeaders = new Headers({ origin: 'app://.' });

    // Non-HTML static assets (.woff2, .css, .png) from app://. receive scoped CORS + Vary: origin (never '*').
    for (const assetPath of ['assets/inter.woff2', 'style.css', 'assets/logo.png']) {
      const res = await fetchPreview(`sulla-files-preview://${ token }/${ assetPath }`, 'GET', appOriginHeaders);
      expect(res.status, assetPath).toBe(200);
      expect(res.headers.get('access-control-allow-origin'), assetPath).toBe('app://.');
      expect(res.headers.get('vary'), assetPath).toBe('origin');
    }

    // Active .html and .htm documents NEVER receive access-control-allow-origin or vary: origin even with Origin: app://.
    const htmlRes = await fetchPreview(`sulla-files-preview://${ token }/morning-report.html`, 'GET', appOriginHeaders);
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(htmlRes.headers.get('vary')).toBeNull();

    const htmToken = tokens.issue('col_home', 'Projects/goal-journal', 'legacy.htm', true);
    sessionMap.set(htmToken, makeSession(htmToken, 'legacy.htm'));
    const htmRes = await fetchPreview(`sulla-files-preview://${ htmToken }/legacy.htm`, 'GET', appOriginHeaders);
    expect(htmRes.status).toBe(200);
    expect(htmRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(htmRes.headers.get('vary')).toBeNull();

    // Foreign origins (https, null, other app:// host) NEVER receive access-control-allow-origin or vary: origin.
    for (const foreignOrigin of ['https://evil.example', 'null', 'app://other']) {
      const foreignRes = await fetchPreview(
        `sulla-files-preview://${ token }/assets/inter.woff2`,
        'GET',
        new Headers({ origin: foreignOrigin }),
      );
      expect(foreignRes.status, foreignOrigin).toBe(200);
      expect(foreignRes.headers.get('access-control-allow-origin'), foreignOrigin).toBeNull();
      expect(foreignRes.headers.get('vary'), foreignOrigin).toBeNull();
    }

    // Headerless mock requests (no `headers` property) still succeed cleanly with no CORS headers.
    const headerlessRes = await fetchPreview(`sulla-files-preview://${ token }/assets/inter.woff2`);
    expect(headerlessRes.status).toBe(200);
    expect(headerlessRes.headers.get('access-control-allow-origin')).toBeNull();
    expect(headerlessRes.headers.get('vary')).toBeNull();
  });
});
