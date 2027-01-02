// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { randomBytes, randomUUID } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { NobleCryptoPrimitives } from '@sulla/domain';
import { DEFAULT_AGENT_POLICY, decryptItemText, encryptItem, type AgentPolicy, type VaultItemPlaintext } from '@sulla/vault-crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DomainVaultSyncCodec } from '../../../../../../services/sulla-vault/src/browserEnvelope/DomainVaultSyncCodec';
import { SodiumCryptoPrimitives } from '../../../../../../services/sulla-vault/src/browserEnvelope/SodiumCryptoPrimitives';
import { loadSodium, type SyncRecord } from '../../../../../../services/sulla-vault/src/browserEnvelope/envelope';
import { itemRecordFields } from '../../../../../../services/sulla-vault/src/browserEnvelope/exportBuilder';
import { CloudVaultSyncRunner } from '../../../../../../services/sulla-vault/src/browserEnvelope/syncRunner';
import { PostgresPersonalItemRepository } from '../../../../../../services/sulla-vault/src/browserEnvelope/sync/repositories/PostgresPersonalItemRepository';
import type { Database } from '../../../../../../services/sulla-vault/src/db';

// Real Postgres schema (PGlite + the shipped migrations), real vault encryption, the real
// sync runner and record codec. AC6 needs real transaction/index semantics; a fake cannot
// detect an aborted transaction after a unique violation. No external database boots. Only Sulla Cloud's HTTP is faked, behind the authority port.
class EmbeddedDatabase {
  private readonly pglite = new PGlite();
  async setup(): Promise<void> {
    const dir = resolve(process.cwd(), 'services/sulla-vault/migrations');
    for (const file of (await readdir(dir)).filter(f => /^\d{3}_.+\.sql$/.test(f)).sort()) {
      await this.pglite.exec((await readFile(resolve(dir, file), 'utf8')).replace('CREATE EXTENSION IF NOT EXISTS pgcrypto;', ''));
    }
  }
  async query<T>(sql: string, values?: unknown[]) {
    if (!values?.length) {
      // PGlite's extended protocol takes one statement; the sync schema is several, so run parameterless SQL through exec.
      const results = await this.pglite.exec(sql) as unknown as Array<{ rows: T[]; affectedRows?: number }>;
      const last = results[results.length - 1] ?? { rows: [] as T[] };
      return { rows: last.rows, rowCount: last.affectedRows ?? last.rows.length };
    }
    const r = await this.pglite.query<T>(sql, values) as { rows: T[]; affectedRows?: number };
    return { rows: r.rows, rowCount: r.affectedRows ?? r.rows.length };
  }
  async connect() { return this; }
  release() {}
  close() { return this.pglite.close(); }
}

const database = new EmbeddedDatabase();
const HEAD_MAC = 'a'.repeat(43);
const agentsPolicy = (over: Partial<AgentPolicy> = {}): AgentPolicy => ({ ...DEFAULT_AGENT_POLICY, mode: 'agents', level: 'autofill', ...over });
const onlyMe = (): AgentPolicy => ({ ...DEFAULT_AGENT_POLICY });
const login = (name: string, agentPolicy: AgentPolicy): VaultItemPlaintext => ({ type: 'login', name, username: 'u', password: 'p', agentPolicy } as VaultItemPlaintext);

/** One local user + vault + Cloud, with helpers to seed local items and serve pulled records. */
class SyncRig {
  readonly userId = randomUUID();
  readonly vaultId = randomUUID();
  readonly userKey = randomBytes(32);
  readonly commits: Array<{ writes: Array<{ id: string; baseGeneration: number; record: SyncRecord }> }> = [];
  private served: SyncRecord[] = [];
  private codec!: DomainVaultSyncCodec;
  runner!: CloudVaultSyncRunner;

