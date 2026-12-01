// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient } from '../../database/PostgresClient';

import {
  SubjectMemoryNotCurrentError,
  SubjectMemoryNotFoundError,
  SubjectMemoryQuery,
  type SubjectMemoryClient,
  type SubjectMemoryDatabase,
  type SubjectMemoryEdit,
  type SubjectMemoryEditResult,
  type SubjectMemoryHit,
  type SubjectMemoryRetire,
  type SubjectMemoryRetireResult,
  type SubjectMemorySearch,
} from './SubjectMemoryRecords';

interface SkillRow {
  slug:             string;
  version_ts:       number | string;
  label:            string;
  trigger_when:     string;
  trigger_actions?: string[];
  trigger_phrases?: string[];
  body:             string;
  scope:            string[];
  status:           string;
  worker:           string | null;
  change_reason:    string | null;
}

interface SkillVersion {
  status:           'active' | 'retired';
  reason:           string;
  actor:            string;
  worker:           string;
  body:             string;
  scope?:           string[];
  /** Unset fields carry over from the newest version. */
  label?:           string;
  trigger_when?:    string;
  trigger_actions?: string[];
  trigger_phrases?: string[];
}

/**
 * Finds, soft-retires and edits subject-memory skills. Skills are versioned by
 * (slug, version_ts) and recall reads the newest version only when it is
 * active, so retiring appends a newer 'retired' tombstone version and a
 * replacement appends a newer active version. No version is ever changed or
 * deleted; the full history stays recoverable.
 */
export class SubjectMemorySkillRepository {
  static readonly ID_PREFIX = 'skill:';
  static readonly RETIRE_WORKER = 'memory/retire_item';
  static readonly EDIT_WORKER = 'memory/edit_item';
  private static readonly TEXT_PREVIEW = 1_000;

  constructor(
    private readonly database: SubjectMemoryDatabase = postgresClient,
    private readonly clock: () => number = () => Date.now(),
  ) {}

  static owns(id: string): boolean {
    return id.startsWith(SubjectMemorySkillRepository.ID_PREFIX);
  }

  async search(request: SubjectMemorySearch): Promise<SubjectMemoryHit[]> {
    const query = new SubjectMemoryQuery(request);
    const rows = await this.database.query<SkillRow>(
      `SELECT slug, version_ts, label, trigger_when, body, scope, status, worker, change_reason
         FROM subject_memory.skills_at($4)
        WHERE (slug = $5 OR (label || ' ' || trigger_when || ' ' || array_to_string(trigger_phrases, ' ') || ' ' || body) ILIKE ALL($1::text[]))
          AND ($2::text IS NULL OR $2 = ANY(scope))
          AND ($3::boolean OR status = 'active')
        ORDER BY (status = 'active') DESC, version_ts DESC, slug
        LIMIT $6`,
      [query.patterns, request.subject?.trim() || null, request.includeRetired === true, this.clock(), this.slugOf(query.exact), query.limit],
    );

    return rows.map(row => ({
      id:             `${ SubjectMemorySkillRepository.ID_PREFIX }${ row.slug }`,
      subject:        row.scope?.[0] ?? null,
      scope:          row.scope ?? [],
      kind:           'skill',
      ptype:          null,
      text:           `${ row.label }: ${ row.body }`.slice(0, SubjectMemorySkillRepository.TEXT_PREVIEW),
      created_at:     new Date(Number(row.version_ts)).toISOString(),
      retired:        row.status !== 'active',
      retired_reason: row.status === 'active' ? null : row.change_reason,
    }));
  }

  async retire(request: SubjectMemoryRetire): Promise<SubjectMemoryRetireResult> {
    const id = request.id.trim();
    const slug = this.slugOf(id);
    const reason = request.reason.trim();
    const actor = request.actor?.trim() || 'unknown-agent';
    if (!slug || !reason) throw new Error('id and reason are required');

    return this.database.transaction(async(client: SubjectMemoryClient): Promise<SubjectMemoryRetireResult> => {
      const latest = await this.lockLatest(client, slug, id);

      const replacementText = request.replacementText?.trim();
      const already = this.alreadyRetired(id, latest, replacementText);
      if (already) return already;

      const retiredTs = Math.max(this.clock(), Number(latest.version_ts) + 1);
      const worker = SubjectMemorySkillRepository.RETIRE_WORKER;
      await this.appendVersion(client, slug, retiredTs, { status: 'retired', reason, actor, worker, body: latest.body });

      let replacementTs: number | undefined;
      if (replacementText) {
        replacementTs = retiredTs + 1;
        await this.appendVersion(client, slug, replacementTs, { status: 'active', reason, actor, worker, body: replacementText });
      }

      return {
        status:        'retired',
        retired_id:    id,
        previous_text: latest.body,
        reason,
        retired_ts:    retiredTs,
        ...(replacementTs ? { replacement_id: id } : {}),
      };
    });
  }

