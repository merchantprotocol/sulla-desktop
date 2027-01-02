// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { CloudVaultSyncRunner } from '../src/browserEnvelope/syncRunner.js';

const USER_ID = '00000000-0000-4000-8000-000000000001';
const ITEM_ID = '00000000-0000-4000-8000-000000000002';

function runnerHarness() {
  const database = { query: vi.fn(async() => ({ rows: [], rowCount: 0 })) };
  const client = { query: vi.fn(async() => ({ rows: [], rowCount: 0 })) };
  const state = {
    vault_id: 'synthetic-vault', user_id: USER_ID, head_seq: 0, head_mac: 'synthetic-prior-head', epoch: 1, bundle_generation: 0,
  };
  const policy = { mode: 'agents', level: 'autofill', agents: ['synthetic-agent'], sites: [] };
  const localItem = {
    id: ITEM_ID, revision: 1, deleted_at: null, ciphertext: 'synthetic-old-ciphertext',
    encrypted_item_key: 'synthetic-old-key', agent_policy: policy,
  };
  const repositories = {
    state: {
      find: vi.fn(async() => state),
      advancePulledHead: vi.fn(async() => undefined),
    },
    records: {
      known: vi.fn(async() => new Map([[ITEM_ID, {
        record_id: ITEM_ID, generation: 0, deleted: false, record_mac: 'synthetic-old-record', local_revision: 1,
      }]])),
      remember: vi.fn(async() => undefined),
    },
    items: {
      lockForApply: vi.fn(async() => localItem),
      replaceFromCloud: vi.fn(async() => ({ revision: '2', integrationRefPersisted: false })),
    },
    audit: { record: vi.fn(async() => undefined) },
    transaction: {
      run: async(_db: unknown, operation: (transactionClient: never) => Promise<unknown>) => operation(client as never),
    },
  };
  const authority = {
    invalidateCredentialReads: vi.fn(),
    withUnlockedUserKey: async <T>(operation: (keys: { userId: string; userKey: Uint8Array; assertCurrent(): void }) => Promise<T>) =>
      operation({ userId: USER_ID, userKey: new Uint8Array([1, 2, 3]), assertCurrent: vi.fn() }),
    sullaCloudRequest: vi.fn(async({ path }: { path: string }) => {
      if (path.includes('/bundle?')) return { status: 404, headers: {}, body: {} };
      return {
        status: 200,
        headers: {},
        body: {
          head: { seq: 1, mac: 'synthetic-head' },
          records: [{
            id: ITEM_ID, generation: 1, deleted: false, mac: 'synthetic-record',
            item: { ciphertext: 'synthetic-new-ciphertext', encryptedItemKey: 'synthetic-new-key' },
          }],
          nextCursor: '',
        },
      };
    }),
  };
  const codec = {
    verifyBundle: vi.fn(), verifyRecord: vi.fn(), verifyHead: vi.fn(),
    decryptItem: vi.fn(() => JSON.stringify({
      type: 'login', name: 'Synthetic login', username: 'synthetic-user',
      agentPolicy: policy,
    })),
  };
  const runner = new CloudVaultSyncRunner(
    database as never,
    authority as never,
    { get: async() => codec } as never,
    repositories as never,
  );
  return { runner, authority, repositories };
}

describe('Cloud Vault sync credential cache invalidation', () => {
  // Story: Jonathon can use synced credentials immediately on a new device.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC4
  // Catches: credential reads serving stale values after a successful pull.
  it('invalidates both before and after applying pulled credential changes', async() => {
    // risk: credential custody — a successful Cloud apply cannot leave a broker read serving the pre-sync row.
    const { runner, authority, repositories } = runnerHarness();

    await expect(runner.pull('synthetic-device')).resolves.toMatchObject({ applied: 1, headSeq: 1 });
    expect(authority.invalidateCredentialReads).toHaveBeenCalledTimes(2);
    expect(repositories.items.replaceFromCloud).toHaveBeenCalledOnce();
  });

  it('invalidates around both held approve and held reject decisions', async() => {
    // risk: authorization — neither held-decision path may leave cached credential rows after its transaction boundary.
    for (const decision of ['heldApprove', 'heldReject'] as const) {
      const { runner, authority } = runnerHarness();
      await expect(runner[decision](ITEM_ID)).rejects.toMatchObject({ code: 'not_held', status: 404 });
      expect(authority.invalidateCredentialReads).toHaveBeenCalledTimes(2);
    }
  });
});