  async setup(): Promise<this> {
    const sodium = await loadSodium();
    const crypto = new SodiumCryptoPrimitives(sodium, new NobleCryptoPrimitives());
    this.codec = new DomainVaultSyncCodec(crypto, crypto);
    await database.query(`INSERT INTO users(id,email,login_hash_salt,login_hash_verifier,public_key,encrypted_private_key,encrypted_user_key,kdf) VALUES ($1,$2,$3,$4,'pk','{}'::jsonb,'{"ciphertext":"key"}'::jsonb,'{"alg":"test"}'::jsonb)`,
      [this.userId, `${ this.userId }@example.test`, Buffer.from('salt'), Buffer.from('verifier')]);
    this.runner = new CloudVaultSyncRunner(database as unknown as Database, this.authority(), { get: async() => this.codec } as never);
    await this.runner.status(); // creates the sync tables (ensureSyncSchema)
    await database.query(
      `INSERT INTO cloud_vault_sync_state(owner_user_id,vault_id,epoch,bundle_generation,head_seq,head_mac) VALUES ($1,$2,1,1,1,$3)`,
      [this.userId, this.vaultId, HEAD_MAC],
    );
    return this;
  }

  /** A local item that Cloud already holds at generation 1 and that has no local edits. */
  async seedSyncedItem(plaintext: VaultItemPlaintext, id = randomUUID()): Promise<string> {
    const sealed = await encryptItem(JSON.stringify(plaintext), this.userKey, { itemId: id, ownerId: this.userId });
    await database.query(
      `INSERT INTO items(id,owner_user_id,item_type,ciphertext,encrypted_item_key,agent_policy) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)`,
      [id, this.userId, plaintext.type, JSON.stringify(sealed.ciphertext), JSON.stringify(sealed.encryptedItemKey), JSON.stringify(plaintext.agentPolicy)],
    );
    const row = await this.item(id);
    const record = this.codec.buildRecord(itemRecordFields({ id, ciphertext: row.ciphertext, encrypted_item_key: row.encrypted_item_key } as never, { vaultId: this.vaultId, generation: 1 }), this.userKey);
    await database.query(
      `INSERT INTO cloud_vault_sync_records(owner_user_id,scope,record_id,generation,deleted,record_mac,local_revision) VALUES ($1,'personal',$2,1,false,$3,$4)`,
      [this.userId, id, record.mac, row.revision],
    );
    return id;
  }

  /** Cloud now holds generation 2 of `id` with this body; the next pull delivers it. */
  async cloudEdits(id: string, plaintext: VaultItemPlaintext): Promise<void> {
    const sealed = await encryptItem(JSON.stringify(plaintext), this.userKey, { itemId: id, ownerId: this.userId });
    const known = (await database.query<{ generation: string }>(`SELECT generation FROM cloud_vault_sync_records WHERE owner_user_id=$1 AND record_id=$2`, [this.userId, id])).rows[0];
    this.served = [this.codec.buildRecord(itemRecordFields({ id, ciphertext: sealed.ciphertext, encrypted_item_key: sealed.encryptedItemKey } as never, { vaultId: this.vaultId, generation: Number(known?.generation ?? 0) + 1 }), this.userKey)];
  }

  async hold(id: string): Promise<void> {
    const record = this.served.find(r => r.id === id)!;
    await database.query(`UPDATE cloud_vault_sync_records SET generation=$3,record_mac=$4,held_record=$5::jsonb,policy_review_pending=true WHERE owner_user_id=$1 AND record_id=$2`,
      [this.userId, id, record.generation, record.mac, JSON.stringify(record)]);
    this.served = [];
  }

  async markSyncedDeleted(id: string): Promise<void> {
    const record = this.codec.buildRecord({ id, vaultId: this.vaultId, scope: 'personal', kind: 'item', generation: 1, deleted: true }, this.userKey);
    await database.query(`UPDATE items SET deleted_at=now() WHERE id=$1`, [id]);
    await database.query(`UPDATE cloud_vault_sync_records SET deleted=true,record_mac=$2 WHERE record_id=$1`, [id, record.mac]);
  }

  async tombstone(id: string): Promise<void> {
    this.served = [this.codec.buildRecord({ id, vaultId: this.vaultId, scope: 'personal', kind: 'item', generation: 2, deleted: true } as never, this.userKey)];
  }

  pull() { return this.runner.pull('device-0001'); }

