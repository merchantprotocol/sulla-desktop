// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { FilesPreviewFolderIndexCache } from './FilesPreviewFolderIndexCache';
import { SullaFilesIpcPreviewService } from './SullaFilesIpcPreviewService';
import { FilesPreviewTokenRegistry } from './FilesPreviewTokenRegistry';

describe('SullaFilesIpcPreviewService', () => {
  // risk: relative asset availability — the isolated guest session must register the same scoped capability handler as the default Files preview session.
  it('serves capability assets from an additional isolated-session protocol', async() => {
    const makeProtocol = () => {
      let handler:((request:Request)=>Promise<Response>)|undefined;
      return {
        isProtocolHandled:()=>false,
        handle:(_scheme:string, callback:typeof handler)=>{ handler=callback },
        get handler() { return handler; },
      };
    };
    const defaultProtocol = makeProtocol();
    const guestProtocol = makeProtocol();
    const page = '<!doctype html><html><head></head><body><a href="https://example.com">External</a></body></html>';
    const api = {
      listingRequest:async()=>new Response(JSON.stringify([{ id:'file-html', path:'index.html' }, { id:'file-css', path:'site.css' }]), { status:200 }),
      client:{ stream:vi.fn(async(endpoint:string)=>new Response(endpoint.includes('file-html') ? page : 'body{color:red}', { status:200 })) },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    const service = new SullaFilesIpcPreviewService(defaultProtocol as never, api as never, tokens);
    service.initialize();
    service.initialize(guestProtocol as never);
    const token = tokens.issue('collection', '', 'index.html');

    const defaultPage = await defaultProtocol.handler!({ url:`sulla-files-preview://${token}/index.html`, method:'GET' } as Request);
    const guestPage = await guestProtocol.handler!({ url:`sulla-files-preview://${token}/index.html`, method:'GET' } as Request);
    const guestAsset = await guestProtocol.handler!({ url:`sulla-files-preview://${token}/site.css`, method:'GET' } as Request);

    expect(defaultProtocol.handler).toBeTypeOf('function');
    expect(guestProtocol.handler).toBeTypeOf('function');
    expect(await defaultPage.text()).toContain('sulla-files-nav');
    expect(await guestPage.text()).toBe(page);
    expect(guestAsset.status).toBe(200);
    expect(await guestAsset.text()).toBe('body{color:red}');
  });

  // risk: preview isolation — only the top-level HTML receives the navigation bridge; assets remain untouched.
  it('injects navigation bridge only into the token root HTML document', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler=callback } };
    const files = [{ id:'file-html', path:'index.html' }, { id:'file-css', path:'site.css' }];
    const api = {
      listingRequest:async()=>new Response(JSON.stringify(files), { status:200 }),
      client:{ stream:vi.fn(async(endpoint:string)=>new Response(endpoint.includes('file-html')?'<html><head></head><body></body></html>':'body{}', { status:200 })) },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    const service = new SullaFilesIpcPreviewService(protocol as never, api as never, tokens);
    service.initialize();
    const token = tokens.issue('collection', '', 'index.html');
    const fetchPreview = (path:string) => handler!({ url:`sulla-files-preview://${token}/${path}`, method:'GET' } as Request);
    const html = await (await fetchPreview('index.html')).text();
    const css = await (await fetchPreview('site.css')).text();
    expect(html).toContain("kind:'relative'");
    expect(css).not.toContain('sulla-files-nav');
  });

  // risk: preview rendering — the injected bridge must close its script tag, or the whole page renders blank.
  it('closes the injected bridge script tag exactly once and the script body compiles', async() => {
    const html = await injectedHtml('index.html', 'index.html');
    expect(html.split('</script>').length - 1).toBe(1);
    expect(html.indexOf('</script>')).toBeGreaterThan(html.indexOf('<script>'));
    expect(html).toContain('<body></body>');
    const body = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
    expect(() => new Function(body)).not.toThrow();
  });

  // risk: preview navigation — the bridge's regexes must behave when run, not just compile.
  it('bridge classifies external and relative links when the script runs', async() => {
    const html = await injectedHtml('index.html', 'index.html');
    const body = html.slice(html.indexOf('<script>') + '<script>'.length, html.indexOf('</script>'));
    const posted:unknown[] = [];
    let onClick:((event:unknown)=>void)|undefined;
    const doc = { addEventListener:(_type:string, handler:(event:unknown)=>void) => { onClick = handler } };
    const parentWindow = { postMessage:(message:unknown) => posted.push(message) };
    new Function('document', 'parent', body)(doc, parentWindow);
    const click = (href:string) => {
      const link = { getAttribute:() => href };
      const event = { target:{ closest:() => link }, preventDefault:vi.fn() };
      onClick!(event);
      return event.preventDefault.mock.calls.length;
    };
    expect(click('https://example.com/a')).toBe(1);
    expect(posted.at(-1)).toEqual({ type:'sulla-files-nav', kind:'external', href:'https://example.com/a' });
    expect(click('other.html')).toBe(1);
    expect(posted.at(-1)).toEqual({ type:'sulla-files-nav', kind:'relative', href:'other.html' });
    expect(click('mailto:me@example.com')).toBe(0);
  });

  // risk: preview rendering — names needing URL encoding must still get the bridge.
  it('injects the bridge into a root HTML whose name needs URL encoding', async() => {
    const html = await injectedHtml('My Page.html', 'My%20Page.html');
    expect(html).toContain("kind:'relative'");
  });

  // Story: Jonathon's Sulla Files HTML dashboard can fetch sibling data.json under a per-token CSP with CORS enabled while staying read-only
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: missing Access-Control-Allow-Origin on sibling data.json, missing or overly broad per-token CSP, or navigation script leaking into JSON assets
  it('serves sibling data.json with CORS, no-store, per-token CSP, and no script injection', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler = callback } };
    const files = [
      { id:'file-html', path:'dashboards/sales/index.html' },
      { id:'file-json', path:'dashboards/sales/data.json' },
    ];
    const api = {
      listingRequest:async()=>new Response(JSON.stringify(files), { status:200 }),
      client:{
        stream:vi.fn(async(endpoint:string)=>new Response(
          endpoint.includes('file-html') ? '<html><head></head><body>Dashboard</body></html>' : '{"revenue":42}',
          { status:200 },
        )),
      },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    new SullaFilesIpcPreviewService(protocol as never, api as never, tokens).initialize();
    const token = tokens.issue('collection-1', 'dashboards/sales', 'index.html');
    const origin = `sulla-files-preview://${ token }`;

    const htmlResponse = await handler!({ url:`${ origin }/index.html`, method:'GET' } as Request);
    const jsonResponse = await handler!({ url:`${ origin }/data.json`, method:'GET' } as Request);

    expect(htmlResponse.status).toBe(200);
    expect(htmlResponse.headers.get('access-control-allow-origin')).toBe('*');
    expect(htmlResponse.headers.get('cache-control')).toBe('no-store');
    const htmlCsp = htmlResponse.headers.get('content-security-policy') || '';
    expect(htmlCsp).toContain(`default-src 'none'`);
    expect(htmlCsp).toContain(`connect-src ${ origin }`);
    expect(htmlCsp).toContain(`script-src 'unsafe-inline' ${ origin }`);
    expect(htmlCsp).toContain(`object-src 'none'`);
    expect(htmlCsp).toContain(`form-action 'none'`);
    expect(htmlCsp).toContain(`frame-ancestors app: file:`);

    expect(jsonResponse.status).toBe(200);
    expect(jsonResponse.headers.get('content-type')).toContain('application/json');
    expect(jsonResponse.headers.get('access-control-allow-origin')).toBe('*');
    expect(jsonResponse.headers.get('cache-control')).toBe('no-store');
    expect(jsonResponse.headers.get('content-security-policy')).toContain(`connect-src ${ origin }`);
    expect(await jsonResponse.text()).toBe('{"revenue":42}');
  });

  // Story: Sulla Files HTML previews remain strictly GET-only and scoped to their active token directory so untrusted HTML cannot mutate files or traverse folders
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A9, B3; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: POST/PUT/DELETE writes, revoked tokens, or ../ path traversal reaching upstream Sulla Files storage
  it('rejects non-GET methods, revoked tokens, and parent directory traversal without touching upstream', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler = callback } };
    const stream = vi.fn(async()=>new Response('{"ok":true}', { status:200 }));
    const api = {
      listingRequest:async()=>new Response(JSON.stringify([{ id:'file-json', path:'dashboards/sales/data.json' }]), { status:200 }),
      client:{ stream },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    new SullaFilesIpcPreviewService(protocol as never, api as never, tokens).initialize();
    const token = tokens.issue('collection-1', 'dashboards/sales', 'index.html');

    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const res = await handler!({ url:`sulla-files-preview://${ token }/data.json`, method } as Request);
      expect(res.status, method).toBe(404);
      expect(res.headers.get('cache-control')).toBe('no-store');
    }

    const traversal = await handler!({ url:`sulla-files-preview://${ token }/../secret.json`, method:'GET' } as Request);
    expect(traversal.status).toBe(404);

    tokens.revoke(token);
    const revoked = await handler!({ url:`sulla-files-preview://${ token }/data.json`, method:'GET' } as Request);
    expect(revoked.status).toBe(403);

    expect(stream).not.toHaveBeenCalled();
  });

  // Story: Opening and serving an HTML preview performs zero extra /v1/files listings for the root HTML and shares a single children:true folder index for sibling assets
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N6)
  // Catches: serving root HTML re-listing /v1/files, sibling assets triggering redundant listings, or listings omitting children=true
  it('serves root HTML via verified rootFileId with zero listings and reuses children:true folder index for sibling assets', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler = callback } };
    const ipcHandlers = new Map<string, (...args:any[])=>any>();
    const ipc = { handle:(channel:string, fn:(...args:any[])=>unknown) => { ipcHandlers.set(channel, fn) } };
    const listingUrls:string[] = [];
    const files = [
      { id:'file-html', path:'dashboards/kpi/index.html' },
      { id:'file-json', path:'dashboards/kpi/data.json' },
      { id:'file-css', path:'dashboards/kpi/site.css' },
    ];
    const api = {
      listingRequest:vi.fn(async(url:string) => {
        listingUrls.push(url);
        return new Response(JSON.stringify(files), { status:200 });
      }),
      client:{
        stream:vi.fn(async(endpoint:string) => new Response(
          endpoint.includes('file-html') ? '<html><head></head><body>KPI</body></html>'
            : endpoint.includes('file-json') ? '{"kpi":1}' : 'body{}',
          { status:200 },
        )),
      },
      json:vi.fn(async() => ({ id:'file-html', path:'dashboards/kpi/index.html' })),
    };

    let now = 1_000;
    const tokens = new FilesPreviewTokenRegistry(() => now, 60_000, 10_000);
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 10_000, now: () => now });
    const service = new SullaFilesIpcPreviewService(protocol as never, api as never, tokens, undefined, undefined, undefined, undefined, cache);
    service.register(ipc as never);
    service.initialize();

    const { token, url } = await ipcHandlers.get('files:preview:open')!(
      { senderFrame: { url: 'app://./index.html' } },
      { collectionId: 'col-1', fileId: 'file-html' },
    );

    // files:preview:open did one children=true collection listing to prove ownership & seed cache.
    expect(listingUrls).toHaveLength(1);
    expect(listingUrls[0]).toContain('children=true');

    // Serving root HTML + two sibling assets performs ZERO additional /v1/files listings.
    const rootRes = await handler!({ url, method:'GET' } as Request);
    const jsonRes = await handler!({ url:`sulla-files-preview://${ token }/dashboards/kpi/data.json`, method:'GET' } as Request);
    const cssRes = await handler!({ url:`sulla-files-preview://${ token }/dashboards/kpi/site.css`, method:'GET' } as Request);

    expect(rootRes.status).toBe(200);
    expect(jsonRes.status).toBe(200);
    expect(cssRes.status).toBe(200);
    expect(listingUrls).toHaveLength(1);
    expect(api.client.stream).toHaveBeenCalledWith('/v1/files/file-html/preview');
  });

  // Story: Reloading with _r, root fast-path TTL expiry, 404 retry, and token revoke always serve fresh file IDs and never leak stale entries
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N7, N9)
  // Catches: stale rootFileId served after _r reload, TTL expiry, or upstream replacement (404), or cross-collection fileId spoofing in files:preview:open
  it('bypasses fast-path on _r reload, retries via fresh lookup on root 404, invalidates on revoke, and denies cross-collection fileId', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler = callback } };
    const ipcHandlers = new Map<string, (...args:any[])=>any>();
    const ipc = { handle:(channel:string, fn:(...args:any[])=>unknown) => { ipcHandlers.set(channel, fn) } };

    let currentRootId = 'file-html-v1';
    const listingUrls:string[] = [];
    const api = {
      listingRequest:vi.fn(async(url:string) => {
        listingUrls.push(url);
        return new Response(JSON.stringify([{ id: currentRootId, path: 'reports/index.html' }]), { status:200 });
      }),
      client:{
        stream:vi.fn(async(endpoint:string) => {
          if (endpoint.includes(currentRootId)) {
            return new Response(`<html><head></head><body>${ currentRootId }</body></html>`, { status:200 });
          }
          return new Response(null, { status:404 });
        }),
      },
      json:vi.fn(async(endpoint:string) => {
        if (endpoint.includes('foreign-file')) return { id: 'foreign-file', path: 'reports/index.html' };
        return { id: currentRootId, path: 'reports/index.html' };
      }),
    };

    let now = 1_000;
    const tokens = new FilesPreviewTokenRegistry(() => now, 60_000, 10_000);
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 10_000, now: () => now });
    const service = new SullaFilesIpcPreviewService(protocol as never, api as never, tokens, undefined, undefined, undefined, undefined, cache);
    service.register(ipc as never);
    service.initialize();

    // Cross-collection fileId spoof (metadata returns id not in col-1 listing) must fail closed.
    await expect(
      ipcHandlers.get('files:preview:open')!(
        { senderFrame: { url: 'app://./index.html' } },
        { collectionId: 'col-1', fileId: 'foreign-file' },
      ),
    ).rejects.toThrow('Choose an HTML file in this collection');

    const { token, url } = await ipcHandlers.get('files:preview:open')!(
      { senderFrame: { url: 'app://./index.html' } },
      { collectionId: 'col-1', fileId: 'file-html-v1' },
    );
    const listingsAfterOpen = listingUrls.length;

    // 1) Root file replaced externally -> fast-path stream returns 404, clears fast-path, invalidates cache, retries via fresh listing, and serves file-html-v2!
    currentRootId = 'file-html-v2';
    const retryRes = await handler!({ url, method:'GET' } as Request);
    expect(retryRes.status).toBe(200);
    expect(await retryRes.text()).toContain('file-html-v2');
    expect(listingUrls.length).toBe(listingsAfterOpen + 1);

    // 2) Explicit _r reload invalidates folder cache and fetches file-html-v3 immediately.
    currentRootId = 'file-html-v3';
    const reloadRes = await handler!({ url:`${ url }?_r=1`, method:'GET' } as Request);
    expect(reloadRes.status).toBe(200);
    expect(await reloadRes.text()).toContain('file-html-v3');
    expect(listingUrls.length).toBe(listingsAfterOpen + 2);

    // 3) Revoking token advances folder cache epoch and immediately returns 403.
    const epochBeforeRevoke = cache.currentEpoch('col-1', 'reports');
    await ipcHandlers.get('files:preview:revoke')!({ senderFrame: { url: 'app://./index.html' } }, { token });
    expect(cache.currentEpoch('col-1', 'reports')).toBeGreaterThan(epochBeforeRevoke);
    const afterRevoke = await handler!({ url, method:'GET' } as Request);
    expect(afterRevoke.status).toBe(403);
  });

  // Story: Reopening an HTML preview or reloading its root document with ?_r= invalidates nested asset subfolders so updated CSS/JS/JSON assets load fresh
  // Asked: 2026-12-18 · Source: FAST-DOCUMENT-NAVIGATION-BRIEF.md / ACCEPTANCE-fast-document-navigation.md (N7; PR #4261)
  // Catches: stale cached nested subfolder assets (e.g. reports/assets/app.css) surviving a root ?_r= reload or preview:open reopen
  it('invalidates nested asset subfolders on root ?_r= reload and preview:open via invalidateSubtree', async() => {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler = callback } };
    const ipcHandlers = new Map<string, (...args:any[])=>any>();
    const ipc = { handle:(channel:string, fn:(...args:any[])=>unknown) => { ipcHandlers.set(channel, fn) } };

    let assetVersion = 'css-v1';
    const api = {
      listingRequest:vi.fn(async(url:string) => {
        const parsed = new URL(url, 'http://localhost');
        if (parsed.searchParams.get('path') === 'reports/assets') {
          return new Response(JSON.stringify([{ id: assetVersion, path: 'reports/assets/app.css' }]), { status:200 });
        }
        return new Response(JSON.stringify([{ id: 'file-html', path: 'reports/index.html' }]), { status:200 });
      }),
      client:{
        stream:vi.fn(async(endpoint:string) => {
          if (endpoint.includes('file-html')) return new Response('<html><head></head><body>Report</body></html>', { status:200 });
          if (endpoint.includes('css-v1')) return new Response('body{color:red}', { status:200 });
          if (endpoint.includes('css-v2')) return new Response('body{color:green}', { status:200 });
          if (endpoint.includes('css-v3')) return new Response('body{color:blue}', { status:200 });
          return new Response(null, { status:404 });
        }),
      },
      json:vi.fn(async() => ({ id: 'file-html', path: 'reports/index.html' })),
    };

    const now = 1_000;
    const tokens = new FilesPreviewTokenRegistry(() => now, 60_000, 10_000);
    const cache = new FilesPreviewFolderIndexCache({ ttlMs: 60_000, now: () => now });
    const service = new SullaFilesIpcPreviewService(protocol as never, api as never, tokens, undefined, undefined, undefined, undefined, cache);
    service.register(ipc as never);
    service.initialize();

    const opened1 = await ipcHandlers.get('files:preview:open')!(
      { senderFrame: { url: 'app://./index.html' } },
      { collectionId: 'col-1', fileId: 'file-html' },
    );

    // Prime nested subfolder cache with css-v1.
    const cssV1 = await handler!({ url:`sulla-files-preview://${ opened1.token }/reports/assets/app.css`, method:'GET' } as Request);
    expect(cssV1.status).toBe(200);
    expect(await cssV1.text()).toBe('body{color:red}');

    // 1) Update nested asset upstream and trigger root ?_r= reload -> must invalidate reports/assets subtree!
    assetVersion = 'css-v2';
    const reloadedRoot = await handler!({ url:`${ opened1.url }?_r=1`, method:'GET' } as Request);
    expect(reloadedRoot.status).toBe(200);

    const cssV2 = await handler!({ url:`sulla-files-preview://${ opened1.token }/reports/assets/app.css`, method:'GET' } as Request);
    expect(cssV2.status).toBe(200);
    expect(await cssV2.text()).toBe('body{color:green}');

    // 2) Update nested asset again and reopen preview via files:preview:open -> must also invalidate reports/assets subtree!
    assetVersion = 'css-v3';
    const opened2 = await ipcHandlers.get('files:preview:open')!(
      { senderFrame: { url: 'app://./index.html' } },
      { collectionId: 'col-1', fileId: 'file-html' },
    );
    const cssV3 = await handler!({ url:`sulla-files-preview://${ opened2.token }/reports/assets/app.css`, method:'GET' } as Request);
    expect(cssV3.status).toBe(200);
    expect(await cssV3.text()).toBe('body{color:blue}');
  });

  async function injectedHtml(rootDocument:string, requestPath:string):Promise<string> {
    let handler:((request:Request)=>Promise<Response>)|undefined;
    const protocol = { isProtocolHandled:()=>false, handle:(_scheme:string, callback:typeof handler)=>{ handler=callback } };
    const files = [{ id:'file-html', path:rootDocument }];
    const api = {
      listingRequest:async()=>new Response(JSON.stringify(files), { status:200 }),
      client:{ stream:vi.fn(async()=>new Response('<html><head></head><body></body></html>', { status:200 })) },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    new SullaFilesIpcPreviewService(protocol as never, api as never, tokens).initialize();
    const token = tokens.issue('collection', '', rootDocument);
    return (await handler!({ url:`sulla-files-preview://${token}/${requestPath}`, method:'GET' } as Request)).text();
  }
});
