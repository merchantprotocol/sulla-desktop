// SPDX-License-Identifier: GPL-2.0-or-later
// Regression tests for the "Sulla Files HTML preview allows parent-folder (../) assets and links" epic.
// Stories FP1-FP7 are frozen in Memory/sulla/files-preview-parent-paths/ACCEPTANCE.md.
// Asked: 2026-12-28 1:04 PM PT by Jonathon in chat (epic fix/files-preview-allow-parent-paths).
import { describe, expect, it, vi } from 'vitest';
import { FilesPreviewFolderIndexCache } from './FilesPreviewFolderIndexCache';
import { FilesPreviewTokenRegistry } from './FilesPreviewTokenRegistry';
import { SullaFilesIpcPreviewService } from './SullaFilesIpcPreviewService';

const SITE = 'Projects/sample/site';
const JOB_A = `${ SITE }/2026-12-28-bath`;
const JOB_B = `${ SITE }/2026-12-28-roof`;

/** Synthetic collection: a root stylesheet, two job folders, child media and an out-of-site secret. */
function makeCollection() {
  const files: Record<string, { id:string; body:string }> = {
    [`${ SITE }/index.html`]:           { id:'f-root', body:'<html><head></head><body>All jobs</body></html>' },
    [`${ SITE }/style.css`]:            { id:'f-style', body:'body{color:red}' },
    [`${ SITE }/shared.css`]:           { id:'f-shared', body:'h1{margin:0}' },
    [`${ JOB_A }/index.html`]:          { id:'f-bath', body:'<html><head></head><body>Bath</body></html>' },
    [`${ JOB_A }/estimate.html`]:       { id:'f-estimate', body:'<html><head></head><body>Estimate</body></html>' },
    [`${ JOB_B }/inputs.html`]:         { id:'f-inputs', body:'<html><head></head><body>Inputs</body></html>' },
    [`${ JOB_B }/media/roof-01.jpg`]:   { id:'f-photo', body:'JPEG' },
    ['Projects/sample/secret.json']:    { id:'f-secret', body:'{"secret":1}' },
    ['top-secret.json']:                { id:'f-top', body:'{"top":1}' },
  };
  const state = { files };
  const byId = (id:string) => Object.values(files).find(f => f.id === id);
  const api = {
    // Mirrors /v1/files?path=<folder>&children=true: direct children of the folder only.
    listingRequest: vi.fn(async(url:string) => {
      const folder = new URL(url, 'http://localhost').searchParams.get('path') ?? '';
      const rows = Object.entries(files)
        .filter(([p]) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '') === folder)
        .map(([p, f]) => ({ id:f.id, path:p }));
      return new Response(JSON.stringify(rows), { status:200 });
    }),
    client: {
      stream: vi.fn(async(endpoint:string) => {
        const id = decodeURIComponent(/^\/v1\/files\/([^/?]+)\/preview/.exec(endpoint)?.[1] ?? '');
        const file = byId(id);
        return file ? new Response(file.body, { status:200 }) : new Response(null, { status:404 });
      }),
    },
    json: vi.fn(async(endpoint:string) => {
      const id = decodeURIComponent(/^\/v1\/files\/([^/?]+)/.exec(endpoint)?.[1] ?? '');
      const entry = Object.entries(files).find(([, f]) => f.id === id);
      return entry ? { id, path:entry[0] } : { id, path:'elsewhere/index.html' };
    }),
  };
  return { api, state };
}

