// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { runInNewContext } from 'node:vm';

import { HumanWebsiteLoginAccountProjector } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginAccountProjector';
import { HumanWebsiteLoginResolver } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginResolver';
import { HumanWebsiteLoginPolicy } from '../../../../../../services/sulla-vault/src/localAuthority/HumanWebsiteLoginPolicy';
import { WebsiteLoginMetadata } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginMetadata';
import { IsolatedWorldLoginFiller } from '../../../../main/startup/IsolatedWorldLoginFiller';
import { WebsiteLoginPageScripts } from '../../../../main/startup/WebsiteLoginPageScripts';

const policy = (overrides: Record<string, unknown> = {}) => ({
  mode: 'agents', level: 'autofill', agents: [], sites: [], expiresAt: null,
  askFirst: false, allowServerAgents: false, ...overrides,
});

describe('human website-login routing policy', () => {
  const access = new HumanWebsiteLoginPolicy();
  const metadata = new WebsiteLoginMetadata();

  it('requires both the effective database policy and encrypted policy to grant access', () => {
    const held = policy({ mode: 'only_me', level: 'metadata' });
    const proposed = policy({ level: 'full' });

    expect(access.levelForListingFromCopies(held, proposed, 'qa-agent')).toBe('none');
    expect(access.levelForFillFromCopies(held, proposed, 'qa-agent', 'https://bank.example.test')).toBe('none');
    expect(access.levelForListingFromCopies(proposed, held, 'qa-agent')).toBe('none');
  });

  it('allows a legacy absent agent list without overriding a restriction in either copy', () => {
    const legacy = { mode: 'agents', level: 'autofill', sites: [], expiresAt: null, askFirst: false, allowServerAgents: false };
    const restricted = policy({ agents: ['other-agent'] });
    const origin = 'https://bank.example.test';

    expect(access.levelForListing(legacy, 'qa-agent')).toBe('autofill');
    expect(access.levelForFillFromCopies(legacy, legacy, 'qa-agent', origin)).toBe('autofill');
    for (const [database, encrypted] of [[legacy, restricted], [restricted, legacy]]) {
      expect(access.levelForListingFromCopies(database, encrypted, 'qa-agent')).toBe('none');
      expect(access.levelForFillFromCopies(database, encrypted, 'qa-agent', origin)).toBe('none');
    }
    for (const agents of ['qa-agent', null, undefined, [false]]) {
      const malformed = { ...legacy, agents };
      expect(access.levelForListingFromCopies(legacy, malformed, 'qa-agent')).toBe('none');
      expect(access.levelForFillFromCopies(malformed, legacy, 'qa-agent', origin)).toBe('none');
    }
  });

  it('fails closed when a human-item policy is missing its level or has an invalid mode', () => {
    const missingLevel = { mode: 'agents', sites: [], expiresAt: null, askFirst: false, allowServerAgents: false };
    expect(access.levelForListing(missingLevel, 'qa-agent')).toBe('none');
    expect(access.levelForListing({ ...missingLevel, mode: 'unknown', level: 'autofill' }, 'qa-agent')).toBe('none');
  });

  it('never lets a saved HTTPS origin downgrade to HTTP, while allowing an upgrade', () => {
    expect(metadata.matchesHumanLoginSite('https://bank.example.test', 'http://bank.example.test')).toBe(false);
    expect(metadata.matchesHumanLoginSite('http://bank.example.test', 'https://bank.example.test')).toBe(true);
    expect(metadata.matchesHumanLoginSite('https://bank.example.test:8443', 'https://bank.example.test:9443')).toBe(false);
  });

  it('authorizes HTTPS wildcard rules only in trusted code and exact origins in the page', () => {
    const cases: Array<[string, string, boolean]> = [
      ['https://*.ripplecore.app', 'https://staging.ripplecore.app', true],
      ['https://*.ripplecore.app', 'https://a.b.ripplecore.app', true],
      ['https://*.ripplecore.app', 'https://ripplecore.app', false],
      ['https://*.ripplecore.app', 'https://evilripplecore.app', false],
      ['https://*.ripplecore.app', 'https://ripplecore.app.evil.com', false],
      ['https://*.ripplecore.app', 'http://staging.ripplecore.app', false],
      ['http://*.ripplecore.app', 'http://staging.ripplecore.app', false],
      ['https://*.ripplecore.app:8443', 'https://staging.ripplecore.app:8443', true],
      ['https://*.ripplecore.app:8443', 'https://staging.ripplecore.app', false],
      ['https://*.ripplecore.app:443', 'https://staging.ripplecore.app', true],
      ['https://*.RIPPLECORE.APP', 'https://Staging.RIPPLECORE.APP', true],
      ['https://*.ripplecore.app', 'https://staging.ripplecore.app.', false],
      ['https://*.ripplecore.app.', 'https://staging.ripplecore.app', false],
      ['https://ripplecore.app.', 'https://ripplecore.app', false],
      ['https://*.bücher.example', 'https://shop.xn--bcher-kva.example', true],
      ['https://*.co.uk', 'https://login.co.uk', false],
      ...['co.id', 'co.ke', 'myshopify.com', 'duckdns.org', 'azurestaticapps.net',
        's3.us-east-1.amazonaws.com', 'github.io', 'vercel.app', 'surge.sh', 'storage.googleapis.com'].map((host): [string, string, boolean] =>
        [`https://*.${ host }`, `https://tenant.${ host }`, false]),
      ['https://*.ripplecore-synthetic.com', 'https://staging.ripplecore-synthetic.com', true],
      // RR-01: a wildcard under one tenant of a shared host stays inside that tenant.
      ['https://*.acme.surge.sh', 'https://app.acme.surge.sh', true],
      ['https://*.acme.surge.sh', 'https://evil.surge.sh', false],
      // R3-01: a nested private PSL suffix under a supplemental host stays a suffix.
      ['https://*.eu.pythonanywhere.com', 'https://tenant.eu.pythonanywhere.com', false],
      ['https://*.acme.eu.pythonanywhere.com', 'https://app.acme.eu.pythonanywhere.com', true],
      ['https://*.acme.eu.pythonanywhere.com', 'https://other.eu.pythonanywhere.com', false],
      ['https://*.ripplecore-synthetic.com', 'https://a..ripplecore-synthetic.com', false],
      ['https://*..ripplecore-synthetic.com', 'https://a.ripplecore-synthetic.com', false],
      ['https://*@a.ripplecore-synthetic.com', 'https://a.ripplecore-synthetic.com', false],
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
    expect(metadata.savedSiteIssue('https://*.co.uk')).toBe('saved site is a wildcard over a public suffix');
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'https://ripplecore.app')).toBe('different host');
    expect(metadata.siteMatchFailureReason('https://*.ripplecore.app', 'http://staging.ripplecore.app')).toBe('http not allowed');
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
      { uri: 'https://host.example.test:9443/app', match: 'host' },
      { uri: 'https://null.example.test/', match: null },
    ];

    expect(metadata.originsFromItemUris(uris)).toEqual([
      'https://default.example.test',
      'https://domain.example.test:8443',
      'https://*.domain.example.test:8443',
      'https://host.example.test:9443',
      'https://null.example.test',
    ]);
    expect(metadata.matchesHumanLoginSite('https://*.domain.example.test:8443', 'https://sub.domain.example.test:8443')).toBe(true);
  });

  it('reduces a credential-filled URL to its origin (path, query and fragment can carry credentials)', () => {
    expect(metadata.safeFilledDocumentUrl('https://login.example.test/u/synthetic-user/auth?user=synthetic&password=fixture#token'))
      .toBe('https://login.example.test');
    expect(metadata.safeFilledDocumentUrl('javascript:alert(1)')).toBe('');
  });

  it('checks full and historical credential values before truncating an item title', () => {
    const projector = new HumanWebsiteLoginAccountProjector(metadata);
    const resolver = new HumanWebsiteLoginResolver(metadata, access);
    const account = (name: string, history: string[]) => {
      const row = { id: '11111111-1111-4111-8111-111111111111', agent_policy: policy(), item_type: 'login', integration_ref: null } as any;
      const listing = resolver.forListing(row, {
        type: 'login', name, username: 'synthetic-user@example.test', password: 'current-password-marker',
        passwordHistory: history.map(password => ({ password })), uris: [{ uri: 'https://login.example.test' }], agentPolicy: policy(),
      } as any, 'qa-agent');
      return listing && projector.project(row, listing);
    };

    const activeSecret = 'current-password-marker';
    const historicalSecret = 'rotated-secret-marker-804a';
    expect(account(`${ 'x'.repeat(118) }${ activeSecret }`, [])?.properties.account_label).toBe('Saved login');
    expect(account(`old ${ historicalSecret }`, [historicalSecret])?.properties.account_label).toBe('Saved login');
  });
});
