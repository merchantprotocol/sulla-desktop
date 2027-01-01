// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { Protocol } from 'electron';
import { FilesListingPager } from '../agent/files/FilesListingPager';
import { FilesPreviewFolderIndexCache, type FilesPreviewFolderEntry, type FilesPreviewFolderRow } from './FilesPreviewFolderIndexCache';
import { FilesPreviewMimeMap } from './FilesPreviewMimeMap';
import { FilesPreviewPathGuard } from './FilesPreviewPathGuard';
import { FilesPreviewTokenRegistry } from './FilesPreviewTokenRegistry';
import { FilesAppClientShim } from './filesApp/FilesAppClientShim';
import type { FilesAppSessionRecord } from './filesApp/FilesAppSessionRegistry';
import type { SullaFilesIpcApi, SullaFilesIpcRegistrar } from './SullaFilesIpcSupport';

export interface FilesAppPreviewSessionLookup {
  getByPreviewToken(token:string):FilesAppSessionRecord | null;
}

const NAVIGATION_BRIDGE = `<script>(function(){document.addEventListener('click',function(event){var link=event.target&&event.target.closest&&event.target.closest('a[href]');if(!link)return;var href=link.getAttribute('href')||'';if(href.charAt(0)==='#')return;if(/^https?:\\/\\//i.test(href)){event.preventDefault();parent.postMessage({type:'sulla-files-nav',kind:'external',href:href},'*');return}if(/^(mailto:|tel:)/i.test(href))return;if(/^[a-z][a-z\\d+.-]*:/i.test(href)||href.slice(0,2)==='//')return;event.preventDefault();parent.postMessage({type:'sulla-files-nav',kind:'relative',href:href},'*')},true)})()</script>`;

/** App-only capability URLs for sandboxed, read-only HTML preview documents and assets. */
export class SullaFilesIpcPreviewService {
  constructor(
    private readonly protocol:Protocol,
    private readonly api:SullaFilesIpcApi,
    private readonly tokens = new FilesPreviewTokenRegistry(),
    private readonly paths = new FilesPreviewPathGuard(),
    private readonly mime = new FilesPreviewMimeMap(),
    private readonly shim = new FilesAppClientShim(),
    private readonly sessionLookup?:FilesAppPreviewSessionLookup,
    private readonly folderCache = new FilesPreviewFolderIndexCache(),
  ) {}

  register(ipc:SullaFilesIpcRegistrar):void {
    ipc.handle('files:preview:open', async(event, input:{collectionId:string;fileId?:string;path?:string}) => {
      this.assertApp(event.senderFrame?.url);
      if (!input?.collectionId || (!input.fileId && !input.path)) throw new Error('Choose a Files HTML file');
      // Metadata performs file-read authorization; a collection listing independently proves that
      // the file belongs to the requested collection (a file id alone is not collection authority).
      const file = input.fileId ? await this.api.json(`/v1/files/${ encodeURIComponent(input.fileId) }`) : undefined;
      const filePath = String(file?.path ?? input.path ?? '');
      if (!/\.html?$/i.test(filePath) || this.paths.resolve('', filePath) !== filePath) throw new Error('Choose an HTML file in this collection');
      const documentFolder = FilesPreviewFolderIndexCache.parentFolder(filePath);
      this.folderCache.invalidateSubtree(input.collectionId, '');
      const rootCacheEpoch = this.folderCache.currentEpoch(input.collectionId, documentFolder);
      const match = await this.findFile(input.collectionId, documentFolder, filePath);
      if (!match || (input.fileId && String(match.id) !== input.fileId)) throw new Error('Choose an HTML file in this collection');
      if (!file) await this.api.json(`/v1/files/${ encodeURIComponent(String(match.id)) }`);
      const token = this.tokens.issue(input.collectionId, '', filePath, false, {
        rootFileId:     String(match.id),
        rootCacheEpoch,
      });
      return { token, url:`sulla-files-preview://${ token }/${ filePath.split('/').map(encodeURIComponent).join('/') }` };
    });
    ipc.handle('files:preview:revoke', (event, input:{token:string}) => {
      this.assertApp(event.senderFrame?.url);
      const binding = this.tokens.peek(input.token);
      if (binding) {
        const documentPath = binding.rootFolder ? `${ binding.rootFolder }/${ binding.rootDocument }` : binding.rootDocument;
        this.folderCache.invalidateFolder(binding.collectionId, FilesPreviewFolderIndexCache.parentFolder(documentPath));
      }
      this.tokens.revoke(input.token);
    });
  }

