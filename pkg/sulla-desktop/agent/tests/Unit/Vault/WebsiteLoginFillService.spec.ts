// SPDX-License-Identifier: GPL-2.0-or-later
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import type { LocalAuthorityHost } from '../../../../../../services/sulla-vault/src/localAuthority/LocalAuthorityHost';
import { LocalVaultError } from '../../../../../../services/sulla-vault/src/localAuthority/LocalVaultError';
import { WebsiteLoginFillService } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillService';

const username = 'vault-user-marker@example.test';
const password = 'vault-password-marker';

class WebsiteLoginFillActionReader {
  async read(action: { encryptedKey: string; iv: string; ciphertext: string }, privateKey: CryptoKey): Promise<Record<string, string>> {
    const key = await webcrypto.subtle.decrypt({ name: 'RSA-OAEP' }, privateKey, this.decode(action.encryptedKey));
    const aesKey = await webcrypto.subtle.importKey('raw', key, { name: 'AES-GCM' }, false, ['decrypt']);
    const plaintext = await webcrypto.subtle.decrypt({ name: 'AES-GCM', iv: this.decode(action.iv), tagLength: 128 }, aesKey, this.decode(action.ciphertext));
    return JSON.parse(new TextDecoder().decode(plaintext)) as Record<string, string>;
  }

  private decode(value: string): Uint8Array {
    return new Uint8Array(Buffer.from(value, 'base64url'));
  }
}

class InMemoryWebsiteLoginVaultHost {
  generation = 4;
  locked = false;
  readonly findCredential = vi.fn(async([ownerId, integrationRef]: unknown[]) => {
    if (ownerId !== 'user-1' || integrationRef !== 'website/account-17') return { rows: [], rowCount: 0 };
    return { rows: [{
      id: 'item-1', owner_user_id: 'user-1', collection_id: null, ciphertext: {}, encrypted_item_key: {},
      agent_policy: {}, revision: 1,
    }], rowCount: 1 };
  });
  readonly itemRepository = { findOwnedIntegrationCredential: this.findCredential };
  readonly requireDesktopIdentity = vi.fn();
  readonly requireKeys = vi.fn(() => {
    if (this.locked) throw new LocalVaultError('vault_locked', 423, 'Vault is locked');
    return { userId: 'user-1', userKey: new Uint8Array([1]), publicKey: '', privateKey: new Uint8Array([2]) };
  });
  readonly requireGeneration = vi.fn((generation: number) => {
    if (generation !== this.generation) throw new LocalVaultError('vault_locked', 423, 'Vault is locked');
  });
  readonly openItemText = vi.fn(async() => JSON.stringify({
    type: 'login',
    name: 'Synthetic website login',
    integration: {
      integrationId: 'website',
      accountId: 'account-17',
      properties: { username, password, website_url: 'https://login.example.test' },
    },
  }));

  async runSecurityOperation<T>(operation: () => Promise<T>): Promise<T> {
    return operation();
  }
}

class WebsiteLoginFillFixture {
  readonly host = new InMemoryWebsiteLoginVaultHost();
  readonly service = new WebsiteLoginFillService(this.host as unknown as LocalAuthorityHost);
  readonly reader = new WebsiteLoginFillActionReader();

  async keyPair(): Promise<CryptoKeyPair> {
    return webcrypto.subtle.generateKey({
      name: 'RSA-OAEP',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    }, false, ['encrypt', 'decrypt']);
  }
}

