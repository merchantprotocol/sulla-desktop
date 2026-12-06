// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { SullaWebRequestFixer } from '../../../../SullaWebRequestFixer';
import { CredentialFilledBrowserSurfaces } from '../../../../main/browserTabs/CredentialFilledBrowserSurfaces';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';

vi.mock('electron', () => ({}));

const marker = 'synthetic-request-private-marker';

function fixture(debug: boolean) {
  const log = vi.fn();
  const publish = vi.fn();
  const ordinary = { isDestroyed: () => false };
  const protectedTab = { isDestroyed: () => false };
  const guard = CredentialFilledDocumentGuard.forWebContents(protectedTab as any);
  guard.markCredentialFilled();
  guard.clearForNewDocument();
  const hooks = new Map<string, (details: unknown, callback: () => void) => void>();
  const session = {
    webRequest: Object.fromEntries(
      ['HeadersReceived', 'BeforeSendHeaders', 'SendHeaders', 'Completed', 'ErrorOccurred']
        .map(event => ['on' + event, (handler: any) => hooks.set(event, handler)]),
    ),
  };
  const sources = new Map([[41, ordinary], [42, protectedTab]]);
  const surfaces = new CredentialFilledBrowserSurfaces(() => [...sources.values()] as any, id => sources.get(id) as any);
  const fixer = new SullaWebRequestFixer(log, surfaces, debug);
  fixer.attachToSession(session as any);
  for (const event of ['headersReceived', 'beforeSendHeaders', 'sendHeaders', 'completed', 'errorOccurred']) {
    fixer.on(event, publish);
  }
  log.mockClear();
  return {
    log, publish,
    fire(id: number | undefined) {
      for (const handler of hooks.values()) {
        const callback = vi.fn();
        handler({
          id: 17, webContentsId: id, url: `http://localhost/${ marker }?secret=synthetic`,
          method: 'GET', statusCode: 200, statusLine: `HTTP/1.1 200 ${ marker }`, error: marker,
          requestHeaders: { [marker]: 'synthetic' },
          responseHeaders: { [marker]: ['synthetic'], 'Set-Cookie': [`${ marker }=synthetic`] },
        }, callback);
      }
    },
  };
}

describe('shared-session request privacy (R7-02)', () => {
  it('writes only fixed categories and numeric detail for protected and unattributed events', () => {
    const { log, publish, fire } = fixture(true);
    fire(42);
    expect(log.mock.calls).toContainEqual([{ direction: 'credential_filled_request', statusCode: 200 }]);
    expect(log.mock.calls.map(([event]) => event.direction)).toEqual(Array(7).fill('credential_filled_request'));
    expect(JSON.stringify(log.mock.calls)).not.toContain(marker);
    expect(publish).not.toHaveBeenCalled();

    log.mockClear();
    fire(undefined);
    expect(log.mock.calls).toEqual(Array(7).fill([{ direction: 'unattributed_request', payload: { count: 1 } }]));
    expect(publish).not.toHaveBeenCalled();

    log.mockClear();
    fire(41);
    expect(JSON.stringify(log.mock.calls)).toContain(marker);
    expect(JSON.stringify(log.mock.calls)).not.toContain('secret=synthetic');
    expect(publish).toHaveBeenCalled();
  });

  it('does not emit sensitive event data when debug logging is off', () => {
    const { log, publish, fire } = fixture(false);
    fire(42);
    expect(log).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });
});
