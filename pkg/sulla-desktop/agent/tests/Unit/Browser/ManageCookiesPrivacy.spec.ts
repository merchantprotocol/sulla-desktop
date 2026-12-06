// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ManageCookiesWorker } from '../../../tools/browser/manage_cookies';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';

const edge = vi.hoisted(() => ({
  contents: [] as { isDestroyed: () => boolean }[],
  cookies: { get: vi.fn(), getAll: vi.fn() },
}));
vi.mock('electron', () => ({ webContents: { getAllWebContents: () => edge.contents } }));
vi.mock('@pkg/main/chromeApi', () => ({ getChromeApi: () => ({ cookies: edge.cookies }) }));

const protectedCookie = {
  name: 'auth', domain: '.protected.test', value: 'synthetic-cookie-value',
  path: '/synthetic-private-path', secure: true, httpOnly: true, sameSite: 'lax',
};
const unrelated = { ...protectedCookie, domain: 'public.test', value: 'synthetic-public-value' };
const invoke = (action: string, url = 'https://login.protected.test') =>
  new ManageCookiesWorker()['_validatedCall']({ action, url, name: 'auth' });

function fill(url = 'https://login.protected.test') {
  const wc = { isDestroyed: vi.fn(() => false), getURL: () => url };
  edge.contents.push(wc);
  CredentialFilledDocumentGuard.forWebContents(wc as any).markCredentialFilled();
  return wc;
}

afterEach(() => {
  edge.contents = [];
  vi.resetAllMocks();
});

describe('agent session cookie privacy (R7-05)', () => {
  it('redacts shared-session values and paths while a protected tab lives and retains redaction for related cookies after close', async() => {
    const wc = fill();
    edge.cookies.get.mockResolvedValue(protectedCookie);
    edge.cookies.getAll.mockResolvedValue([protectedCookie, unrelated]);

    for (const action of ['get', 'getAll']) {
      const result = await invoke(action);
      expect(result.successBoolean).toBe(true);
      expect(result.responseString).toContain('auth (.protected.test)');
      expect(result.responseString).not.toMatch(/synthetic-(cookie-value|private-path|public-value)/);
    }

    wc.isDestroyed.mockReturnValue(true);
    const afterClose = await invoke('getAll');
    expect(afterClose.responseString).not.toContain(protectedCookie.value);
    expect(afterClose.responseString).toContain(unrelated.value);
  });

  it('removes values if a fill happens while waiting for the cookie store', async() => {
    let finish!: (cookies: typeof unrelated[]) => void;
    edge.cookies.getAll.mockReturnValue(new Promise(resolve => { finish = resolve }));
    const pending = invoke('getAll', 'https://public.test');
    const wc = fill();
    wc.isDestroyed.mockReturnValue(true);
    finish([unrelated]);
    expect((await pending).responseString).not.toContain(unrelated.value);
  });

  it('preserves ordinary cookie output for an unrelated origin without a live taint', async() => {
    edge.cookies.get.mockResolvedValue(unrelated);
    edge.cookies.getAll.mockResolvedValue([unrelated]);
    expect((await invoke('get', 'https://public.test')).responseString).toContain(`Value: ${ unrelated.value }`);
    expect((await invoke('getAll', 'https://public.test')).responseString).toContain(`auth=${ unrelated.value }`);
  });
});
