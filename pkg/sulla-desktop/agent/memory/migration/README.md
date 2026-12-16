# v7 subject memory → domain memory migration (`v7-subject-memory@1`)

Copies every v7 subject memory item (`subject_memory.items`) into the eight-domain store
(`multi_domain_observations` / `_revisions` / `_evidence`, migration 0193). It is versioned, idempotent and
reversible, and it only **reads** `subject_memory.*`.

| file | what it is |
|---|---|
| `sql/run.sql`, `sql/rollback.sql`, `sql/reconcile.sql` | psql scripts, one transaction each, safe with `psql -v ON_ERROR_STOP=1 -f`. **Generated**: do not edit by hand. |
| `Repositories/V7DomainMigrationSql.ts` | renders the three SQL bodies from the maps below (single source of truth) |
| `Repositories/V7DomainMigrationRepository.ts` | runs a body through `PostgresClient.transaction` |
| `V7DomainMigration.ts` | `run()` / `rollback()` / `reconcile()` for a later tool |
| `V7SubjectDomainMap.ts` | subject slug → domain table (data) |
| `V7ItemLabelMap.ts` | kind/ptype → label, label → noun, origin → level (data) |
| `V7DomainMigrationIdentity.ts` | version, `written_by` marker, ledger table, advisory lock |
| `V7DomainMigrationSqlFiles.ts` | writes `sql/*.sql` from the renderer |
| `../../database/migrations/0197_create_v7_domain_migration_ledger.ts` | ledger table (run.sql also creates it `IF NOT EXISTS`, so it works before an app rebuild) |

Regenerate the SQL after changing a map (any TS runner works), e.g.:

```sh
npx tsx -e "import fs from 'node:fs'; import { V7DomainMigrationSqlFiles } from './pkg/sulla-desktop/agent/memory/migration/V7DomainMigrationSqlFiles'; new V7DomainMigrationSqlFiles({ writeFile: (p, t) => fs.writeFileSync(p, t) }).writeTo('pkg/sulla-desktop/agent/memory/migration/sql')"
```

A map change on data that was already migrated needs a new version (`@2`) after rolling `@1` back; run.sql refuses
to mix (see *Guard*).

## What gets written

* **One revision + one evidence row per v7 item**, `written_by = 'migration:v7-subject-memory@1'`,
  `source_thread_id = source_conversation_id = 'v7:<item id>'`, `from_seq = to_seq = 0`, `source_agent_id = worker`,
  `created_at` = the v7 `ts`. Evidence text: v7 id, label, kind/ptype, subject slugs, origin, original date (UTC),
  skill, worker, always-on, why, supersedes/superseded_by, retirement, last change, ambiguity.
* **Content** = the v7 text; when the item is scoped to non-global subjects it is prefixed with their human titles
  and the label noun, the way writers write (`Sulla Desktop / Sulla VM (rule): …`). Skill items get
  `Skill <slug> (<noun>): …`. Global items are unprefixed. Content is not truncated (the live max is under 2,000).
* `content_hash` uses the same normalization as `MultiDomainObservationValidator.contentHash` (NFKC, collapse
  whitespace, trim, lower case, SHA-256).
* **Deterministic ids**: `uuid(md5('v7-subject-memory@1:<observation|revision|evidence>:<v7 id>'))` (observation
  keyed on the chain tail). Every insert is `ON CONFLICT DO NOTHING`, so a rerun inserts zero rows.
* **Ledger** `memory_v7_domain_migration_ledger`, unique on `(migration_version, v7_item_id)`: v7 id, chain tail,
  v7 state (live/superseded/tombstoned/retired), target domain, classification (current/history/ambiguous),
  ambiguity reason, observation/revision/evidence ids, migrated_at.

### Labels and level (`V7ItemLabelMap`)

| v7 kind / ptype | label | noun in content |
|---|---|---|
| any / do | DO | rule |
| any / dont | DON'T | rule |
| any / lesson | LESSON | lesson |
| any / direction | DECIDED | decision |
| any / preference | PREFER | preference |
| conclusion / (none) | TRUE | fact |
| policy / (none) | DO | rule |
| anything else | TRUE | fact |

`level = 'fact'` when origin is `user_stated` (Jonathon said it) or `seeded` (authored instructions); otherwise
`'inference'` (`observed_outcome`, `model_inferred`: v7 drew it from evidence). `basis = 'v7 <kind>/<ptype>, origin <origin>'`.

### Domains

1. `skill_slug` set → **skills**.
2. Scope exactly `{global}`: ptype `preference` → **human**; any other policy → **agent** (working agreements on
   how agents work for Jonathon); a conclusion whose text starts with Jonathon/He/His/Him → **human**, else **agent**.