describe('WebsiteLoginFillService', () => {
  // risk: sign-in and secret egress across the vault boundary
  it('returns a renderer-encrypted action that decrypts to the saved login without serializing either secret', async() => {
    const fixture = new WebsiteLoginFillFixture();
    const pair = await fixture.keyPair();
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);
    const logs: unknown[][] = [];
    const collectLog = (...values: unknown[]) => logs.push(values);
    const logSpies = [
      vi.spyOn(console, 'log').mockImplementation(collectLog),
      vi.spyOn(console, 'warn').mockImplementation(collectLog),
      vi.spyOn(console, 'error').mockImplementation(collectLog),
    ];

    try {
      const action = await fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
        accountId: 'account-17',
        publicKey,
        tabOrigin: 'https://login.example.test',
        displayNameCandidate: 'Personal mail',
      });
      const opened = await fixture.reader.read(action, pair.privateKey);
      const serialized = JSON.stringify(action);

      expect(opened).toEqual({ username, password });
      expect(Object.keys(action).sort()).toEqual(['accountNameSafe', 'ciphertext', 'encryptedKey', 'iv', 'version']);
      expect(action.accountNameSafe).toBe(true);
      expect(serialized).not.toContain(username);
      expect(serialized).not.toContain(password);
      expect(action).not.toHaveProperty('username');
      expect(action).not.toHaveProperty('password');
      expect(JSON.stringify(logs)).not.toContain(username);
      expect(JSON.stringify(logs)).not.toContain(password);
      expect(fixture.host.requireDesktopIdentity).toHaveBeenCalledWith('sulla-desktop-approval', 'fixture-token');
      expect(fixture.host.requireGeneration).toHaveBeenCalledWith(4);
    } finally {
      logSpies.forEach(spy => spy.mockRestore());
    }
  });

  // risk: sign-in with a missing, empty, or unknown account
  it('refuses missing, empty, and unknown accounts without opening a credential', async() => {
    const fixture = new WebsiteLoginFillFixture();
    const pair = await fixture.keyPair();
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);

    await expect(fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: undefined as unknown as string, publicKey, tabOrigin: 'https://login.example.test',
    })).rejects.toMatchObject({ code: 'invalid_operation' });
    await expect(fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: '', publicKey, tabOrigin: 'https://login.example.test',
    })).rejects.toMatchObject({ code: 'invalid_operation' });
    await expect(fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: 'unknown-account', publicKey, tabOrigin: 'https://login.example.test',
    })).rejects.toMatchObject({ code: 'policy_denied' });

    expect(fixture.host.openItemText).not.toHaveBeenCalled();
  });

  // risk: sign-in — the vault rechecks host and port after opening the encrypted item.
  it('refuses a different canonical host before preparing the renderer action', async() => {
    const fixture = new WebsiteLoginFillFixture();
    const pair = await fixture.keyPair();
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);

    await expect(fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: 'account-17', publicKey, tabOrigin: 'https://evil.example.test',
    })).rejects.toMatchObject({ code: 'policy_denied' });
  });

  // risk: sign-in while the vault is locked
  it('does not access or return credentials while the vault is locked', async() => {
    const fixture = new WebsiteLoginFillFixture();
    fixture.host.locked = true;
    const pair = await fixture.keyPair();
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);

    await expect(fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: 'account-17', publicKey, tabOrigin: 'https://login.example.test',
    })).rejects.toMatchObject({ code: 'vault_locked', status: 423 });
    expect(fixture.host.findCredential).not.toHaveBeenCalled();
    expect(fixture.host.openItemText).not.toHaveBeenCalled();
  });

  // risk: credential egress through account metadata
  it('marks an account label unsafe when it contains the username, without returning the username', async() => {
    const fixture = new WebsiteLoginFillFixture();
    const pair = await fixture.keyPair();
    const publicKey = await webcrypto.subtle.exportKey('jwk', pair.publicKey);

    const action = await fixture.service.prepare('sulla-desktop-approval', 'fixture-token', {
      accountId: 'account-17',
      publicKey,
      tabOrigin: 'https://login.example.test',
      displayNameCandidate: `${ username } @ login.example.test`,
    });

    expect(action.accountNameSafe).toBe(false);
    expect(JSON.stringify(action)).not.toContain(username);
    expect(JSON.stringify(action)).not.toContain(password);
  });
});
