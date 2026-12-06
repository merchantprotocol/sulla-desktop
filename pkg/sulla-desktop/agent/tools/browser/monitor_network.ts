// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { getChromeApi } from '@pkg/main/chromeApi';
import { tabRegistry, type TabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';
import { WebsiteLoginMetadata } from '../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';

interface TabWebContents { id: number }

/**
 * Monitor Network Tool — subscribe to webRequest events and collect results.
 */
export class MonitorNetworkWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly chromeProvider: typeof getChromeApi = getChromeApi,
    private readonly tabs: Pick<TabRegistry, 'list'> = tabRegistry,
    private readonly webContentsForTab: (assetId: string) => TabWebContents | null = assetId =>
      BrowserTabViewManager.getInstance().getWebContents(assetId),
    private readonly websiteLoginMetadata: WebsiteLoginMetadata = new WebsiteLoginMetadata(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const chrome = this.chromeProvider();
      const caller = TabCaller.fromToolState(this.state, undefined, this.executionContext);
      const accessibleWebContentsIds = new Set<number>();
      const credentialFilledByWebContents = new Map<number, () => boolean>();
      for (const tab of this.tabs.list(caller)) {
        const webContents = this.webContentsForTab(tab.assetId);
        if (webContents) {
          accessibleWebContentsIds.add(webContents.id);
          const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
          credentialFilledByWebContents.set(webContents.id, () => guard.isCredentialFillTainted());
        }
      }
      const visibleRequestUrl = (webContentsId: number, url: string): { url: string; filled: boolean } => {
        const filled = credentialFilledByWebContents.get(webContentsId)?.() === true;
        if (!filled) return { url, filled };
        const safeUrl = this.websiteLoginMetadata.safeFilledDocumentUrl(url);
        return { url: safeUrl, filled };
      };
      const action = input.action as string;

      switch (action) {
      case 'capture': {
        const durationMs = (input.durationSeconds || 5) * 1000;
        const urlFilter = input.urlFilter || '';
        const collected: any[] = [];

        const onCompleted = (details: any) => {
          if (typeof details.webContentsId !== 'number' || !accessibleWebContentsIds.has(details.webContentsId)) return;
          const visible = visibleRequestUrl(details.webContentsId, details.url);
          if (!urlFilter || visible.url.includes(urlFilter)) {
            collected.push({
              url:    visible.url,
              method: details.method,
              status: details.statusCode,
              type:   details.type,
            });
          }
        };

        const onError = (details: any) => {
          if (typeof details.webContentsId !== 'number' || !accessibleWebContentsIds.has(details.webContentsId)) return;
          const visible = visibleRequestUrl(details.webContentsId, details.url);
          if (!urlFilter || visible.url.includes(urlFilter)) {
            collected.push({
              url:    visible.url,
              method: details.method,
              error:  visible.filled ? 'request_failed' : details.error,
              type:   details.type,
            });
          }
        };

        chrome.webRequest.onCompleted.addListener(onCompleted);
        chrome.webRequest.onErrorOccurred.addListener(onError);

        await new Promise(resolve => setTimeout(resolve, durationMs));

        chrome.webRequest.onCompleted.removeListener(onCompleted);
        chrome.webRequest.onErrorOccurred.removeListener(onError);

        if (collected.length === 0) {
          return {
            successBoolean: true,
            responseString: `No network requests captured in ${ input.durationSeconds || 5 }s${ urlFilter ? ` matching "${ urlFilter }"` : '' }.`,
          };
        }

        const lines = collected.map(r =>
          r.error
            ? `  ERROR ${ r.method } ${ r.url } — ${ r.error }`
            : `  ${ r.status } ${ r.method } ${ r.url } (${ r.type })`,
        );

        return {
          successBoolean: true,
          responseString: `Captured ${ collected.length } request(s) in ${ input.durationSeconds || 5 }s:\n${ lines.join('\n') }`,
        };
      }

      case 'watch_errors': {
        const durationMs = (input.durationSeconds || 10) * 1000;
        const errors: any[] = [];

        const onError = (details: any) => {
          if (typeof details.webContentsId !== 'number' || !accessibleWebContentsIds.has(details.webContentsId)) return;
          const visible = visibleRequestUrl(details.webContentsId, details.url);
          errors.push({ url: visible.url, method: details.method, error: visible.filled ? 'request_failed' : details.error, type: details.type });
        };

        const onFailed = (details: any) => {
          if (typeof details.webContentsId === 'number' && accessibleWebContentsIds.has(details.webContentsId) && details.statusCode >= 400) {
            const visible = visibleRequestUrl(details.webContentsId, details.url);
            errors.push({ url: visible.url, method: details.method, status: details.statusCode, type: details.type });
          }
        };

        chrome.webRequest.onErrorOccurred.addListener(onError);
        chrome.webRequest.onCompleted.addListener(onFailed);

        await new Promise(resolve => setTimeout(resolve, durationMs));

        chrome.webRequest.onErrorOccurred.removeListener(onError);
        chrome.webRequest.onCompleted.removeListener(onFailed);

        if (errors.length === 0) {
          return {
            successBoolean: true,
            responseString: `No network errors in ${ input.durationSeconds || 10 }s. All requests succeeded.`,
          };
        }

        const lines = errors.map(e =>
          e.error
            ? `  ERROR ${ e.method } ${ e.url } — ${ e.error }`
            : `  ${ e.status } ${ e.method } ${ e.url }`,
        );

        return {
          successBoolean: true,
          responseString: `${ errors.length } error(s) in ${ input.durationSeconds || 10 }s:\n${ lines.join('\n') }`,
        };
      }

      default:
        return { successBoolean: false, responseString: `Unknown action: ${ action }. Use capture or watch_errors.` };
      }
    } catch (error) {
      return { successBoolean: false, responseString: `Network monitor failed: ${ (error as Error).message }` };
    }
  }
}
