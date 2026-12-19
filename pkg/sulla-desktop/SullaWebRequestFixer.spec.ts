// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Session } from 'electron';
import { describe, expect, it, vi } from 'vitest';

import { SullaWebRequestFixer } from './SullaWebRequestFixer';

type HeadersReceivedHandler = (
  details: {
    id:               number;
    url:              string;
    method:           string;
    statusCode:       number;
    resourceType:     string;
    responseHeaders?: Record<string, string[]>;
  },
  callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
) => void;

type BeforeSendHeadersHandler = (
  details: {
    id:             number;
    url:            string;
    method:         string;
    resourceType:   string;
    requestHeaders: Record<string, string>;
  },
  callback: (response: { requestHeaders?: Record<string, string> }) => void,
) => void;

function createFakeSession() {
  let headersReceivedHandler: HeadersReceivedHandler | undefined;
  let beforeSendHeadersHandler: BeforeSendHeadersHandler | undefined;

  const session = {
    webRequest: {
      onHeadersReceived:   vi.fn((handler: HeadersReceivedHandler) => { headersReceivedHandler = handler; }),
      onBeforeSendHeaders: vi.fn((handler: BeforeSendHeadersHandler) => { beforeSendHeadersHandler = handler; }),
      onSendHeaders:       vi.fn(),
      onCompleted:         vi.fn(),
      onErrorOccurred:     vi.fn(),
    },
  };

  return {
    session:             session as unknown as Session,
    getHeadersReceived:  () => {
      if (!headersReceivedHandler) throw new Error('onHeadersReceived listener not attached');

      return headersReceivedHandler;
    },
    getBeforeSendHeaders: () => {
      if (!beforeSendHeadersHandler) throw new Error('onBeforeSendHeaders listener not attached');

      return beforeSendHeadersHandler;
    },
  };
}