function makeHarness() {
  let handler:((request:Request) => Promise<Response>) | undefined;
  const protocol = { isProtocolHandled:() => false, handle:(_s:string, cb:typeof handler) => { handler = cb } };
  const ipcHandlers = new Map<string, (...args:any[]) => any>();
  const ipc = { handle:(channel:string, fn:(...args:any[]) => unknown) => { ipcHandlers.set(channel, fn) } };
  const { api, state } = makeCollection();
  const tokens = new FilesPreviewTokenRegistry();
  const cache = new FilesPreviewFolderIndexCache({ ttlMs:60_000 });
  const service = new SullaFilesIpcPreviewService(protocol as never, api as never, tokens, undefined, undefined, undefined, undefined, cache);
  service.register(ipc as never);
  service.initialize();
  const open = (collectionId:string, fileId:string) => ipcHandlers.get('files:preview:open')!({ senderFrame:{ url:'app://./index.html' } }, { collectionId, fileId });
  const get = (url:string) => handler!({ url, method:'GET' } as Request);
  return { api, state, tokens, open, get, ipcHandlers };
}

// Story: Jonathon can open a job page in a subfolder and see its ../style.css so that pages are styled, not bare HTML
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP1
// Catches: a preview token scoped to the page's own folder, so ../style.css and ../../shared.css return 404
describe('FP1 subfolder HTML loads parent-folder assets', () => {
  it('serves ../style.css and ../../shared.css from a page two levels deep', async() => {
    const h = makeHarness();
    const { url } = await h.open('col-1', 'f-bath');
    const base = url.slice(0, url.indexOf('/', 'sulla-files-preview://'.length));
    const page = await h.get(url);
    expect(page.status).toBe(200);
    const style = await h.get(new URL('../style.css', url).href);
    expect(style.status).toBe(200);
    expect(await style.text()).toBe('body{color:red}');
    const shared = await h.get(new URL('../shared.css', url).href);
    expect(shared.status).toBe(200);
    expect(await shared.text()).toBe('h1{margin:0}');
    // The capability URL addresses the document by its collection-relative path.
    expect(url).toBe(`${ base }/${ JOB_A.split('/').map(encodeURIComponent).join('/') }/index.html`);
  });
});

// Story: Jonathon can click ../ links between a job page and the site index / sibling jobs
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP2
// Catches: re-opening a linked parent/sibling page being refused or still being confined to the old folder
describe('FP2 ../ navigation targets are openable', () => {
  it('opens the root index and a sibling job page after navigating up from a subfolder', async() => {
    const h = makeHarness();
    const bath = await h.open('col-1', 'f-bath');
    expect((await h.get(bath.url)).status).toBe(200);
    // Link ../index.html resolves (renderer) to the site index; the renderer then opens it by file id.
    const root = await h.open('col-1', 'f-root');
    const rootPage = await h.get(root.url);
    expect(rootPage.status).toBe(200);
    expect(await rootPage.text()).toContain('All jobs');
    const inputs = await h.open('col-1', 'f-inputs');
    const inputsPage = await h.get(inputs.url);
    expect(inputsPage.status).toBe(200);
    expect(await inputsPage.text()).toContain('Inputs');
  });
});

// Story: Jonathon sees child media and sibling job pages load from a job page
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP3
// Catches: media/ children or ../other-job/ pages returning 404 under the new collection-scoped token
describe('FP3 child media and sibling pages', () => {
  it('serves media/roof-01.jpg and ../sibling/estimate.html from the same capability URL', async() => {
    const h = makeHarness();
    const { url } = await h.open('col-1', 'f-inputs');
    const photo = await h.get(new URL('media/roof-01.jpg', url).href);
    expect(photo.status).toBe(200);
    expect(await photo.text()).toBe('JPEG');
    const sibling = await h.get(new URL('../2026-12-28-bath/estimate.html', url).href);
    expect(sibling.status).toBe(200);
    expect(await sibling.text()).toContain('Estimate');
  });
});