  /** The local human saves the item: new ciphertext, revision bumped (what localAuthority does). */
  async humanSaves(id: string, plaintext: VaultItemPlaintext): Promise<void> {
    const sealed = await encryptItem(JSON.stringify(plaintext), this.userKey, { itemId: id, ownerId: this.userId });
    await database.query(`UPDATE items SET ciphertext=$3::jsonb,encrypted_item_key=$4::jsonb,agent_policy=$5::jsonb,revision=revision+1 WHERE id=$1 AND owner_user_id=$2`,
      [id, this.userId, JSON.stringify(sealed.ciphertext), JSON.stringify(sealed.encryptedItemKey), JSON.stringify(plaintext.agentPolicy)]);
  }

  async item(id: string) {
    return (await database.query<{ revision: string; ciphertext: unknown; encrypted_item_key: unknown; agent_policy: AgentPolicy; deleted_at: string | null; integration_ref: string | null }>(
      `SELECT revision,ciphertext,encrypted_item_key,agent_policy,deleted_at,integration_ref FROM items WHERE id=$1 AND owner_user_id=$2`, [id, this.userId])).rows[0];
  }

  async plaintextOf(id: string): Promise<VaultItemPlaintext> {
    const row = await this.item(id);
    return JSON.parse(await decryptItemText({ version: 1, ciphertext: row.ciphertext as never, encryptedItemKey: row.encrypted_item_key as never }, this.userKey, { itemId: id, ownerId: this.userId })) as VaultItemPlaintext;
  }

  async syncRow(id: string) {
    return (await database.query<{ generation: string; policy_review_pending: boolean; held_record: unknown; local_revision: string | null }>(
      `SELECT generation,policy_review_pending,held_record,local_revision FROM cloud_vault_sync_records WHERE owner_user_id=$1 AND record_id=$2`, [this.userId, id])).rows[0];
  }

  async userRow() {
    return (await database.query<Record<string, unknown>>(`SELECT encrypted_user_key,kdf,public_key,encrypted_private_key FROM users WHERE id=$1`, [this.userId])).rows[0];
  }

  /** Commit what is pending; returns the writes Cloud received (empty when nothing is pending). */
  async commit(): Promise<Array<{ id: string; baseGeneration: number; record: SyncRecord }>> {
    const prepared = await this.runner.prepare('commit', 'device-0001');
    if ('idle' in prepared) return [];
    const sent = await this.runner.send(prepared.handle, { ts: Date.now(), signature: 'sig' });
    expect(sent.ok).toBe(true);
    return this.commits[this.commits.length - 1].writes;
  }

  private authority() {
    return {
      withUnlockedUserKey: async<T>(operation: (keys: { userId: string; userKey: Uint8Array; assertCurrent: () => void }) => Promise<T>) =>
        operation({ userId: this.userId, userKey: this.userKey, assertCurrent: () => undefined }),
      sullaCloudRequest: async(input: { method: string; path: string; body?: string }) => {
        if (input.path.includes('/bundle?')) return { status: 404, headers: {}, body: {} };
        if (input.path.includes('/commit')) {
          this.commits.push(JSON.parse(Buffer.from(input.body ?? '', 'base64').toString()));
          return { status: 200, headers: {}, body: {} };
        }
        const merged = new Map<string, SyncRecord>();
        const known = (await database.query<{ record_id: string; generation: string; deleted: boolean; record_mac: string }>(
          `SELECT record_id,generation,deleted,record_mac FROM cloud_vault_sync_records WHERE owner_user_id=$1`, [this.userId])).rows;
        for (const k of known) merged.set(k.record_id, { id: k.record_id, generation: Number(k.generation), deleted: k.deleted, mac: k.record_mac } as SyncRecord);
        for (const r of this.served) merged.set(r.id, r);
        const state = (await database.query<{head_seq: string; head_mac: string}>(`SELECT head_seq,head_mac FROM cloud_vault_sync_state WHERE owner_user_id=$1`, [this.userId])).rows[0];
        const head = this.codec.buildHead({ vaultId: this.vaultId, scope: 'personal', seq: Number(state.head_seq) + 1, records: merged.values(), prevHeadMac: state.head_mac }, this.userKey);
        return { status: 200, headers: {}, body: { head, records: this.served, nextCursor: '', syncPaused: false } };
      },
    };
  }
}

