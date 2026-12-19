// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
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
