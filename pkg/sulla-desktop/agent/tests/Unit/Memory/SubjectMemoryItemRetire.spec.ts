// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SubjectMemoryItemRepository } from '@pkg/agent/app/Repositories/SubjectMemoryItemRepository';
import {
  SubjectMemoryNotCurrentError,
  SubjectMemoryNotFoundError,
  SubjectMemorySkillOnlyFieldError,
  type SubjectMemoryClient,
  type SubjectMemoryDatabase,
} from '@pkg/agent/app/Repositories/SubjectMemoryRecords';
import { SubjectMemorySkillRepository } from '@pkg/agent/app/Repositories/SubjectMemorySkillRepository';
import { V7DreamRepository } from '@pkg/agent/app/Repositories/V7DreamRepository';
import { up as up0133 } from '@pkg/agent/database/migrations/0133_create_v7_subject_memory';
import { up as up0135 } from '@pkg/agent/database/migrations/0135_seeded_subject_memory';
import { up as up0170 } from '@pkg/agent/database/migrations/0170_episode_checkin_supersede';
import { up as up0176 } from '@pkg/agent/database/migrations/0176_subject_memory_item_retire';
import { SubjectMemoryRetireService } from '@pkg/agent/memory/SubjectMemoryRetireService';

const NOW = 1_796_000_000_000;

/** Real Postgres semantics (triggers, current_items()) through the repository's database port. */
class PGliteSubjectMemory implements SubjectMemoryDatabase {
  constructor(readonly db: PGlite) {}

  async query<T = any>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params as any[])).rows;
  }

  transaction<T>(callback: (client: SubjectMemoryClient) => Promise<T>): Promise<T> {
    return this.db.transaction(tx => callback({
      query: async(sql: string, params: unknown[] = []) => {
        const result = await tx.query<any>(sql, params as any[]);
        return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
      },
    }));
  }

  async currentIds(): Promise<string[]> {
    return (await this.query<{ id: string }>('SELECT id FROM subject_memory.current_items() ORDER BY id')).map(row => row.id);
  }

  /** What skill recall loads: the newest version as of now, only when active. */
  async activeSkillBodies(): Promise<string[]> {
    return (await this.query<{ body: string }>(
      "SELECT body FROM subject_memory.skills_at((extract(epoch from now())*1000)::bigint) WHERE status='active' ORDER BY slug",
    )).map(row => row.body);
  }

  async row(id: string): Promise<Record<string, any> | undefined> {
    return (await this.query('SELECT * FROM subject_memory.items WHERE id = $1', [id]))[0];
  }
}

