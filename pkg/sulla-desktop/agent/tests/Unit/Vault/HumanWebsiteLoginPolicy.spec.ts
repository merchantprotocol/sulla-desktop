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
      'https://host.example.test:9443',
      'https://null.example.test',
    ]);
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