3. Other scopes (`global` dropped when mixed with subjects): the domain of the subjects per `V7SubjectDomainMap`.
   Business/company areas with no software-project meaning → **business**; runtime substrate → **environment**;
   everything else → **projects**.
4. **Ambiguous** (never dropped): empty scope, a subject missing from the map, subjects that map to different
   domains, empty text, or a supersede cycle. Best-guess domain = the first mapped subject's domain (else projects,
   or agent for empty scope).

### History

* Chains follow `superseded_by` when it names a real item, else a successor's `supersedes` (this links 185 items
  that cloud sync tombstoned with `superseded_by = 'sync:tombstone'`). Every member becomes a revision of one
  observation keyed on the chain tail, ordered by `ts`, tail last and current; predecessors are non-current with
  `supersedes`/`superseded_by` pointers.
* Observation is **archived** (never current active memory) when its tail is: ambiguous
  (`archive_reason = 'migration:ambiguous'`), retired (`'v7-retired: <retired_reason>'`, archived_at = retired_ts),
  or superseded without a successor item (`'v7-superseded-without-successor: <superseded_by>'`, e.g. sync tombstones).
* Classification: `ambiguous` if the item itself is ambiguous; `current` if it is the tail of an active observation;
  otherwise `history`.

### Recover ambiguous items

```sql
SELECT l.v7_item_id, l.target_domain, l.ambiguity_reason, o.status, o.archive_reason, r.content
  FROM memory_v7_domain_migration_ledger l
  JOIN multi_domain_observation_revisions r ON r.revision_id = l.revision_id
  JOIN multi_domain_observations o ON o.observation_id = l.observation_id
 WHERE l.migration_version = 'v7-subject-memory@1' AND l.classification = 'ambiguous'
 ORDER BY l.ambiguity_reason, l.v7_item_id;
```

To keep one, re-home it with the normal writer tools (add in the right domain); archived rows stay as history.

## Guard

If the ledger already holds `@1` rows, run.sql recomputes the plan and raises unless every v7 item matches its
ledger row (same observation, revision, evidence, domain) and no ledger row lost its item. Unchanged data → the
rerun inserts 0. Changed v7 data (new/edited supersede links) → roll back, then rerun or bump the version.

## Rollback

Deletes only rows listed in the ledger for this version **and** whose `written_by` is the marker; never a row a
live writer wrote.

* Observation untouched by writers → its migration evidence, revisions and the observation are deleted.
* A writer **superseded** a migrated observation → migration revisions/evidence are deleted; the writer's revisions
  are renumbered from 1 (first one's `supersedes` cleared), the newest stays `is_current`, and
  `current_revision_id` is repaired. Writer evidence that pointed at a migration revision is moved to the first
  writer revision.
* A writer only **merged evidence** into a migrated observation (no writer revision) → that observation and its
  migration rows and ledger rows are **retained** (deleting would orphan the writer's evidence); reported as
  `observations_retained_for_writer_evidence`. Rerunning rollback is a no-op for them; run.sql then refuses until
  they are resolved by hand.
* Then the ledger rows for this version are deleted. Bookmarks and `memory_writer_inbox` are never touched.

## Live commands (manager)

Postgres runs in container `sulla_postgres` in the Sulla VM. From a checkout of this branch, through
`sulla meta/exec` (target vm) or a VM shell:

```sh
# 0. Restore point (data of the domain store, inbox and ledger; the ledger may not exist yet - pg_dump skips it).
#    Expect one warning about the circular revisions self-FK; the restore below uses --disable-triggers.
docker exec sulla_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --data-only \
  -t public.multi_domain_observations -t public.multi_domain_observation_revisions \
  -t public.multi_domain_observation_evidence -t public.multi_domain_observation_bookmarks \
  -t public.memory_writer_inbox -t public.memory_v7_domain_migration_ledger \
  -f /tmp/v7mig-restore-point.dump' && docker exec sulla_postgres ls -l /tmp/v7mig-restore-point.dump

# 1. Run, 2. reconcile (read only), rollback when needed
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/run.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/reconcile.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/rollback.sql
```

Last-resort restore from the dump (stop the writers first; this replaces all domain memory written since):

```sh
docker exec sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "TRUNCATE multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations, multi_domain_observation_bookmarks, memory_writer_inbox" -c "TRUNCATE memory_v7_domain_migration_ledger" && pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --data-only --disable-triggers /tmp/v7mig-restore-point.dump'
```
