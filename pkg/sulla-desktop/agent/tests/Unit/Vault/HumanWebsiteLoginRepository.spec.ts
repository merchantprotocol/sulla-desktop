// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it } from 'vitest';

import { PostgresVaultAuditLogRepository, PostgresVaultItemRepository } from '../../../../../../services/sulla-vault/src/repositories/PostgresVaultItemRepositories';
import { LegacyVaultDatabase } from '../../Support/LegacyVaultHarness';

const OWNER_ID = '11111111-1111-4111-8111-111111111301';
const OTHER_ID = '11111111-1111-4111-8111-111111111302';
const HUMAN_ITEM_ID = '22222222-2222-4222-8222-222222222301';
const AGENT_ITEM_ID = '22222222-2222-4222-8222-222222222302';
const TRASHED_ITEM_ID = '22222222-2222-4222-8222-222222222303';
const ORG_ID = '33333333-3333-4333-8333-333333333301';
const COLLECTION_ID = '44444444-4444-4444-8444-444444444301';
const COLLECTION_ITEM_ID = '55555555-5555-4555-8555-555555555301';
const FOLDER_ID = '66666666-6666-4666-8666-666666666301';
const AGENT_CREATED_ID = '77777777-7777-4777-8777-777777777301';

describe('PostgresVaultItemRepository website-login metadata query', () => {
  let database: LegacyVaultDatabase | undefined;

  afterEach(async() => {
    await database?.close();
    database = undefined;
  });

  it('includes personal human logins without refs but excludes agent-authored rows, collections, and trash', async() => {
    database = await new LegacyVaultDatabase().open();
    const db = database.db;
    const user = (id: string) => db.query(
      `INSERT INTO users(id,email,login_hash_salt,login_hash_verifier,public_key,encrypted_private_key,encrypted_user_key,kdf)
       VALUES ($1,$2,$3,$4,'pk','{}'::jsonb,'{"ciphertext":"key"}'::jsonb,'{"alg":"test"}'::jsonb)`,
      [id, `${ id }@example.test`, Buffer.from('salt'), Buffer.from('verifier')],
    );
    await user(OWNER_ID);
    await user(OTHER_ID);
    await db.query(`INSERT INTO folders(id,owner_user_id,encrypted_name) VALUES ($1,$2,'{"ciphertext":"folder"}'::jsonb)`, [FOLDER_ID, OWNER_ID]);
    await db.query(`INSERT INTO orgs(id,encrypted_name,created_by) VALUES ($1,'{"ciphertext":"org"}'::jsonb,$2)`, [ORG_ID, OWNER_ID]);
    await db.query(`INSERT INTO collections(id,org_id,encrypted_name,wrapped_collection_key) VALUES ($1,$2,'{"ciphertext":"collection"}'::jsonb,'{"ciphertext":"key"}'::jsonb)`, [COLLECTION_ID, ORG_ID]);

    const insertItem = (
      id: string, ownerId: string | null, collectionId: string | null, ref: string | null, folderId: string | null,
      deletedAt: string | null = null, updatedAt = '2026-01-01T00:00:00.000Z',
    ) => db.query(
      `INSERT INTO items(id,owner_user_id,collection_id,folder_id,item_type,ciphertext,encrypted_item_key,agent_policy,integration_ref,deleted_at,updated_at)
       VALUES ($1,$2,$3,$4,'login','{"ciphertext":"c"}'::jsonb,'{"ciphertext":"k"}'::jsonb,
         '{"mode":"agents","level":"autofill","agents":[],"sites":[],"expiresAt":null,"askFirst":false,"allowServerAgents":false}'::jsonb,$5,$6,$7)`,
      [id, ownerId, collectionId, folderId, ref, deletedAt, updatedAt],
    );
    // The vault's change-sequence trigger replaces supplied timestamps with now(); disable it only
    // while seeding this isolated fixture so repository ordering is tested with deterministic times.
    await db.query('ALTER TABLE items DISABLE TRIGGER items_change_seq');
    try {
      await insertItem(HUMAN_ITEM_ID, OWNER_ID, null, null, FOLDER_ID, null, '2026-02-02T00:00:00.000Z');
      await insertItem(AGENT_ITEM_ID, OWNER_ID, null, `website/item-${ HUMAN_ITEM_ID }`, null, null, '2026-02-01T00:00:00.000Z');
      await insertItem(AGENT_CREATED_ID, OWNER_ID, null, null, null, null, '2026-02-03T00:00:00.000Z');
      await insertItem(TRASHED_ITEM_ID, OWNER_ID, null, null, null, '2026-12-01T00:00:00.000Z');
      await insertItem(COLLECTION_ITEM_ID, null, COLLECTION_ID, null, null);
    } finally {
      await db.query('ALTER TABLE items ENABLE TRIGGER items_change_seq');
    }
    await new PostgresVaultAuditLogRepository(db).recordAgentCreated([OWNER_ID, AGENT_CREATED_ID, 'synthetic-pod', { agentId: 'synthetic-agent' }]);

    const repository = new PostgresVaultItemRepository(db);
    const all = await repository.listIntegrationMetadata<{ id: string; integration_ref: string | null }>([OWNER_ID, 'website', null]);
    expect(all.rows.map(row => row.id)).toEqual([HUMAN_ITEM_ID, AGENT_ITEM_ID]);
    expect(all.rows[0].integration_ref).toBeNull();

    const accountFiltered = await repository.listIntegrationMetadata<{ id: string }>([OWNER_ID, 'website', `item-${ HUMAN_ITEM_ID }`]);
    expect(accountFiltered.rows.map(row => row.id)).toEqual([HUMAN_ITEM_ID, AGENT_ITEM_ID]);
    const uniqueHandle = `item-${ HUMAN_ITEM_ID }-h${ HUMAN_ITEM_ID.replaceAll('-', '') }`;
    const collisionHandle = await repository.listIntegrationMetadata<{ id: string }>([OWNER_ID, 'website', uniqueHandle]);
    expect(collisionHandle.rows.map(row => row.id)).toEqual([HUMAN_ITEM_ID]);
    expect((await repository.findOwnedHumanWebsiteLogin<{ id: string }>([HUMAN_ITEM_ID, OWNER_ID])).rows).toHaveLength(1);
    expect((await repository.findOwnedHumanWebsiteLogin<{ id: string }>([AGENT_CREATED_ID, OWNER_ID])).rows).toHaveLength(0);
    expect((await repository.listIntegrationMetadata<{ id: string }>([OWNER_ID, 'website', `item-${ AGENT_CREATED_ID }`])).rows).toHaveLength(0);
    expect((await repository.findOwnedHumanWebsiteLogin([TRASHED_ITEM_ID, OWNER_ID])).rows).toHaveLength(0);
    expect((await repository.findOwnedHumanWebsiteLogin([AGENT_ITEM_ID, OWNER_ID])).rows).toHaveLength(0);
  });
});
