// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { hashRoutineDefinition } from '@pkg/agent/database/models/WorkflowModel';
import { PublishedWorkflowProjectionRepository } from '@pkg/agent/database/repositories/PublishedWorkflowProjectionRepository';

const FILE_ID = '6c6bc5bd-80ee-492e-b090-1b2f2735dbc0';
const VERSION_V1 = '99786748-b1a9-4765-bfe7-5bd05e0f146b';
const VERSION_V2 = '0f6e1a52-6d7b-4c1e-9a43-2f1d8b0c7e11';

const WORKFLOWS_SCHEMA = `
  CREATE TABLE workflows (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    version TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    definition JSONB NOT NULL DEFAULT '{}'::jsonb,
    enabled BOOLEAN NOT NULL DEFAULT TRUE,
    source_kind TEXT NOT NULL DEFAULT 'user',
    user_edited BOOLEAN NOT NULL DEFAULT FALSE,
    system BOOLEAN NOT NULL DEFAULT FALSE,
    content_hash TEXT,
    use_case_file_id UUID,
    use_case_version_id UUID,
    owner_issuer TEXT,
    owner_subject TEXT,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  );
`;

describe('PublishedWorkflowProjectionRepository', () => {
  let db: PGlite;

  const client = {
    query: async(sql: string, params?: unknown[]) => {
      const result = await db.query<Record<string, unknown>>(sql, params);
      return { rows: result.rows };
    },
  };

  const reader = {
    queryOne: async<T = Record<string, unknown>>(sql: string, params?: unknown[]) => {
      const result = await db.query<T>(sql, params);
      return result.rows[0] ?? null;
    },
  };

  const repository = new PublishedWorkflowProjectionRepository(reader);

  beforeAll(async() => {
    db = new PGlite();
    await db.exec(WORKFLOWS_SCHEMA);
  }, 60_000);

  afterAll(async() => {
    await db?.close();
  });

  beforeEach(async() => {
    await db.exec('TRUNCATE workflows');
  });

  // Story: Jonathon's approved Files workflow projects into production with a canonical content_hash, including adopting an unedited marketplace routine
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3824
  // Catches: approved user or unedited marketplace workflows failing projection, missing content_hash, or leaving stale version/definition data behind
  it('projects approved user and unedited marketplace workflows with canonical content_hash', async() => {
    const manifestV1 = { id: 'daily-digest', name: 'Daily Digest', nodes: [{ id: 't1' }], edges: [] };
    await repository.upsert(client, {
      slug: 'daily-digest',
      name: 'Daily Digest',
      description: 'First approved revision',
      version: '1.0.0',
      manifest: manifestV1,
      fileId: FILE_ID,
      versionId: VERSION_V1,
    });

    const inserted = (await db.query('SELECT * FROM workflows WHERE id=$1', ['daily-digest'])).rows[0] as Record<string, unknown>;
    expect(inserted).toMatchObject({
      id: 'daily-digest',
      name: 'Daily Digest',
      description: 'First approved revision',
      version: '1.0.0',
      status: 'production',
      enabled: true,
      source_kind: 'user',
      user_edited: false,
      use_case_file_id: FILE_ID,
      use_case_version_id: VERSION_V1,
      content_hash: hashRoutineDefinition(manifestV1),
      owner_issuer: 'urn:sulla:desktop',
      owner_subject: 'local-owner',
      definition: manifestV1,
    });

    await db.query(
      `INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind,user_edited,system)
       VALUES ('market-routine','Old Marketplace','Old desc','0.1.0','draft','{"nodes":[],"edges":[]}'::jsonb,FALSE,'marketplace',FALSE,FALSE)`,
    );
    const manifestV2 = { id: 'market-routine', name: 'Approved Marketplace', nodes: [{ id: 's1' }], edges: [] };

    await repository.upsert(client, {
      slug: 'market-routine',
      name: 'Approved Marketplace',
      description: 'Promoted from Files',
      version: '2.0.0',
      manifest: manifestV2,
      fileId: FILE_ID,
      versionId: VERSION_V2,
    });

    const updated = (await db.query('SELECT * FROM workflows WHERE id=$1', ['market-routine'])).rows[0] as Record<string, unknown>;
    expect(updated).toMatchObject({
      id: 'market-routine',
      name: 'Approved Marketplace',
      status: 'production',
      enabled: true,
      source_kind: 'user',
      user_edited: false,
      use_case_file_id: FILE_ID,
      use_case_version_id: VERSION_V2,
      content_hash: hashRoutineDefinition(manifestV2),
      owner_issuer: 'urn:sulla:desktop',
      owner_subject: 'local-owner',
      definition: manifestV2,
    });
  });

  // Story: Jonathon's workflow projection preserves existing owner metadata on updates and accurately detects already-indexed production versions
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4352 MF-7
  // Catches: workflow re-projection overwriting non-null owner_issuer/owner_subject or misreporting whether a published routine version is already indexed
  it('preserves existing owner metadata via COALESCE and detects indexed production versions with isVersionIndexed', async() => {
    await db.query(
      `INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind,user_edited,system,owner_issuer,owner_subject)
       VALUES ('owned-flow','Owned Flow','Before','1.0.0','draft','{"nodes":[],"edges":[]}'::jsonb,FALSE,'user',FALSE,FALSE,'urn:sulla:cloud','owner-42')`,
    );

    const manifest = { id: 'owned-flow', name: 'Owned Flow v2', nodes: [{ id: 'n1' }], edges: [] };
    await repository.upsert(client, {
      slug: 'owned-flow',
      name: 'Owned Flow v2',
      description: 'After',
      version: '2.0.0',
      manifest,
      fileId: FILE_ID,
      versionId: VERSION_V1,
    });

    const row = (await db.query('SELECT owner_issuer,owner_subject,status,use_case_file_id,use_case_version_id FROM workflows WHERE id=$1', ['owned-flow'])).rows[0];
    expect(row).toEqual({
      owner_issuer: 'urn:sulla:cloud',
      owner_subject: 'owner-42',
      status: 'production',
      use_case_file_id: FILE_ID,
      use_case_version_id: VERSION_V1,
    });

    await expect(repository.isVersionIndexed('owned-flow', FILE_ID, VERSION_V1)).resolves.toBe(true);
    await expect(repository.isVersionIndexed('owned-flow', FILE_ID, VERSION_V2)).resolves.toBe(false);
    await expect(repository.isVersionIndexed('owned-flow', '00000000-0000-4000-8000-000000000099', VERSION_V1)).resolves.toBe(false);
    await expect(repository.isVersionIndexed('missing-flow', FILE_ID, VERSION_V1)).resolves.toBe(false);

    await db.query(`UPDATE workflows SET status='archive' WHERE id='owned-flow'`);
    await expect(repository.isVersionIndexed('owned-flow', FILE_ID, VERSION_V1)).resolves.toBe(false);
  });

  // Story: Jonathon's locked system routines cannot be overwritten by a same-slug Files workflow publication
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3824
  // Catches: Files projection clobbering a locked core routine (system=true or source_kind='system') instead of throwing an actionable refusal
  it.each([
    ['system=true', true, 'user'],
    ["source_kind='system'", false, 'system'],
  ] as const)('refuses and preserves a locked system routine (%s)', async(_label, isSystem, sourceKind) => {
    const originalDef = { id: 'core-dreaming', name: 'Core Dreaming', nodes: [{ id: 'core' }], edges: [] };
    await db.query(
      `INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind,user_edited,system,content_hash)
       VALUES ('core-dreaming','Core Dreaming','Bundled','1.0.0','production',$1::jsonb,TRUE,$2,FALSE,$3,'original-hash')`,
      [JSON.stringify(originalDef), sourceKind, isSystem],
    );

    await expect(repository.upsert(client, {
      slug: 'core-dreaming',
      name: 'Hijacked Core',
      description: 'Should not apply',
      version: '9.9.9',
      manifest: { id: 'core-dreaming', nodes: [], edges: [] },
      fileId: FILE_ID,
      versionId: VERSION_V1,
    })).rejects.toThrow('workflows/core-dreaming is a locked system routine and was preserved; the approved Files version was not applied');

    const preserved = (await db.query('SELECT name,version,definition,content_hash,use_case_file_id FROM workflows WHERE id=$1', ['core-dreaming'])).rows[0];
    expect(preserved).toEqual({
      name: 'Core Dreaming',
      version: '1.0.0',
      definition: originalDef,
      content_hash: 'original-hash',
      use_case_file_id: null,
    });
  });

  // Story: Jonathon's owner-edited marketplace routines are preserved instead of overwritten by Files workflow projection
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3824
  // Catches: Files projection wiping local edits on a marketplace workflow (source_kind='marketplace' AND user_edited=true)
  it('refuses and preserves an owner-edited marketplace routine', async() => {
    const editedDef = { id: 'edited-market', name: 'Custom Edited', nodes: [{ id: 'custom' }], edges: [] };
    await db.query(
      `INSERT INTO workflows(id,name,description,version,status,definition,enabled,source_kind,user_edited,system,content_hash)
       VALUES ('edited-market','Custom Edited','Owner tweaks','1.2.0','production',$1::jsonb,TRUE,'marketplace',TRUE,FALSE,'owner-hash')`,
      [JSON.stringify(editedDef)],
    );

    await expect(repository.upsert(client, {
      slug: 'edited-market',
      name: 'Unedited Files Version',
      description: 'Should not overwrite',
      version: '1.3.0',
      manifest: { id: 'edited-market', nodes: [], edges: [] },
      fileId: FILE_ID,
      versionId: VERSION_V1,
    })).rejects.toThrow('workflows/edited-market has owner edits to its marketplace definition and was preserved; the approved Files version was not applied');

    const preserved = (await db.query('SELECT name,definition,source_kind,user_edited,content_hash,use_case_file_id FROM workflows WHERE id=$1', ['edited-market'])).rows[0];
    expect(preserved).toEqual({
      name: 'Custom Edited',
      definition: editedDef,
      source_kind: 'marketplace',
      user_edited: true,
      content_hash: 'owner-hash',
      use_case_file_id: null,
    });
  });
});