beforeAll(() => database.setup(), 60_000);
afterAll(() => database.close());

describe('personal Cloud auto-enable and legacy hold migration', () => {
  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it.each([
    ['new access', onlyMe(), agentsPolicy({ level: 'full' })],
    ['removed allow-list', agentsPolicy({ agents: ['agent-a'] }), agentsPolicy({ agents: [] })],
    ['expanded allow-list', agentsPolicy({ agents: ['agent-a'] }), agentsPolicy({ agents: ['agent-a', 'agent-b'] })],
  ])('applies %s directly without creating pending writes', async(_name, local, remote) => {
    const rig = await new SyncRig().setup();
    const id = await rig.seedSyncedItem(login('Synthetic', local));
    await rig.cloudEdits(id, login('Synced', remote));
    await rig.pull();
    expect((await rig.plaintextOf(id)).agentPolicy).toEqual(remote);
    expect((await rig.item(id)).agent_policy).toEqual(remote);
    expect(await rig.syncRow(id)).toMatchObject({ policy_review_pending: false, held_record: null });
    expect(await rig.runner.status()).toMatchObject({ policyReviewPending: 0, pendingChanges: 0 });
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it('creates a new agent-accessible item immediately', async() => {
    const rig = await new SyncRig().setup();
    const id = randomUUID();
    await rig.cloudEdits(id, login('New device', agentsPolicy()));
    await rig.pull();
    expect((await rig.plaintextOf(id)).agentPolicy).toEqual(agentsPolicy());
    expect(await rig.syncRow(id)).toMatchObject({ policy_review_pending: false, held_record: null });
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it('drains a pre-existing held record on an empty-delta pull', async() => {
    const rig = await new SyncRig().setup();
    const id = await rig.seedSyncedItem(login('Old', onlyMe()));
    await rig.cloudEdits(id, login('Restored', agentsPolicy()));
    await rig.hold(id);
    await rig.pull();
    expect((await rig.plaintextOf(id)).name).toBe('Restored');
    expect((await rig.item(id)).agent_policy).toEqual(agentsPolicy());
    expect(await rig.syncRow(id)).toMatchObject({ policy_review_pending: false, held_record: null });
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it('skips a mismatched held record without blocking another valid legacy drain', async() => {
    const rig = await new SyncRig().setup();
    const bad = await rig.seedSyncedItem(login('Bad', onlyMe()));
    const good = await rig.seedSyncedItem(login('Good', onlyMe()));
    for (const id of [bad, good]) {
      await rig.cloudEdits(id, login('Restored', agentsPolicy()));
      await rig.hold(id);
    }
    await database.query(`UPDATE cloud_vault_sync_records SET held_record=jsonb_set(held_record,'{mac}',to_jsonb(repeat('b',43))) WHERE record_id=$1`, [bad]);
    await rig.pull();
    expect((await rig.plaintextOf(bad)).name).toBe('Bad');
    expect((await rig.plaintextOf(good)).name).toBe('Restored');
    expect((await rig.syncRow(bad)).policy_review_pending).toBe(true);
    expect((await rig.syncRow(good)).policy_review_pending).toBe(false);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it.each(['claude-code', 'codex', 'anthropic', 'openai', 'grok', 'google', 'github', 'twilio', 'slack'])('restores %s account references without replacing a local selection', async(integrationId) => {
    const rig = await new SyncRig().setup();
    const id = randomUUID();
    const remote = { ...login('Account', agentsPolicy()), integration: { integrationId, accountId: 'synced-account', properties: {} } } as VaultItemPlaintext;
    await rig.cloudEdits(id, remote);
    await rig.pull();
    expect((await rig.item(id)).integration_ref).toBe(`${integrationId}/synced-account`);
    const active = async() => (await database.query<{active_account_id: string}>(`SELECT active_account_id FROM local_integration_state WHERE owner_user_id=$1 AND integration_id=$2`, [rig.userId, integrationId])).rows[0]?.active_account_id;
    expect(await active()).toBe('synced-account');
    await database.query(`UPDATE local_integration_state SET active_account_id='local-choice' WHERE owner_user_id=$1 AND integration_id=$2`, [rig.userId, integrationId]);
    await rig.cloudEdits(id, { ...remote, name: 'Updated' });
    await rig.pull();
    expect(await active()).toBe('local-choice');
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it.each(['crypto-wallet', 'crypto_wallet', 'wallet', 'sulla-cloud', 'sulla_cloud', 's3-backup', 's3_backup', 'nas-backup', 'nas_backup', 'clerk', 'apple_signin', 'apple-signin'])('excludes synthetic %s and encoded variants on pull', async(slug) => {
    const rig = await new SyncRig().setup();
    for (const integrationId of [slug, `%${slug.charCodeAt(0).toString(16)}${slug.slice(1)}`, `%25${slug.charCodeAt(0).toString(16)}${slug.slice(1)}`]) {
      const id = randomUUID();
      await rig.cloudEdits(id, { ...login('Excluded fixture', agentsPolicy()), integration: { integrationId, accountId: 'synthetic', properties: {} } } as VaultItemPlaintext);
      await rig.pull();
      expect(await rig.item(id)).toBeUndefined();
      const local = await rig.seedSyncedItem(login('Excluded local fixture', onlyMe()));
      await database.query(`UPDATE items SET integration_ref=$2,revision=revision+1 WHERE id=$1`, [local, `${integrationId}/${rig.userId}`]);
    }
    const forgedTypeId = randomUUID();
    await rig.cloudEdits(forgedTypeId, { ...login('Forged type fixture', onlyMe()), type: slug } as VaultItemPlaintext);
    await rig.pull();
    expect(await rig.item(forgedTypeId)).toBeUndefined();
    const repository = new PostgresPersonalItemRepository();
    expect(await repository.listLive(database as unknown as Database, rig.userId)).toEqual([]);
    expect(await repository.listForCommit(database as unknown as Database, rig.userId)).toEqual([]);
    expect((await rig.runner.status()).pendingChanges).toBe(0);
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it('does not upload backup-binding metadata or accept a forged backup payload', async() => {
    const rig = await new SyncRig().setup();
    const payload = { ...login('Backup fixture', onlyMe()), integration: { integrationId: 'github', accountId: 'synthetic', properties: { backup_kind: 'nas' } } } as VaultItemPlaintext;
    const local = await rig.seedSyncedItem(payload);
    await rig.humanSaves(local, payload);
    expect(await rig.commit()).toEqual([]);
    const remote = randomUUID();
    await rig.cloudEdits(remote, payload);
    await rig.pull();
    expect(await rig.item(remote)).toBeUndefined();
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it.each([false, true])('preserves a colliding local account (deleted=%s) without aborting pull', async(deleted) => {
    const rig = await new SyncRig().setup();
    const local = await rig.seedSyncedItem(login('Local', onlyMe()));
    await database.query(`UPDATE items SET integration_ref=$2 WHERE id=$1`, [local, `github/${rig.userId}`]);
    if (deleted) await rig.markSyncedDeleted(local);
    const id = randomUUID();
    await rig.cloudEdits(id, { ...login('Remote', agentsPolicy()), integration: { integrationId: 'github', accountId: rig.userId, properties: {} } } as VaultItemPlaintext);
    await rig.pull();
    expect((await rig.plaintextOf(id)).name).toBe('Remote');
    expect((await rig.item(local)).integration_ref).toBe(`github/${rig.userId}`);
    expect((await rig.item(id)).integration_ref).toBe(deleted ? `github/${rig.userId}` : null);
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can use synced model accounts and integrations on new devices without review gates.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC1–AC3, AC6
  // Catches: lost synced policy/account wiring, excluded data crossing sync, or a pull/push loop.
  it('deletes an unchanged item on a remote tombstone without pushing it back', async() => {
    const rig = await new SyncRig().setup();
    const id = await rig.seedSyncedItem(login('Removed elsewhere', onlyMe()));
    await rig.tombstone(id);
    await rig.pull();
    expect((await rig.item(id)).deleted_at).not.toBeNull();
    expect(await rig.commit()).toEqual([]);
  });

  // Story: Jonathon can sync ordinary accounts while per-device sealed credentials remain local.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC3, AC6
  // Catches: sealed row overwrites or conflict copies stealing canonical account references.
  it.each(['sulla-cloud', 'clerk'])('rejects forged ordinary payloads overwriting local %s rows', async(slug) => {
    const rig = await new SyncRig().setup();
    const id = await rig.seedSyncedItem(login('Device only', onlyMe()));
    await database.query(`UPDATE items SET integration_ref=$2 WHERE id=$1`, [id, `${slug}/${rig.userId}`]);
    await rig.cloudEdits(id, login('Forged overwrite', agentsPolicy()));
    await rig.pull();
    expect((await rig.plaintextOf(id)).name).toBe('Device only');
    expect((await rig.item(id)).integration_ref).toBe(`${slug}/${rig.userId}`);
    await rig.humanSaves(id, login('Local edit', onlyMe()));
    expect(await rig.commit()).toEqual([]);
    expect((await rig.runner.status()).pendingChanges).toBe(0);
  });

  // Story: Jonathon can sync ordinary accounts while per-device sealed credentials remain local.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC3, AC6
  // Catches: sealed row overwrites or conflict copies stealing canonical account references.
  it('keeps canonical integration wiring while preserving a conflicting local edit as a copy', async() => {
    const rig = await new SyncRig().setup();
    const payload = { ...login('Original', agentsPolicy()), integration: { integrationId: 'github', accountId: rig.userId, properties: {} } } as VaultItemPlaintext;
    const id = await rig.seedSyncedItem(payload);
    await database.query(`UPDATE items SET integration_ref=$2 WHERE id=$1`, [id, `github/${rig.userId}`]);
    await rig.humanSaves(id, { ...payload, name: 'Unsynced local edit' });
    await rig.cloudEdits(id, { ...payload, name: 'Remote edit' });
    await rig.pull();
    expect((await rig.plaintextOf(id)).name).toBe('Remote edit');
    expect((await rig.item(id)).integration_ref).toBe(`github/${rig.userId}`);
    const copies = (await database.query<{ id: string; integration_ref: string | null }>(`SELECT id,integration_ref FROM items WHERE owner_user_id=$1 AND id<>$2`, [rig.userId, id])).rows;
    expect(copies).toHaveLength(1);
    expect(copies[0].integration_ref).toBeNull();
    expect((await rig.plaintextOf(copies[0].id)).name).toBe('Unsynced local edit (conflict copy)');
  });


  // Story: Jonathon can pull colliding account records without aborting the transaction.
  // Asked: 2027-01-01 · Source: FEATURE-vault-sync-auto-enable-models.md AC6
  // Catches: a unique violation leaving the transaction aborted instead of saving the item without a ref.
  it('recovers an index collision at the repository SAVEPOINT and keeps the transaction usable', async() => {
    const rig = await new SyncRig().setup();
    const local = await rig.seedSyncedItem(login('Local owner', onlyMe()));
    const ref = `github/${rig.userId}`;
    await database.query(`UPDATE items SET integration_ref=$2 WHERE id=$1`, [local, ref]);
    const id = randomUUID();
    const body = login('Remote preserved', agentsPolicy());
    const sealed = await encryptItem(JSON.stringify(body), rig.userKey, { itemId: id, ownerId: rig.userId });
    const repository = new PostgresPersonalItemRepository();
    await database.query('BEGIN');
    try {
      const write = await repository.insertFromCloud(database as unknown as Database, rig.userId, id, body.type, sealed.ciphertext, sealed.encryptedItemKey, body.agentPolicy, ref);
      expect(write.integrationRefPersisted).toBe(false);
      expect((await rig.item(id)).integration_ref).toBeNull();
      expect((await rig.plaintextOf(id)).name).toBe('Remote preserved');
      expect((await rig.item(local)).integration_ref).toBe(ref);
      await database.query('COMMIT');
    } catch (error) {
      await database.query('ROLLBACK');
      throw error;
    }
  });

});