  /** Edits by appending a newer active version; every earlier version stays. */
  async edit(request: SubjectMemoryEdit): Promise<SubjectMemoryEditResult> {
    const id = request.id.trim();
    const slug = this.slugOf(id);
    const reason = request.reason.trim();
    const actor = request.actor?.trim() || 'unknown-agent';
    if (!slug || !reason) throw new Error('id and reason are required');

    return this.database.transaction(async(client: SubjectMemoryClient): Promise<SubjectMemoryEditResult> => {
      const latest = await this.lockLatest(client, slug, id);
      if (latest.status !== 'active') throw new SubjectMemoryNotCurrentError(id, null);

      const next = {
        body:            request.text?.trim() || latest.body,
        scope:           request.scope?.length ? this.cleanList(request.scope) : latest.scope,
        label:           request.label?.trim() || latest.label,
        trigger_when:    request.trigger_when?.trim() || latest.trigger_when,
        trigger_actions: request.trigger_actions ? this.cleanList(request.trigger_actions) : latest.trigger_actions ?? [],
        trigger_phrases: request.trigger_phrases ? this.cleanList(request.trigger_phrases) : latest.trigger_phrases ?? [],
      };
      if (!this.differs(latest, next)) {
        throw new Error('Nothing to change: give a different text, scope, label or trigger (kind and why do not apply to skills)');
      }

      const ts = Math.max(this.clock(), Number(latest.version_ts) + 1);
      await this.appendVersion(client, slug, ts, { status: 'active', reason, actor, worker: SubjectMemorySkillRepository.EDIT_WORKER, ...next });
      return {
        status: 'edited', edited_id: id, new_id: id, previous_text: latest.body, text: next.body,
        previous_label: latest.label, label: next.label, reason, changed_by: actor, ts,
      };
    });
  }

  /** True when any editable field of the next version differs from the newest one. */
  private differs(latest: SkillRow, next: Required<Pick<SkillVersion, 'body' | 'scope' | 'label' | 'trigger_when' | 'trigger_actions' | 'trigger_phrases'>>): boolean {
    const sameList = (left: string[] = [], right: string[] = []) => left.join('\u0000') === right.join('\u0000');
    return next.body !== latest.body || next.label !== latest.label || next.trigger_when !== latest.trigger_when ||
      !sameList(next.scope, latest.scope) || !sameList(next.trigger_actions, latest.trigger_actions) || !sameList(next.trigger_phrases, latest.trigger_phrases);
  }

  private cleanList(values: string[]): string[] {
    return [...new Set(values.map(value => String(value).trim()).filter(Boolean))];
  }

  private async lockLatest(client: SubjectMemoryClient, slug: string, id: string): Promise<SkillRow> {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('subject_memory.skills:' || $1))", [slug]);
    const latest = await this.latest(client, slug);
    if (!latest) throw new SubjectMemoryNotFoundError(id);
    return latest;
  }

  private slugOf(id: string): string {
    return id.startsWith(SubjectMemorySkillRepository.ID_PREFIX) ? id.slice(SubjectMemorySkillRepository.ID_PREFIX.length).trim() : id.trim();
  }

  private async latest(client: SubjectMemoryClient, slug: string): Promise<SkillRow | undefined> {
    const found = await client.query(
      `SELECT slug, version_ts, label, trigger_when, trigger_actions, trigger_phrases, body, scope, status, worker, change_reason
         FROM subject_memory.skills WHERE slug = $1 ORDER BY version_ts DESC LIMIT 1`,
      [slug],
    );
    return found.rows[0] as SkillRow | undefined;
  }

  /** A retired tombstone, or the identical replacement this tool already wrote, makes a repeat call a no-op. */
  private alreadyRetired(id: string, latest: SkillRow, replacementText?: string): SubjectMemoryRetireResult | null {
    if (latest.status !== 'active') {
      return { status: 'already_retired', retired_id: id, previous_text: latest.body, reason: latest.change_reason ?? '', retired_ts: Number(latest.version_ts) };
    }
    if (replacementText && latest.worker === SubjectMemorySkillRepository.RETIRE_WORKER && latest.body === replacementText) {
      return { status: 'already_retired', retired_id: id, previous_text: latest.body, reason: latest.change_reason ?? '', retired_ts: Number(latest.version_ts) - 1, replacement_id: id };
    }
    return null;
  }

  /** Copies the newest version's label, triggers and scope (each unless given) into a new version, with audit. */
  private async appendVersion(client: SubjectMemoryClient, slug: string, versionTs: number, version: SkillVersion): Promise<void> {
    const written = await client.query(
      `INSERT INTO subject_memory.skills
         (slug, version_ts, label, trigger_when, trigger_actions, trigger_phrases, body, scope, strength, status, worker, changed_by, change_reason)
       SELECT slug, $2, coalesce($9::text, label), coalesce($10::text, trigger_when), coalesce($11::text[], trigger_actions),
              coalesce($12::text[], trigger_phrases), $3, coalesce($8::text[], scope), strength, $4, $5, $6, $7
         FROM subject_memory.skills WHERE slug = $1 ORDER BY version_ts DESC LIMIT 1
       RETURNING slug`,
      [
        slug, versionTs, version.body, version.status, version.worker, version.actor, version.reason, version.scope ?? null,
        version.label ?? null, version.trigger_when ?? null, version.trigger_actions ?? null, version.trigger_phrases ?? null,
      ],
    );
    if (!written.rows.length) throw new Error(`Could not write a new version of skill ${ slug }`);
  }
}