describe('SullaWebRequestFixer', () => {
  const internalProtocolUrls = [
    'sulla-files-preview://tok-dashboard/data.json',
    'sulla-files-preview://tok-dashboard/index.html',
    'sulla-files-preview://localhost/data.json',
    'sulla-files-media://tok-media/img.png',
    'app://index.html',
    'x-sulla-extension://ext-id/page.html',
    'SULLA-FILES-PREVIEW://tok-dashboard/data.json',
    'SULLA-FILES-MEDIA://tok-media/img.png',
    'APP://index.html',
    'X-SULLA-EXTENSION://ext-id/page.html',
  ];

  // Story: Jonathon's sandboxed HTML dashboards and internal protocol pages load sibling fetches and media without Electron net::ERR_UNEXPECTED
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: onHeadersReceived returning a responseHeaders map for internal Electron.protocol.handle schemes (which causes net::ERR_UNEXPECTED and strips/rewrites preview ACAO/CSP)
  it('bypasses response header rewriting for all internal protocol schemes while still emitting headersReceived', () => {
    const fixer = new SullaWebRequestFixer(vi.fn(), false);
    const fake = createFakeSession();
    fixer.attachToSession(fake.session);

    const emitted: unknown[] = [];
    fixer.on('headersReceived', (details) => emitted.push(details));

    const onHeadersReceived = fake.getHeadersReceived();

    for (const [index, url] of internalProtocolUrls.entries()) {
      const responseHeaders = {
        'Access-Control-Allow-Origin': ['*'],
        'Content-Security-Policy':     ["default-src 'self' sulla-files-preview://tok-dashboard"],
        'X-Frame-Options':             ['SAMEORIGIN'],
      };
      const details = {
        id:           index + 1,
        url,
        method:       'GET',
        statusCode:   200,
        resourceType: url.endsWith('.json') ? 'xhr' : 'mainFrame',
        responseHeaders,
      };
      const callback = vi.fn();

      onHeadersReceived(details, callback);

      expect(callback, `callback for ${ url }`).toHaveBeenCalledTimes(1);
      const [response] = callback.mock.calls[0] as [Record<string, unknown>];
      expect(response, `response payload for ${ url }`).toEqual({});
      expect('responseHeaders' in response, `must omit responseHeaders for ${ url }`).toBe(false);
      expect(emitted.at(-1)).toBe(details);
    }
  });

  // Story: Jonathon's internal protocol requests pass through onBeforeSendHeaders untouched while keeping network-monitor telemetry active
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: onBeforeSendHeaders mutating headers or injecting Origin/Referer on internal protocol URLs, or dropping beforeSendHeaders telemetry
  it('passes request headers through untouched for all internal protocol schemes while still emitting beforeSendHeaders', () => {
    const fixer = new SullaWebRequestFixer(vi.fn(), false);
    const fake = createFakeSession();
    fixer.attachToSession(fake.session);

    const emitted: unknown[] = [];
    fixer.on('beforeSendHeaders', (details) => emitted.push(details));

    const onBeforeSendHeaders = fake.getBeforeSendHeaders();

    for (const [index, url] of internalProtocolUrls.entries()) {
      const originalHeaders = {
        Accept:          'application/json',
        'Cache-Control': 'no-store',
      };
      const details = {
        id:             100 + index,
        url,
        method:         'GET',
        resourceType:   url.endsWith('.json') ? 'xhr' : 'mainFrame',
        requestHeaders: { ...originalHeaders },
      };
      const callback = vi.fn();

      onBeforeSendHeaders(details, callback);

      expect(callback, `callback for ${ url }`).toHaveBeenCalledTimes(1);
      const [response] = callback.mock.calls[0] as [{ requestHeaders?: Record<string, string> }];
      expect(response).toEqual({ requestHeaders: originalHeaders });
      expect(response.requestHeaders?.Origin).toBeUndefined();
      expect(response.requestHeaders?.Referer).toBeUndefined();
      expect(emitted.at(-1)).toBe(details);
    }
  });

  // Story: Jonathon's embedded localhost web services continue to render in Sulla frames after internal protocol bypasses are added
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: internal-scheme bypass accidentally disabling localhost X-Frame-Options stripping, CSP rewriting, or default Origin/Referer headers
  it('preserves localhost X-Frame-Options stripping, CSP rewriting, and default Origin/Referer headers', () => {
    const fixer = new SullaWebRequestFixer(vi.fn(), false);
    const fake = createFakeSession();
    fixer.attachToSession(fake.session);

    const headersCallback = vi.fn();
    fake.getHeadersReceived()(
      {
        id:              201,
        url:             'http://localhost:3000/page',
        method:          'GET',
        statusCode:      200,
        resourceType:    'subFrame',
        responseHeaders: {
          'X-Frame-Options':         ['DENY'],
          'Content-Security-Policy': ["default-src 'self'; frame-ancestors 'none'"],
          'X-Custom-Header':         ['keep-me'],
        },
      },
      headersCallback,
    );

    expect(headersCallback).toHaveBeenCalledTimes(1);
    const [headersResponse] = headersCallback.mock.calls[0] as [{ responseHeaders: Record<string, string[]> }];
    expect(headersResponse.responseHeaders['X-Frame-Options']).toBeUndefined();
    expect(headersResponse.responseHeaders['x-frame-options']).toBeUndefined();
    expect(headersResponse.responseHeaders['X-Custom-Header']).toEqual(['keep-me']);
    expect(headersResponse.responseHeaders['Content-Security-Policy']).toContain("frame-ancestors app://* * 'self';");

    const sendCallback = vi.fn();
    fake.getBeforeSendHeaders()(
      {
        id:             202,
        url:            'http://localhost:3000/page',
        method:         'GET',
        resourceType:   'subFrame',
        requestHeaders: { Accept: 'text/html' },
      },
      sendCallback,
    );

    expect(sendCallback).toHaveBeenCalledTimes(1);
    const [sendResponse] = sendCallback.mock.calls[0] as [{ requestHeaders: Record<string, string> }];
    expect(sendResponse.requestHeaders.Origin).toBe('http://localhost:3000');
    expect(sendResponse.requestHeaders.Referer).toBe('http://localhost:3000/page');
  });

  // Story: Jonathon's normal external HTTPS browsing keeps upstream site CSP and headers intact
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/TASKS.md (live repro on efaa11235e)
  // Catches: external HTTPS sites having their Content-Security-Policy or X-Frame-Options stripped or localhost headers injected
  it('passes external HTTPS response and request headers through without stripping CSP or injecting Origin/Referer', () => {
    const fixer = new SullaWebRequestFixer(vi.fn(), false);
    const fake = createFakeSession();
    fixer.attachToSession(fake.session);

    const originalCsp = ["default-src 'self'; frame-ancestors 'none'"];
    const headersCallback = vi.fn();
    fake.getHeadersReceived()(
      {
        id:              301,
        url:             'https://example.com/',
        method:          'GET',
        statusCode:      200,
        resourceType:    'mainFrame',
        responseHeaders: {
          'Content-Security-Policy': originalCsp,
          'X-Frame-Options':         ['SAMEORIGIN'],
        },
      },
      headersCallback,
    );

    expect(headersCallback).toHaveBeenCalledTimes(1);
    const [headersResponse] = headersCallback.mock.calls[0] as [{ responseHeaders: Record<string, string[]> }];
    expect(headersResponse.responseHeaders['Content-Security-Policy']).toEqual(originalCsp);
    expect(headersResponse.responseHeaders['X-Frame-Options']).toEqual(['SAMEORIGIN']);

    const sendCallback = vi.fn();
    fake.getBeforeSendHeaders()(
      {
        id:             302,
        url:            'https://example.com/',
        method:         'GET',
        resourceType:   'mainFrame',
        requestHeaders: { Accept: 'text/html' },
      },
      sendCallback,
    );

    expect(sendCallback).toHaveBeenCalledTimes(1);
    const [sendResponse] = sendCallback.mock.calls[0] as [{ requestHeaders: Record<string, string> }];
    expect(sendResponse.requestHeaders).toEqual({ Accept: 'text/html' });
    expect(sendResponse.requestHeaders.Origin).toBeUndefined();
    expect(sendResponse.requestHeaders.Referer).toBeUndefined();
  });
});