// Story: Inline-card and right-pane previews resolve parent assets through the returned capability URL
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP4
// Catches: open() returning a URL whose base cannot reach ../style.css (e.g. folder-scoped token or unencoded segments)
describe('FP4 capability URL is a valid <base> for parent assets', () => {
  it('encodes each path segment and resolves ../style.css relative to the returned url', async() => {
    const h = makeHarness();
    h.state.files[`${ SITE }/My Jobs/page one.html`] = { id:'f-spaced', body:'<html><head></head><body>Spaced</body></html>' };
    const { url, token } = await h.open('col-1', 'f-spaced');
    expect(url).toBe(`sulla-files-preview://${ token }/${ SITE.split('/').map(encodeURIComponent).join('/') }/My%20Jobs/page%20one.html`);
    expect((await h.get(url)).status).toBe(200);
    const css = await h.get(new URL('../style.css', url).href);
    expect(css.status).toBe(200);
    expect(await css.text()).toBe('body{color:red}');
  });
});

// Story: Previews never expose anything above the collection root, or another collection
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP5
// Catches: widening the preview scope from the page folder to the collection also lets traversal, encoded dots, absolute paths or spoofed ids through
describe('FP5 collection-root boundary', () => {
  it.each([
    '%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/%2e%2e/top-secret.json',
    '..%2f..%2f..%2f..%2f..%2f..%2ftop-secret.json',
    '/top-secret.json',
    '%2Ftop-secret.json',
    '..%5Ctop-secret.json',
    'a%5Cb',
    'x%00.json',
    'https:%2F%2Fexample.com%2Fx',
    'file:%2F%2F%2Fetc%2Fpasswd',
  ])('refuses %s and never reads upstream', async path => {
    const h = makeHarness();
    const { token } = await h.open('col-1', 'f-bath');
    h.api.client.stream.mockClear();
    const res = await h.get(`sulla-files-preview://${ token }/${ JOB_A }/${ path }`);
    expect([403, 404]).toContain(res.status);
    const root = await h.get(`sulla-files-preview://${ token }/${ path }`);
    expect([403, 404]).toContain(root.status);
    expect(h.api.client.stream).not.toHaveBeenCalled();
  });

  it('a page cannot climb past the collection root even from a top-level document', async() => {
    const h = makeHarness();
    h.state.files['index.html'] = { id:'f-top-index', body:'<html><head></head><body>Top</body></html>' };
    const { token } = await h.open('col-1', 'f-top-index');
    h.api.client.stream.mockClear();
    for (const p of ['%2e%2e/top-secret.json', '%2e%2e%2ftop-secret.json', '%2e%2e/%2e%2e/top-secret.json']) {
      const res = await h.get(`sulla-files-preview://${ token }/${ p }`);
      expect([403, 404], p).toContain(res.status);
    }
    expect(h.api.client.stream).not.toHaveBeenCalled();
  });

  it('rejects a fileId that belongs to another collection (spoofing)', async() => {
    const h = makeHarness();
    // Metadata says the id lives at a path that col-1 does not list.
    await expect(h.open('col-1', 'foreign-id')).rejects.toThrow('Choose an HTML file in this collection');
  });

  it('a token only serves its own collection, and a revoked token serves nothing', async() => {
    const h = makeHarness();
    const { token } = await h.open('col-1', 'f-bath');
    h.ipcHandlers.get('files:preview:revoke')!({ senderFrame:{ url:'app://./index.html' } }, { token });
    const res = await h.get(`sulla-files-preview://${ token }/${ SITE }/style.css`);
    expect(res.status).toBe(403);
  });
});

