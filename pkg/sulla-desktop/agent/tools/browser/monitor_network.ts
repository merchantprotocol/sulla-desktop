// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { getChromeApi } from '@pkg/main/chromeApi';
import { inlineBrowserSessionService, HUMAN_CLOSED_BROWSER_MESSAGE, type InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

interface TabWebContents { id: number }

/**
 * Monitor Network Tool — subscribe to webRequest events and collect results.
 */
export class MonitorNetworkWorker extends BaseTool {
  name = '';
  description = '';

  constructor(
    private readonly chromeProvider: typeof getChromeApi = getChromeApi,
    private readonly sessions: Pick<InlineBrowserSessionServicePort, 'listForCaller' | 'getWebContents' | 'runAction'> = inlineBrowserSessionService,
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const chrome = this.chromeProvider();
      const caller = TabCaller.fromToolState(this.state);
      const accessibleWebContentsIds = new Set<number>();
      const sessions = (await this.sessions.listForCaller(caller)).filter(session => session.snapshot.status !== 'closed');
      for (const session of sessions) {
        const webContents = this.sessions.getWebContents(session.snapshot.sessionId);
        if (webContents) accessibleWebContentsIds.add(webContents.id);
      }
      const action = input.action as string;

      const monitor = async(): Promise<ToolResponse> => {
        switch (action) {
      case 'capture': {
        const durationMs = (input.durationSeconds || 5) * 1000;
        const urlFilter = input.urlFilter || '';
        const collected: any[] = [];

        const onCompleted = (details: any) => {
          if (typeof details.webContentsId !== 'number' || !accessibleWebContentsIds.has(details.webContentsId)) return;
          if (!urlFilter || details.url.includes(urlFilter)) {
            collected.push({
              url:    details.url,
              method: details.method,
              status: details.statusCode,
              type:   details.type,
            });
          }
        };

        const onError = (details: any) => {
          if (typeof details.webContentsId !== 'number' || !accessibleWebContentsIds.has(details.webContentsId)) return;
          if (!urlFilter || details.url.includes(urlFilter)) {
            collected.push({
              url:    details.url,
              method: details.method,
              error:  details.error,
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
          errors.push({ url: details.url, method: details.method, error: details.error, type: details.type });
        };

        const onFailed = (details: any) => {
          if (typeof details.webContentsId === 'number' && accessibleWebContentsIds.has(details.webContentsId) && details.statusCode >= 400) {
            errors.push({ url: details.url, method: details.method, status: details.statusCode, type: details.type });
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
      };

      if (sessions[0]) {
        const label = action === 'capture' ? 'Monitored network requests' : 'Watched network errors';
        return await this.sessions.runAction(sessions[0].snapshot.sessionId, label, monitor);
      }
      return await monitor();
    } catch (error) {
      const message = (error as Error).message;
      return { successBoolean: false, responseString: message === HUMAN_CLOSED_BROWSER_MESSAGE ? message : `Network monitor failed: ${ message }` };
    }
  }
}