describe('SubjectMemoryItemRepository retire', () => {
  let db: PGlite;
  let store: PGliteSubjectMemory;
  let repository: SubjectMemoryItemRepository;

  beforeEach(async() => {
    db = new PGlite();
    for (const sql of [up0133, up0135, up0170, up0176]) await db.exec(sql);
    await db.exec(`
      INSERT INTO subject_memory.subjects (slug, kind, name) VALUES ('global', 'global', 'Global'), ('sulla', 'project', 'Sulla');
      INSERT INTO subject_memory.items (id, kind, ptype, text, scope, origin, ts, always_on) VALUES
        ('seed:approval-gate', 'policy', 'dont', 'Never send without an approval tap.', '{sulla}', 'seeded', ${ NOW - 5_000 }, true),
        ('seed:keep-short', 'policy', 'do', 'Keep replies short.', '{sulla}', 'seeded', ${ NOW - 5_000 }, false);
      INSERT INTO subject_memory.skills (slug, version_ts, label, trigger_when, body, scope, status, worker) VALUES
        ('hold-outward-actions', ${ NOW - 9_000 }, 'Hold outward actions', 'before sending', 'Wait for a tap before sending.', '{sulla}', 'active', 'v7-dreamer'),
        ('keep-going', ${ NOW - 9_000 }, 'Keep going', 'when blocked', 'Try another path.', '{sulla}', 'active', 'v7-dreamer');
    `);
    store = new PGliteSubjectMemory(db);
    repository = new SubjectMemoryItemRepository(store, undefined, () => NOW);
  });

  afterEach(async() => db?.close());

  it('drops a retired item out of current_items() and default search', async() => {
    // risk: data accuracy — a retired rule keeps being recalled into agent memory.
    await repository.retire({ id: 'seed:approval-gate', reason: 'Jonathon removed the approval gate' });

    expect(await store.currentIds()).toEqual(['seed:keep-short']);
    expect(await repository.search({ query: 'approval' })).toEqual([]);
    const withRetired = await repository.search({ query: 'approval', includeRetired: true });
    expect(withRetired).toMatchObject([{ id: 'seed:approval-gate', subject: 'sulla', retired: true, retired_reason: 'Jonathon removed the approval gate' }]);
  });

  it('keeps the retired row recoverable and is idempotent', async() => {
    // risk: irreversible data loss — retire must never delete the row or its history.
    const first = await repository.retire({ id: 'seed:approval-gate', reason: 'removed', actor: 'agent:sonnet-worker' });
    const again = await repository.retire({ id: 'seed:approval-gate', reason: 'removed twice' });

    expect(first).toMatchObject({ status: 'retired', previous_text: 'Never send without an approval tap.' });
    expect(again).toMatchObject({ status: 'already_retired', reason: 'removed', retired_ts: NOW });
    expect(await store.row('seed:approval-gate')).toMatchObject({
      text: 'Never send without an approval tap.', retired_reason: 'removed', retired_ts: NOW, retired_by: 'agent:sonnet-worker',
    });
    // Recoverable: clearing the markers makes the original item current again.
    await db.exec("UPDATE subject_memory.items SET retired_ts = NULL, retired_reason = NULL, superseded_ts = NULL WHERE id = 'seed:approval-gate'");
    expect(await store.currentIds()).toContain('seed:approval-gate');
    await expect(repository.retire({ id: 'missing', reason: 'x' })).rejects.toBeInstanceOf(SubjectMemoryNotFoundError);
  });

  it('stays retired even if a later seed or sync write clears superseded_ts', async() => {
    // risk: data accuracy — re-seeding or sync must not resurrect a retired rule.
    await repository.retire({ id: 'seed:approval-gate', reason: 'removed' });
    await db.exec("UPDATE subject_memory.items SET superseded_ts = NULL, superseded_by = NULL WHERE id = 'seed:approval-gate'");

    expect(await store.currentIds()).toEqual(['seed:keep-short']);
  });

  it('supersedes with a replacement in the same subject linked to the retired id', async() => {
    // risk: data accuracy — the corrected rule must replace the old one, not sit beside it.
    const result = await repository.retire({ id: 'seed:approval-gate', reason: 'gate removed', replacementText: 'Act on reversible work without asking.', replacementKind: 'do' });

    expect(result.replacement_id).toBe(`${ NOW }-retire-1`);
    expect(await store.row(result.replacement_id as string)).toMatchObject({
      supersedes: 'seed:approval-gate', scope: ['sulla'], ptype: 'do', text: 'Act on reversible work without asking.', always_on: true,
    });
    expect(await store.row('seed:approval-gate')).toMatchObject({ superseded_by: result.replacement_id, retired_reason: 'gate removed' });
    expect(await store.currentIds()).toEqual([result.replacement_id, 'seed:keep-short']);
    const evidence = await store.query('SELECT episode_id FROM subject_memory.evidence WHERE item_id = $1', [result.replacement_id]);
    expect(evidence).toEqual([{ episode_id: `${ NOW }-software-1` }]);
  });

  it('retires a skill through a newer version, keeps every version, and drops it from skill recall', async() => {
    // risk: data accuracy + data loss — a retired skill keeps loading into skills.md, or its history is destroyed.
    const memory = new SubjectMemoryRetireService(repository, new SubjectMemorySkillRepository(store, () => NOW));
    expect(await memory.search({ query: 'tap sending' })).toMatchObject([{ id: 'skill:hold-outward-actions', kind: 'skill', retired: false }]);

    const result = await memory.retire({ id: 'skill:hold-outward-actions', reason: 'gate removed' });

    expect(result).toMatchObject({ status: 'retired', previous_text: 'Wait for a tap before sending.' });
    expect(await store.activeSkillBodies()).toEqual(['Try another path.']);
    expect(await memory.search({ query: 'tap sending' })).toEqual([]);
    expect(await store.query("SELECT version_ts, status, body, change_reason FROM subject_memory.skills WHERE slug = 'hold-outward-actions' ORDER BY version_ts")).toEqual([
      { version_ts: NOW - 9_000, status: 'active', body: 'Wait for a tap before sending.', change_reason: null },
      { version_ts: NOW, status: 'retired', body: 'Wait for a tap before sending.', change_reason: 'gate removed' },
    ]);
    expect(await memory.retire({ id: 'skill:hold-outward-actions', reason: 'again' })).toMatchObject({ status: 'already_retired', reason: 'gate removed' });
  });

  it('edits by superseding: old version leaves recall but stays in the table, with who and why recorded', async() => {
    // risk: data accuracy + audit — an edit overwrites history, leaves both versions in recall, or loses who/why.
    const result = await repository.edit({ id: 'seed:keep-short', reason: 'Jonathon wants one-line replies', text: 'Keep replies to one line.', kind: "DON'T", actor: 'agent:sonnet-worker job:j1' });

    expect(result).toMatchObject({ status: 'edited', edited_id: 'seed:keep-short', new_id: `${ NOW }-edit-1`, previous_text: 'Keep replies short.' });
    expect(await store.currentIds()).toEqual([result.new_id, 'seed:approval-gate']);
    expect(await store.row('seed:keep-short')).toMatchObject({ text: 'Keep replies short.', superseded_by: result.new_id, superseded_ts: NOW });
    expect(await store.row(result.new_id)).toMatchObject({
      text: 'Keep replies to one line.', ptype: 'dont', kind: 'policy', scope: ['sulla'], always_on: false, supersedes: 'seed:keep-short',
      ts: NOW, changed_by: 'agent:sonnet-worker job:j1', change_reason: 'Jonathon wants one-line replies',
    });
    await expect(repository.edit({ id: 'seed:keep-short', reason: 'again', text: 'x' })).rejects.toBeInstanceOf(SubjectMemoryNotCurrentError);
    await expect(repository.edit({ id: result.new_id, reason: 'noop', text: 'Keep replies to one line.' })).rejects.toThrow('Nothing to change');
  });

  it('keeps an edited item\'s old version out of the dream window', async() => {
    // risk: data accuracy — the dreamer re-learns a rule the human already corrected.
    const result = await repository.edit({ id: 'seed:keep-short', reason: 'one-line replies', text: 'Keep replies to one line.' });

    const batch = await new V7DreamRepository(store as any).loadWindow({ fromTs: NOW - 10_000, toTs: NOW + 1 }, { episodes: 10, items: 10 });

    const texts = batch.items.map(item => item.text);
    expect(texts).toContain('Keep replies to one line.');
    expect(texts).not.toContain('Keep replies short.');
    expect(batch.items.map(item => item.id)).toEqual(['seed:approval-gate', result.new_id]);
  });

  describe('editing a skill\'s title and triggers', () => {
    const versions = (slug: string) => store.query(
      `SELECT version_ts, status, label, trigger_when, trigger_actions, trigger_phrases, body, worker, changed_by, change_reason
         FROM subject_memory.skills WHERE slug = $1 ORDER BY version_ts`,
      [slug],
    );
    /** What skill recall loads: label and trigger of the newest active version. */
    const recalled = (slug: string) => store.query(
      "SELECT label, trigger_when FROM subject_memory.skills_at((extract(epoch from now())*1000)::bigint) WHERE status='active' AND slug = $1",
      [slug],
    );

    beforeEach(async() => {
      await db.exec(`UPDATE subject_memory.skills SET trigger_actions = '{send message}', trigger_phrases = '{send it}' WHERE slug = 'hold-outward-actions'`);
    });

    it('retitles a skill as a new active version that keeps the body and triggers, and recall shows the new title', async() => {
      // risk: data accuracy + audit — the stale title keeps surfacing in recall, the body/triggers are lost, or history is overwritten.
      let resets = 0;
      const memory = new SubjectMemoryRetireService(repository, new SubjectMemorySkillRepository(store, () => NOW), () => resets++);

      const result = await memory.edit({ id: 'skill:hold-outward-actions', reason: 'title out of date', label: 'Act, then report', actor: 'agent:sonnet-worker job:j2' });

      expect(result).toMatchObject({
        status: 'edited', edited_id: 'skill:hold-outward-actions', previous_label: 'Hold outward actions', label: 'Act, then report',
        text: 'Wait for a tap before sending.', changed_by: 'agent:sonnet-worker job:j2', ts: NOW,
      });
      expect(await versions('hold-outward-actions')).toEqual([
        {
          version_ts: NOW - 9_000, status: 'active', label: 'Hold outward actions', trigger_when: 'before sending', trigger_actions: ['send message'],
          trigger_phrases: ['send it'], body: 'Wait for a tap before sending.', worker: 'v7-dreamer', changed_by: null, change_reason: null,
        },
        {
          version_ts: NOW, status: 'active', label: 'Act, then report', trigger_when: 'before sending', trigger_actions: ['send message'],
          trigger_phrases: ['send it'], body: 'Wait for a tap before sending.', worker: 'memory/edit_item', changed_by: 'agent:sonnet-worker job:j2', change_reason: 'title out of date',
        },
      ]);
      expect(await recalled('hold-outward-actions')).toEqual([{ label: 'Act, then report', trigger_when: 'before sending' }]);
      expect(await memory.search({ query: 'tap sending' })).toMatchObject([{ id: 'skill:hold-outward-actions', text: 'Act, then report: Wait for a tap before sending.' }]);
      expect(resets).toBe(1);
      await expect(memory.edit({ id: 'skill:hold-outward-actions', reason: 'noop', label: 'Act, then report' })).rejects.toThrow('Nothing to change');
    });

    it('changes trigger_when and replaces trigger lists while keeping the title and body', async() => {
      // risk: data accuracy — a trigger edit drops the title or body, or leaves the old trigger in recall.
      const skills = new SubjectMemorySkillRepository(store, () => NOW);

      await skills.edit({
        id: 'skill:hold-outward-actions', reason: 'fires too late', trigger_when: 'before any outward action', trigger_phrases: ['post it', ' post it ', ''], trigger_actions: [],
      });

      expect((await versions('hold-outward-actions'))[1]).toMatchObject({
        label: 'Hold outward actions', trigger_when: 'before any outward action', trigger_actions: [], trigger_phrases: ['post it'],
        body: 'Wait for a tap before sending.', change_reason: 'fires too late', worker: 'memory/edit_item',
      });
      expect(await recalled('hold-outward-actions')).toEqual([{ label: 'Hold outward actions', trigger_when: 'before any outward action' }]);
      expect(await skills.search({ query: 'post it' })).toMatchObject([{ id: 'skill:hold-outward-actions', retired: false }]);
    });

    it('refuses a title or trigger for an item that is not a skill and writes nothing', async() => {
      // risk: data accuracy — a skill-only field is silently ignored and the caller thinks the item was retitled.
      const memory = new SubjectMemoryRetireService(repository, new SubjectMemorySkillRepository(store, () => NOW));

      await expect(memory.edit({ id: 'seed:keep-short', reason: 'retitle', label: 'Short replies' })).rejects.toBeInstanceOf(SubjectMemorySkillOnlyFieldError);
      await expect(memory.edit({ id: 'seed:keep-short', reason: 'retitle', text: 'Keep it short.', trigger_when: 'always' })).rejects.toThrow('trigger_when only apply to skills');
      expect(await store.currentIds()).toEqual(['seed:approval-gate', 'seed:keep-short']);
      expect(await store.row('seed:keep-short')).toMatchObject({ text: 'Keep replies short.', superseded_by: null });
    });
  });
});