  initialize(protocol:Protocol = this.protocol):void {
    if (protocol.isProtocolHandled('sulla-files-preview')) return;
    const injectNavigationBridge = protocol === this.protocol;
    protocol.handle('sulla-files-preview', request => this.serve(request, injectNavigationBridge));
  }

  allowsCapabilityOrigin(url:URL):boolean {
    return url.protocol === 'sulla-files-preview:' && Boolean(this.tokens.resolve(url.hostname));
  }

  private assertApp(senderUrl?:string):void {
    if (!senderUrl || new URL(senderUrl).protocol !== 'app:') throw new Error('HTML preview URLs are only available to the Sulla application');
  }

  private findFile(collectionId:string, folder:string, targetPath:string):Promise<FilesPreviewFolderEntry | undefined> {
    return this.folderCache.lookup(
      collectionId,
      folder,
      targetPath,
      () => FilesListingPager.pages<FilesPreviewFolderRow>(
        url => this.api.listingRequest(url),
        '/v1/files',
        { collectionId, path: folder, trash: 'false', children: 'true' },
      ),
    );
  }

  private buildPreviewCsp(token:string):string {
    const origin = `sulla-files-preview://${ token }`;
    return `default-src 'none'; script-src 'unsafe-inline' ${ origin } sulla-sheet://sdk.js; style-src 'unsafe-inline' ${ origin }; img-src ${ origin } data: blob:; font-src ${ origin } data:; connect-src ${ origin }; media-src ${ origin } blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors app: file:;`;
  }

