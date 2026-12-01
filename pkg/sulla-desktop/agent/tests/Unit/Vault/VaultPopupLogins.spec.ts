// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
// The browser toolbar's Sulla Passwords popup (services/sulla-vault/console/local): this site's
// logins first, then every other saved login, with one search across all of them.
// Synthetic items only; the fake vault API answers like /v1/human/* (summaries carry no passwords).
import { afterEach, describe, expect, it } from 'vitest';

import { PopupLoginIndex } from '../../../../../../services/sulla-vault/console/local/app/PopupLoginIndex.js';
import { VaultPopup } from '../../../../../../services/sulla-vault/console/local/app/VaultPopup.js';

const login = (id: string, name: string, username: string, uri?: string, type = 'login') => ({ id, type, name, username, uris: uri ? [{ uri }] : [] });
// Synthetic secrets on one login: the popup must never render them.
const SECRET_PASSWORD = 'synthetic-pw-Q7x!never-shown';
const SECRET_NOTES = 'synthetic-notes-recovery-code-never-shown';
const ITEMS = [
  { ...login('a', 'Shop account', 'buyer@example.test', 'https://shop.example.test/login'), password: SECRET_PASSWORD, notes: SECRET_NOTES },
  login('b', 'Zeta mail', 'zed@mail.example.test', 'https://mail.example.test'),
  login('c', 'alpha bank', 'Alice', 'https://bank.example.test/signin'),
  login('d', 'Shop admin', 'admin@example.test', 'https://shop.example.test/admin'),
  login('e', 'Corporate card', 'Alice', 'https://shop.example.test', 'card'),
  login('f', '', 'nameless', 'https://forum.example.test/'),
  login('g', 'Shop API', 'svc', 'https://api.shop.example.test', 'apiKey'),
];

describe('PopupLoginIndex (popup grouping and search)', () => {
  const ids = (list: { id: string }[]) => list.map(item => item.id);

  it('lists this site first, then every other saved login once, by name (logins only in both groups)', () => {
    // risk: data accuracy — a saved login missing from the popup, shown twice, or a card offered as a login
    const { site, others } = new PopupLoginIndex(ITEMS, 'https://shop.example.test').groups();
    expect(ids(site)).toEqual(['a', 'd']);
    expect(ids(others)).toEqual(['c', 'f', 'b']);
    // The card and the API key share this site's origin, but neither is a login.
    expect([...ids(site), ...ids(others)]).not.toContain('e');
    expect([...ids(site), ...ids(others)]).not.toContain('g');
  });

  it("treats a 'null', opaque or unparsable page origin as no site, without throwing", () => {
    // risk: an exception that leaves the popup empty on about:blank, file:// or sandboxed pages
    for (const origin of ['null', 'not a url', 'file:///tmp/page.html', 'about:blank', '  ']) {
      const index = new PopupLoginIndex(ITEMS, origin);
      expect(index.siteHost).toBe('');
      const { site, others } = index.groups();
      expect(site).toEqual([]);
      expect(ids(others)).toEqual(['c', 'f', 'a', 'd', 'b']);
    }
    expect(new PopupLoginIndex(ITEMS, 'https://shop.example.test/some/path').siteHost).toBe('shop.example.test');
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
    expect(index.groups('alice')).toEqual({ site: [], others: [ITEMS[2]] });
    expect(ids(index.groups('ADMIN').site)).toEqual(['d']);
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
  constructor(
    private readonly phase: 'unlocked' | 'locked',
    private readonly targetOrigin = 'https://shop.example.test',
    private readonly itemsReady: Promise<void> = Promise.resolve(),
    private readonly items = ITEMS,
  ) {}
  readonly fetch = async(path: string, init: { headers: Headers }) => {
    this.calls.push({ path, csrf: init.headers.get('x-csrf-token') });
    if (path === '/v1/human/items') await this.itemsReady;
    const body = path === '/v1/human/session/exchange'
      ? { csrf: 'csrf-2', targetOrigin: this.targetOrigin, phase: this.phase }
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
const searchInput = () => document.querySelector<HTMLInputElement>('#popup-content input[type=search]');
const search = (text: string) => {
  const input = searchInput()!;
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
      'Logins for shop.example.test', 'shShop accountbuyer@example.test', 'shShop adminadmin@example.test',
      'All logins', 'alalpha bankAlice', 'foforum.example.testnameless', 'zeZeta mailzed@mail.example.test',
    ]);
    const secretsShown = () => [SECRET_PASSWORD, SECRET_NOTES].filter(secret => document.body.textContent!.includes(secret));
    expect(secretsShown()).toEqual([]);

    search('ALICE');
    expect(sections()).toEqual(['Logins for shop.example.test', 'No logins for this site match your search.', 'All logins', 'alalpha bankAlice']);
    search('nothing-matches');
    expect(sections()).toEqual(['Logins for shop.example.test', 'No logins for this site match your search.', 'All logins', 'No other logins match your search.']);
    search('shop account');
    expect(sections()).toEqual(['Logins for shop.example.test', 'shShop accountbuyer@example.test', 'All logins', 'No other logins match your search.']);
    expect(secretsShown()).toEqual([]);
    search('');
    expect(sections()).toHaveLength(7);
  });

  it('applies text typed while the logins are still loading', async() => {
    // risk: the list ignores the human's search until they type again
    let release = () => {};
    const http = new FakeVaultHttp('unlocked', 'https://shop.example.test', new Promise<void>(resolve => { release = resolve }));
    const started = mountPopup(http).start();
    for (let tick = 0; tick < 50 && !searchInput(); tick++) await new Promise(resolve => setTimeout(resolve, 0));
    searchInput()!.value = 'zeta';
    release();
    await started;
    expect(sections()).toEqual(['Logins for shop.example.test', 'No logins for this site match your search.', 'All logins', 'zeZeta mailzed@mail.example.test']);
  });

  it("lists every login under All logins when the page origin is 'null'", async() => {
    // risk: a thrown URL error leaves the popup blank on sandboxed or blank pages
    const http = new FakeVaultHttp('unlocked', 'null');
    await mountPopup(http).start();
    expect(sections()).toEqual([
      'Logins for this page', 'Open a web page before choosing a login.',
      'All logins', 'alalpha bankAlice', 'foforum.example.testnameless', 'shShop accountbuyer@example.test', 'shShop adminadmin@example.test', 'zeZeta mailzed@mail.example.test',
    ]);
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
