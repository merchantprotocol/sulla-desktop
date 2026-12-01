// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
// The browser toolbar's Sulla Passwords popup (services/sulla-vault/console/local): this site's
// logins first, then every other saved login, with one search across all of them.
// Synthetic items only; the fake vault API answers like /v1/human/* (summaries carry no passwords).
import { afterEach, describe, expect, it } from 'vitest';

// @ts-expect-error plain browser JS module without type declarations
import { PopupLoginIndex } from '../../../../../../services/sulla-vault/console/local/app/PopupLoginIndex.js';
// @ts-expect-error plain browser JS module without type declarations
import { VaultPopup } from '../../../../../../services/sulla-vault/console/local/app/VaultPopup.js';

const login = (id: string, name: string, username: string, uri?: string, type = 'login') => ({ id, type, name, username, uris: uri ? [{ uri }] : [] });
const ITEMS = [
  login('a', 'Shop account', 'buyer@example.test', 'https://shop.example.test/login'),
  login('b', 'Zeta mail', 'zed@mail.example.test', 'https://mail.example.test'),
  login('c', 'alpha bank', 'Alice', 'https://bank.example.test/signin'),
  login('d', 'Shop admin', 'admin@example.test', 'https://shop.example.test/admin'),
  login('e', 'Corporate card', 'Alice', 'https://shop.example.test', 'card'),
  login('f', '', 'nameless', 'https://forum.example.test/'),
  login('g', 'Shop API', 'svc', 'https://api.shop.example.test', 'apiKey'),
];

describe('PopupLoginIndex (popup grouping and search)', () => {
  const ids = (list: { id: string }[]) => list.map(item => item.id);

  it('lists this site first, then every other saved login once, by name', () => {
    // risk: data accuracy — a saved login missing from the popup, or shown twice
    const { site, others } = new PopupLoginIndex(ITEMS, 'https://shop.example.test').groups();
    expect(ids(site)).toEqual(['a', 'd', 'e']);
    expect(ids(others)).toEqual(['c', 'f', 'b']);
  });

  it('never lists another origin as this site (subdomains and look-alikes stay in All logins)', () => {
    // risk: filling a login on the wrong site
    const items = [...ITEMS, login('h', 'Look-alike', 'x', 'https://shop.example.test.evil.test/')];
    const { site, others } = new PopupLoginIndex(items, 'https://shop.example.test').groups();
    expect(ids(site)).not.toContain('h');
    expect(ids(others)).toContain('h');
    expect(ids(site)).not.toContain('g');
  });

  it('searches every login by name, username and site, case-insensitively', () => {
    // risk: the human cannot find a saved login from the popup
    const index = new PopupLoginIndex(ITEMS, 'https://shop.example.test');
    expect(index.groups('ZETA')).toEqual({ site: [], others: [ITEMS[1]] });
    expect(ids(index.groups('alice').others)).toEqual(['c']);
    expect(ids(index.groups('alice').site)).toEqual(['e']);
    expect(ids(index.groups('bank.example').others)).toEqual(['c']);
    expect(ids(index.groups('forum').others)).toEqual(['f']);
    expect(ids(index.groups('/signin').others)).toEqual(['c']);
    expect(index.groups('  no such login  ')).toEqual({ site: [], others: [] });
  });

  it('lists all logins when the page has no site, and survives malformed URIs', () => {
    // risk: an empty popup on a new tab, or one bad record breaking the whole list
    const items = [...ITEMS, { id: 'bad', type: 'login', name: 'Broken', username: 'b', uris: [{ uri: 'not a url' }, null] }];
    const { site, others } = new PopupLoginIndex(items, '').groups();
    expect(site).toEqual([]);
    // Cards and API keys are not logins; the malformed record is still listed by name.
    expect(ids(others)).toEqual(['c', 'bad', 'f', 'a', 'd', 'b']);
    expect(new PopupLoginIndex(null as any, 'https://shop.example.test').groups()).toEqual({ site: [], others: [] });
  });
});

class FakeVaultHttp {
  readonly calls: { path: string; csrf: string | null }[] = [];
  constructor(private readonly phase: 'unlocked' | 'locked', private readonly items = ITEMS) {}
  readonly fetch = async(path: string, init: { headers: Headers }) => {
    this.calls.push({ path, csrf: init.headers.get('x-csrf-token') });
    const body = path === '/v1/human/session/exchange'
      ? { csrf: 'csrf-2', targetOrigin: 'https://shop.example.test', phase: this.phase }
      : path === '/v1/human/items' ? { items: this.items } : {};
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

function mountPopup(http: FakeVaultHttp) {
  document.body.innerHTML = '<button id="popup-lock"></button><div id="popup-content"></div><a id="open-vault" href="/vault/"></a>';
  const location = { hash: '#grant=g1&csrf=csrf-1', pathname: '/vault/popup.html', search: '?site=shop.example.test', assign: (_url: string) => undefined };
  const popup = new VaultPopup({ document, fetch: http.fetch, location, history: { replaceState: () => undefined } });
  popup.attach();
  return popup;
}
const sections = () => [...document.querySelectorAll('#popup-content .logins > *')].map(node => node.textContent?.trim());
const search = (text: string) => {
  const input = document.querySelector<HTMLInputElement>('#popup-content input[type=search]')!;
  input.value = text;
  input.dispatchEvent(new Event('input'));
};

describe('VaultPopup (the popup page)', () => {
  afterEach(() => { document.body.innerHTML = '' });

  it('shows this site, then All logins with name and username only, and the search filters across both', async() => {
    // risk: data accuracy and secrecy — every login reachable, no secret rendered
    const http = new FakeVaultHttp('unlocked');
    await mountPopup(http).start();

    expect(http.calls.map(call => call.path)).toEqual(['/v1/human/session/exchange', '/v1/human/items']);
    expect(http.calls[1].csrf).toBe('csrf-2');
    expect(sections()).toEqual([
      'Logins for shop.example.test', 'shShop accountbuyer@example.test', 'shShop adminadmin@example.test', 'coCorporate cardAlice',
      'All logins', 'alalpha bankAlice', 'foforum.example.testnameless', 'zeZeta mailzed@mail.example.test',
    ]);

    search('ALICE');
    expect(sections()).toEqual(['Logins for shop.example.test', 'coCorporate cardAlice', 'All logins', 'alalpha bankAlice']);
    search('nothing-matches');
    expect(sections()).toEqual(['Logins for shop.example.test', 'No logins for this site match your search.', 'All logins', 'No other logins match your search.']);
    search('');
    expect(sections()).toHaveLength(8);
  });

  it('keeps the unlock form when the vault is locked and fetches no items', async() => {
    // risk: listing logins before the human unlocks the vault
    const http = new FakeVaultHttp('locked');
    await mountPopup(http).start();

    expect(http.calls.map(call => call.path)).toEqual(['/v1/human/session/exchange']);
    expect(document.querySelector('#popup-content form input[type=password]')).not.toBeNull();
    expect(document.querySelector('#popup-content input[type=search]')).toBeNull();
  });
});