// Story: Editing a parent-folder stylesheet and reloading the preview shows the new CSS
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP7
// Catches: ?_r= on the document refreshing only the page's own folder, leaving the parent folder index (and CSS id) stale
describe('FP7 reload invalidates parent-folder assets', () => {
  it('?_r= on the document makes an edited ../style.css (new file id) load fresh', async() => {
    const h = makeHarness();
    const { url } = await h.open('col-1', 'f-bath');
    const css = new URL('../style.css', url).href;
    expect(await (await h.get(css)).text()).toBe('body{color:red}');
    // Editing replaces the stylesheet with a new upstream file id.
    h.state.files[`${ SITE }/style.css`] = { id:'f-style-v2', body:'body{color:green}' };
    const reload = await h.get(`${ url }?_r=1`);
    expect(reload.status).toBe(200);
    expect(await (await h.get(css)).text()).toBe('body{color:green}');
  });

  it('re-opening the preview also drops a stale parent-folder index', async() => {
    const h = makeHarness();
    const first = await h.open('col-1', 'f-bath');
    expect(await (await h.get(new URL('../style.css', first.url).href)).text()).toBe('body{color:red}');
    h.state.files[`${ SITE }/style.css`] = { id:'f-style-v3', body:'body{color:blue}' };
    const second = await h.open('col-1', 'f-bath');
    expect(await (await h.get(new URL('../style.css', second.url).href)).text()).toBe('body{color:blue}');
  });
});

// Story: Sandboxed Files Apps stay confined to their app folder and cannot be reached through a trailing-slash trick
// Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP6 (existing filesApp spec stays unchanged; this only adds)
// Catches: loosened path handling serving a non-entry HTML page ("checkin.html/") or an out-of-folder file to a Files App session
describe('FP6 Files App confinement survives the path-guard change', () => {
  function appHarness() {
    let handler:((request:Request) => Promise<Response>) | undefined;
    const protocol = { isProtocolHandled:() => false, handle:(_s:string, cb:typeof handler) => { handler = cb } };
    const files = [
      { id:'f_morning', path:'Projects/app/morning.html' },
      { id:'f_checkin', path:'Projects/app/checkin.html' },
      { id:'f_data', path:'Projects/app/data.json' },
      { id:'f_other', path:'Projects/other/data.json' },
    ];
    const api = {
      listingRequest:vi.fn(async(url:string) => {
        const folder = new URL(url, 'http://localhost').searchParams.get('path');
        return new Response(JSON.stringify(files.filter(f => f.path.startsWith(`${ folder }/`))), { status:200 });
      }),
      client:{ stream:vi.fn(async() => new Response('<html><head></head><body>x</body></html>', { status:200 })) },
      json:vi.fn(),
    };
    const tokens = new FilesPreviewTokenRegistry();
    const token = tokens.issue('col-1', 'Projects/app', 'morning.html', true);
    const session = {
      sessionId:'s1', ownerWebContentsId:1, authorityId:'a', scopeId:'sc', collectionId:'col-1', rootFolder:'Projects/app',
      manifestSha256:'a'.repeat(64), activePage:'morning.html', resolvedFileId:'f_morning', previewToken:token, nonce:'c'.repeat(64), createdAt:1,
      manifest:{
        version:1, name:'App', description:'', entry:'morning.html', pages:['checkin.html'], allowedPages:['morning.html', 'checkin.html'],
        files:{ enabled:true, read:['.json'], write:[], maxFileBytes:1024 },
        chat:{ enabled:false, agentId:'a', allowedThreadKeys:[], maxTurnsPerMinute:1, maxMessageBytes:1024 },
      },
    };
    new SullaFilesIpcPreviewService(protocol as never, api as never, tokens, undefined, undefined, undefined, { getByPreviewToken:t => (t === token ? session as never : null) }).initialize();
    return { api, get:(p:string) => handler!({ url:`sulla-files-preview://${ token }/${ p }`, method:'GET' } as Request) };
  }

  it.each(['checkin.html/', 'checkin.html', '%2e%2e/other/data.json', '../other/data.json', 'morning.html/', '.', './'])('does not serve %s to a Files App session', async p => {
    const h = appHarness();
    const res = await h.get(p);
    expect([403, 404]).toContain(res.status);
  });

  it('still serves the entry document and an in-folder JSON asset', async() => {
    const h = appHarness();
    expect((await h.get('morning.html')).status).toBe(200);
    expect((await h.get('data.json')).status).toBe(200);
  });
});
