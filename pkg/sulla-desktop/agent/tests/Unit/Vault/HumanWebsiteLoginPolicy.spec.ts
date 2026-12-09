// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

import { HumanWebsiteLoginPolicy } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import { HumanWebsiteLoginResolver } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginResolver';
import { IsolatedWorldLoginFiller } from '../../../../main/startup/IsolatedWorldLoginFiller';
import { WebsiteLoginPageScripts } from '../../../../main/startup/WebsiteLoginPageScripts';

const policy = (overrides: Record<string, unknown> = {}) => ({
  mode: 'agents', level: 'autofill', agents: [], sites: [], expiresAt: null,
  askFirst: false, allowServerAgents: false, ...overrides,
});

describe('human website-login routing policy', () => {
  const access = new HumanWebsiteLoginPolicy();
  const metadata = new WebsiteLoginMetadata();

  it('uses the encrypted item access setting and ignores the database policy copy', () => {
    const resolver = new HumanWebsiteLoginResolver(metadata, access);
    const row = {
      id: '11111111-1111-4111-8111-111111111111',
      agent_policy: policy({ mode: 'only_me', level: 'metadata' }),
      item_type: 'login',
      integration_ref: null,
    } as any;
    const item = {
      type: 'login',
      username: 'synthetic-user',
      password: 'synthetic-password',
      uris: [{ uri: 'https://bank.example.test/login' }],
      agentPolicy: policy({ level: 'full' }),
    } as any;

    expect(resolver.forListing(row, item, 'qa-agent')?.policy.level).toBe('full');
    expect(resolver.forFill(row, item, 'qa-agent', 'https://bank.example.test')?.policy.level).toBe('full');

    item.agentPolicy = policy({ level: 'metadata' });
    row.agent_policy = policy({ level: 'full' });
    expect(resolver.forListing(row, item, 'qa-agent')?.policy.level).toBe('metadata');
    expect(resolver.forFill(row, item, 'qa-agent', 'https://bank.example.test')).toBeNull();
  });

  it('ignores legacy member, expiry, and ask-first fields when the item grants Autofill', () => {
    const itemPolicy = policy({ agents: ['other-agent'], expiresAt: '2000-01-01T00:00:00.000Z', askFirst: true });
    const disagreeingDatabaseCopy = policy({ level: 'metadata', mode: 'only_me' });
    const origin = 'https://bank.example.test';

    expect(access.levelForListing(itemPolicy, 'qa-agent')).toBe('autofill');
    const resolver = new HumanWebsiteLoginResolver(metadata, access);
    const row = { id: '11111111-1111-4111-8111-111111111111', agent_policy: disagreeingDatabaseCopy, item_type: 'login', integration_ref: null } as any;
    const item = { type: 'login', username: 'synthetic-user', password: 'synthetic-password', uris: [{ uri: origin }], agentPolicy: itemPolicy } as any;
    expect(resolver.forListing(row, item, 'qa-agent')?.policy.level).toBe('autofill');
    expect(resolver.forFill(row, item, 'qa-agent', origin)?.policy.level).toBe('autofill');
  });

  it('keeps the Vault metadata default when a policy level is missing and ignores unrelated mode values', () => {
    const missingLevel = { mode: 'agents', sites: [], expiresAt: null, askFirst: false, allowServerAgents: false };
    expect(access.levelForListing(missingLevel, 'qa-agent')).toBe('metadata');
    expect(access.levelForListing({ ...missingLevel, mode: 'unknown', level: 'autofill' }, 'qa-agent')).toBe('autofill');
  });

  it('never lets a saved HTTPS origin downgrade to HTTP, while allowing an upgrade', () => {
    expect(metadata.matchesHumanLoginSite('https://bank.example.test', 'http://bank.example.test')).toBe(false);
    expect(metadata.matchesHumanLoginSite('http://bank.example.test', 'https://bank.example.test')).toBe(true);
    expect(metadata.matchesHumanLoginSite('https://bank.example.test:8443', 'https://bank.example.test:9443')).toBe(false);
  });

  it('lets the page guard accept an HTTP-to-HTTPS upgrade but not an HTTPS downgrade', () => {
    const serializedMatcher = runInNewContext(metadata.browserMatcherSource()) as (
      saved: ReturnType<WebsiteLoginMetadata['sitePartsFrom']>, tab: ReturnType<WebsiteLoginMetadata['sitePartsFrom']>,
    ) => boolean;
    const savedHttp = metadata.sitePartsFrom('http://bank.example.test:8443/login');
    const pageHttps = metadata.sitePartsFrom('https://bank.example.test:8443/sign-in');
    const savedHttps = metadata.sitePartsFrom('https://bank.example.test:8443/login');
    const pageHttp = metadata.sitePartsFrom('http://bank.example.test:8443/sign-in');

    expect(serializedMatcher(savedHttp, pageHttps)).toBe(true);
    expect(serializedMatcher(savedHttps, pageHttp)).toBe(false);
    expect(serializedMatcher(savedHttp, metadata.sitePartsFrom('https://bank.example.test:9443/sign-in'))).toBe(false);
  });

  it('derives the plain saved origin from an HTTP(S) URI that includes userinfo', () => {
    expect(metadata.originsFromItemUris([
      { uri: 'https://synthetic-user:synthetic-password@bank.example.test:8443/login' },
    ])).toEqual(['https://bank.example.test:8443']);
  });

  it('authorizes HTTP and HTTPS wildcard rules only in trusted code and exact origins in the page', () => {
    const cases: Array<[string, string, boolean]> = [
      ['https://*.ripplecore.app', 'https://staging.ripplecore.app', true],
      ['https://*.ripplecore.app', 'https://a.b.ripplecore.app', true],
      ['https://*.ripplecore.app', 'https://ripplecore.app', false],
      ['https://*.ripplecore.app', 'https://evilripplecore.app', false],
      ['https://*.ripplecore.app', 'https://ripplecore.app.evil.com', false],
      ['https://*.ripplecore.app', 'http://staging.ripplecore.app', true],
      ['http://*.ripplecore.app', 'http://staging.ripplecore.app', true],
      ['http://*.ripplecore.app', 'https://staging.ripplecore.app', true],
      ['https://*.ripplecore.app:8443', 'https://staging.ripplecore.app:8443', true],
      ['https://*.ripplecore.app:8443', 'https://staging.ripplecore.app', false],
      ['https://*.ripplecore.app:443', 'https://staging.ripplecore.app', true],
      ['https://*.RIPPLECORE.APP', 'https://Staging.RIPPLECORE.APP', true],
      ['https://*.ripplecore.app', 'https://staging.ripplecore.app.', false],
      ['https://*.ripplecore.app.', 'https://staging.ripplecore.app', false],
      ['https://ripplecore.app.', 'https://ripplecore.app', false],
      ['https://*.bücher.example', 'https://shop.xn--bcher-kva.example', true],
      ['https://*.co.uk', 'https://login.co.uk', true],
      ...['co.id', 'co.ke', 'myshopify.com', 'duckdns.org', 'azurestaticapps.net',
        's3.us-east-1.amazonaws.com', 'github.io', 'vercel.app', 'surge.sh', 'storage.googleapis.com'].map((host): [string, string, boolean] =>
        [`https://*.${ host }`, `https://tenant.${ host }`, true]),
      ['https://*.ripplecore-synthetic.com', 'https://staging.ripplecore-synthetic.com', true],
      // RR-01: a wildcard under one tenant of a shared host stays inside that tenant.
      ['https://*.acme.surge.sh', 'https://app.acme.surge.sh', true],
      ['https://*.acme.surge.sh', 'https://evil.surge.sh', false],
      // Shared-hosting suffixes do not block an explicitly saved wildcard.
      ['https://*.eu.pythonanywhere.com', 'https://tenant.eu.pythonanywhere.com', true],
      ['https://*.acme.eu.pythonanywhere.com', 'https://app.acme.eu.pythonanywhere.com', true],
      ['https://*.acme.eu.pythonanywhere.com', 'https://other.eu.pythonanywhere.com', false],
      ['https://*.ripplecore-synthetic.com', 'https://a..ripplecore-synthetic.com', false],
      ['https://*..ripplecore-synthetic.com', 'https://a.ripplecore-synthetic.com', false],
      ['https://foo*.ripplecore.app', 'https://staging.ripplecore.app', false],
      ['https://*.*.ripplecore.app', 'https://staging.ripplecore.app', false],
      ['https://a.*.ripplecore.app', 'https://a.staging.ripplecore.app', false],
    ];
    const serializedMatcher = runInNewContext(metadata.browserMatcherSource()) as (
      saved: unknown, tab: unknown, prohibitHttpsDowngrade: boolean,
    ) => boolean;

    for (const [savedUrl, tabUrl, expected] of cases) {
      const saved = metadata.sitePartsFrom(savedUrl);
      const tab = metadata.sitePartsFrom(tabUrl);
      expect(metadata.matchesSite(savedUrl, tabUrl), `${ savedUrl} -> ${ tabUrl }`).toBe(expected);
      expect(serializedMatcher(saved, tab, false)).toBe(false);
      if (expected) expect(serializedMatcher(tab, tab, false)).toBe(true);
    }
    expect(metadata.savedSiteIssue('https://*.co.uk')).toBeNull();
    expect(metadata.savedSiteIssue('http://*.co.uk')).toBeNull();
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'https://ripplecore.app')).toBe('different host');
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'http://staging.ripplecore.app', true)).toBe('http not allowed');
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'http://staging.ripplecore.app', false)).toBeNull();
    expect(metadata.matchesSite('https://*.ripplecore.app', 'http://staging.ripplecore.app')).toBe(true);
    expect(metadata.matchesHumanLoginSite('https://*.ripplecore.app', 'http://staging.ripplecore.app')).toBe(false);
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'http://ripplecore.app', false)).toBe('different host');
    expect(metadata.savedSiteIssue('http://foo*.ripplecore.app')).toBe('invalid wildcard pattern');
    expect(metadata.siteMatchFailureReason('http://foo*.ripplecore.app', 'http://staging.ripplecore.app')).toBe('invalid wildcard pattern');
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app:8443', 'https://staging.ripplecore.app')).toBe('port differs');
  });

  it('enforces the human HTTPS no-downgrade rule in both page scripts and the isolated-world filler', async() => {
    const saved = metadata.sitePartsFrom('https://bank.example.test/login')!;
    const pageScripts = new WebsiteLoginPageScripts(metadata);
    const location = { protocol: 'http:', hostname: 'bank.example.test', port: '' };
    const window = { location, crypto: {}, sullaBridge: {} };
    const keySetup = pageScripts.buildKeySetupScript('__syntheticKey', saved, true);
    await expect(runInNewContext(keySetup, { window })).resolves.toBeNull();

    const fillScript = pageScripts.buildFillScript('__syntheticKey', saved, {
      version: 1, encryptedKey: 'AA', iv: 'AA', ciphertext: 'AA', accountNameSafe: false,
    }, true);
    await expect(runInNewContext(fillScript, {
      window: { ...window, __syntheticKey: {} , crypto: { subtle: {} } },
    })).resolves.toBe(false);

    const isolatedExecution = vi.fn(async() => 'filled');
    const filler = new IsolatedWorldLoginFiller(metadata);
    await expect(filler.fill({
      getURL: () => 'http://bank.example.test/login',
      mainFrame: { origin: 'http://bank.example.test' },
      executeJavaScriptInIsolatedWorld: isolatedExecution,
    }, saved, { username: 'synthetic-user', password: 'synthetic-password' }, true)).resolves.toBe('origin_changed');
    expect(isolatedExecution).not.toHaveBeenCalled();
  });

  it('excludes URI modes whose path matching cannot be enforced from origin-only metadata', () => {
    const uris = [
      { uri: 'https://exact.example.test/login', match: 'exact' },
      { uri: 'https://prefix.example.test/login', match: 'startsWith' },
      { uri: 'https://regex.example.test/login', match: 'regExp' },
      { uri: 'https://never.example.test/', match: 'never' },
      { uri: 'https://unknown.example.test/', match: 'future-mode' },
      { uri: 'https://default.example.test/login', match: 'default' },
      { uri: 'https://domain.example.test:8443/app', match: 'domain' },
      { uri: 'http://plain-domain.example.test:8080/app', match: 'domain' },
      { uri: 'https://host.example.test:9443/app', match: 'host' },
      { uri: 'https://null.example.test/', match: null },
    ];

    expect(metadata.originsFromItemUris(uris)).toEqual([
      'https://default.example.test',
      'https://domain.example.test:8443',
      'https://*.domain.example.test:8443',
      'http://plain-domain.example.test:8080',
      'http://*.plain-domain.example.test:8080',
      'https://host.example.test:9443',
      'https://null.example.test',
    ]);
    expect(metadata.matchesHumanLoginSite('https://*.domain.example.test:8443', 'https://sub.domain.example.test:8443')).toBe(true);
    expect(metadata.matchesHumanLoginSite('http://*.plain-domain.example.test:8080', 'http://sub.plain-domain.example.test:8080')).toBe(true);
  });


});
