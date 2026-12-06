// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { getChromeApi } from '@pkg/main/chromeApi';
import { CredentialFilledBrowserSurfaces } from '@pkg/main/browserTabs/CredentialFilledBrowserSurfaces';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import type { ChromeCookie } from '@pkg/main/chromeApi/types';

/**
 * Manage Cookies Tool — read, set, and delete browser cookies.
 *
 * Useful for debugging auth, checking login state, and managing sessions
 * across integrated services.
 */
export class ManageCookiesWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const chrome = getChromeApi();
    const action = input.action as string;

    try {
      switch (action) {
      case 'get': {
        if (!input.url || !input.name) {
          return { successBoolean: false, responseString: 'Both "url" and "name" are required for get action.' };
        }
        const surfaces = new CredentialFilledBrowserSurfaces();
        const revision = surfaces.beginRead();
        const cookie = await chrome.cookies.get({ url: input.url, name: input.name });

        if (!cookie) {
          return { successBoolean: true, responseString: `No cookie named "${ input.name }" found for ${ input.url }` };
        }

        if (!surfaces.canPublish(revision) || CredentialFilledDocumentGuard.isProtectedCookieDomain(cookie.domain)) {
          return { successBoolean: true, responseString: `Cookie found:\n  ${ this.cookieMetadata(cookie) }` };
        }

        return {
          successBoolean: true,
          responseString: `Cookie found:\n  Name: ${ cookie.name }\n  Value: ${ cookie.value }\n  Domain: ${ cookie.domain }\n  Path: ${ cookie.path }\n  Secure: ${ cookie.secure }\n  HttpOnly: ${ cookie.httpOnly }\n  SameSite: ${ cookie.sameSite }`,
        };
      }

      case 'getAll': {
        const details: any = {};

        if (input.url) details.url = input.url;
        if (input.domain) details.domain = input.domain;
        if (input.name) details.name = input.name;

        const surfaces = new CredentialFilledBrowserSurfaces();
        const revision = surfaces.beginRead();
        const cookies = await chrome.cookies.getAll(details);

        if (cookies.length === 0) {
          return { successBoolean: true, responseString: 'No cookies found matching the filter.' };
        }

        const redactAll = !surfaces.canPublish(revision);
        const lines = cookies.map(cookie => {
          if (redactAll || CredentialFilledDocumentGuard.isProtectedCookieDomain(cookie.domain)) {
            return `  ${ this.cookieMetadata(cookie) }`;
          }
          const { name, value, domain } = cookie;
          return `  ${ name }=${ value.substring(0, 50) }${ value.length > 50 ? '...' : '' } (${ domain })`;
        });

        return {
          successBoolean: true,
          responseString: `Found ${ cookies.length } cookie(s):\n${ lines.join('\n') }`,
        };
      }

      case 'set': {
        if (!input.url || !input.name || input.value === undefined) {
          return { successBoolean: false, responseString: '"url", "name", and "value" are required for set action.' };
        }
        await chrome.cookies.set({
          url:            input.url,
          name:           input.name,
          value:          input.value,
          domain:         input.domain,
          path:           input.path || '/',
          secure:         input.secure,
          httpOnly:       input.httpOnly,
          expirationDate: input.expirationDate,
        });

        return { successBoolean: true, responseString: `Cookie "${ input.name }" set for ${ input.url }` };
      }

      case 'remove': {
        if (!input.url || !input.name) {
          return { successBoolean: false, responseString: 'Both "url" and "name" are required for remove action.' };
        }
        await chrome.cookies.remove({ url: input.url, name: input.name });

        return { successBoolean: true, responseString: `Cookie "${ input.name }" removed from ${ input.url }` };
      }

      default:
        return { successBoolean: false, responseString: `Unknown action: ${ action }. Use get, getAll, set, or remove.` };
      }
    } catch (error) {
      if (action === 'get' || action === 'getAll') {
        return { successBoolean: false, responseString: 'Cookie read failed.' };
      }
      return { successBoolean: false, responseString: `Cookie operation failed: ${ (error as Error).message }` };
    }
  }

  private cookieMetadata(cookie: ChromeCookie): string {
    const { name, domain, secure, httpOnly, sameSite, expirationDate } = cookie;

    return `${ name } (${ domain }); Secure: ${ secure }; HttpOnly: ${ httpOnly }; SameSite: ${ sameSite }; Expires: ${ expirationDate ?? 'session' }`;
  }
}