  private async serve(request:Request, injectNavigationBridge:boolean):Promise<Response> {
    const noStore = { 'cache-control':'no-store', 'x-content-type-options':'nosniff' };
    if (request.method !== 'GET') return new Response(null, { status:404, headers:noStore });
    const parsedUrl = new URL(request.url);
    const token = parsedUrl.hostname;
    const binding = this.tokens.resolve(token);
    if (!binding) return new Response(null, { status:403, headers:noStore });
    const appSession = binding.filesApp ? (this.sessionLookup?.getByPreviewToken(token) ?? null) : null;
    if (binding.filesApp && !appSession) return new Response(null, { status:403, headers:noStore });
    const relative = parsedUrl.pathname.slice(1);
    const targetPath = this.paths.resolve(binding.rootFolder, relative);
    if (!targetPath) return new Response(null, { status:404, headers:noStore });
    // Compare decoded paths: the URL pathname stays percent-encoded (e.g. "My%20Page.html").
    const documentPath = binding.rootFolder ? `${ binding.rootFolder }/${ binding.rootDocument }` : binding.rootDocument;
    if (binding.filesApp && /\.html?$/i.test(targetPath) && targetPath !== documentPath) {
      return new Response(null, { status:403, headers:noStore });
    }
    const folder = FilesPreviewFolderIndexCache.parentFolder(targetPath);
    const isExplicitReload = parsedUrl.searchParams.has('_r');
    if (isExplicitReload) {
      if (targetPath === documentPath) {
        const invalidationRoot = binding.filesApp ? (binding.rootFolder || folder) : binding.rootFolder;
        this.folderCache.invalidateSubtree(binding.collectionId, invalidationRoot);
        this.tokens.clearRootFastPath(token);
      } else {
        this.folderCache.invalidateFolder(binding.collectionId, folder);
      }
    }
    const canUseRootFastPath = !isExplicitReload
      && targetPath === documentPath
      && Boolean(binding.rootFileId)
      && typeof binding.rootFileIdExpiresAt === 'number'
      && typeof binding.rootCacheEpoch === 'number'
      && this.tokens.currentTime() < binding.rootFileIdExpiresAt
      && binding.rootCacheEpoch === this.folderCache.currentEpoch(binding.collectionId, folder);

    let upstream:Response | undefined;
    if (canUseRootFastPath && binding.rootFileId) {
      const fastUpstream = await this.api.client.stream(`/v1/files/${ encodeURIComponent(binding.rootFileId) }/preview`);
      if (fastUpstream.ok) {
        upstream = fastUpstream;
      } else {
        await fastUpstream.body?.cancel();
        this.tokens.clearRootFastPath(token);
        this.folderCache.invalidateFolder(binding.collectionId, folder);
      }
    }

    if (!upstream) {
      let file:FilesPreviewFolderEntry | undefined;
      try {
        file = await this.findFile(binding.collectionId, folder, targetPath);
      } catch { return new Response(null, { status:404, headers:noStore }) }
      if (!file?.id) return new Response(null, { status:404, headers:noStore });
      upstream = await this.api.client.stream(`/v1/files/${ encodeURIComponent(String(file.id)) }/preview`);
      if (!upstream.ok) {
        await upstream.body?.cancel();
        if (upstream.status === 404) {
          this.folderCache.invalidateFolder(binding.collectionId, folder);
        }
        return new Response(null, { status:404, headers:noStore });
      }
    }

    const result = this.mime.get(targetPath);
    const headers = new Headers(noStore);
    headers.set('content-type', result.mime);
    if (!binding.filesApp) {
      headers.set('access-control-allow-origin', '*');
    } else if (request.headers?.get('origin') === 'app://.' && !/\.html?$/i.test(targetPath)) {
      headers.set('access-control-allow-origin', 'app://.');
      headers.set('vary', 'origin');
    }
    if (result.attachment) headers.set('content-disposition', 'attachment');
    if (binding.filesApp) {
      headers.set('content-security-policy', this.shim.buildCspHeader(token));
    } else if (injectNavigationBridge) {
      headers.set('content-security-policy', this.buildPreviewCsp(token));
    }
    let body = upstream.body;
    if (binding.filesApp && appSession) {
      if (targetPath === documentPath && /\.html?$/i.test(targetPath) && body) {
        const html = await upstream.text();
        const injection = this.shim.buildBootstrapScript({
          nonce:        appSession.nonce,
          sessionId:    appSession.sessionId,
          appName:      appSession.manifest.name,
          rootFolder:   appSession.rootFolder,
          activePage:   appSession.activePage,
          allowedPages: [...appSession.manifest.allowedPages],
          filesEnabled: appSession.manifest.files.enabled,
          chatEnabled:  appSession.manifest.chat.enabled,
          agentId:      appSession.manifest.chat.agentId,
        }) + NAVIGATION_BRIDGE;
        const insertAt = this.findHeadInsertOffset(html);
        body = new Blob([html.slice(0, insertAt) + injection + html.slice(insertAt)], { type:result.mime }).stream();
      }
    } else if (injectNavigationBridge && targetPath === documentPath && /\.html?$/i.test(targetPath) && body) {
      const html = await upstream.text();
      const insertAt = this.findHeadInsertOffset(html);
      body = new Blob([html.slice(0, insertAt) + NAVIGATION_BRIDGE + html.slice(insertAt)], { type:result.mime }).stream();
    }
    return new Response(body, { status:200, headers });
  }

  private findHeadInsertOffset(html:string):number {
    const tokenRe = /<!--[\s\S]*?(?:-->|$)|<head(?:\s[^>]*)?>/gi;
    let match:RegExpExecArray | null;

    while ((match = tokenRe.exec(html)) !== null) {
      if (match[0].startsWith('<!--')) {
        continue;
      }

      return match.index + match[0].length;
    }

    return 0;
  }
}
