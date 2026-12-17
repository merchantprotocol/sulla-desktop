# v7 subject memory → domain memory migration (`v7-subject-memory@1`, re-home `@2`, DON'T marker `@3`, learned skills `@4`)

Copies every v7 subject memory item (`subject_memory.items`) into the eight-domain store
(`multi_domain_observations` / `_revisions` / `_evidence`, migration 0193). It is versioned, idempotent and
reversible, and it only **reads** `subject_memory.*`.

| file | what it is |
|---|---|
| `sql/run.sql`, `sql/rollback.sql`, `sql/reconcile.sql` | @1 psql scripts, one transaction each, safe with `psql -v ON_ERROR_STOP=1 -f`. **Generated**: do not edit by hand. |
| `sql/v2/run.sql`, `sql/v2/rollback.sql`, `sql/v2/reconcile.sql` | @2 re-home psql scripts (see *Re-home (@2)*). **Generated**. |
| `sql/v3/run.sql`, `sql/v3/rollback.sql`, `sql/v3/reconcile.sql` | @3 DON'T-marker correction psql scripts (see *DON'T marker (@3)*). **Generated**. |
| `sql/v4/run.sql`, `sql/v4/rollback.sql`, `sql/v4/reconcile.sql` | @4 learned skills → skills domain psql scripts (see *Learned skills (@4)*). **Generated**. |
| `Repositories/V7DomainMigrationSql.ts` | renders the three @1 SQL bodies and the shared plan (`planBody()`) from the maps below (single source of truth) |
| `Repositories/V7DomainRoutingSql.ts` | the version-specific routing fragments of the plan (`V1` exactly as applied, `V2`) |
| `Repositories/V7DomainRehomeSql.ts` | renders the @2 run / rollback / reconcile |
| `Repositories/V7DomainDontMarkerSql.ts` | renders the @3 run / rollback / reconcile |
| `Repositories/V7DomainLearnedSkillsSql.ts` | renders the @4 run / rollback / reconcile |
| `Repositories/V7ContentMarkerSql.ts` | the "DON'T: " text marker SQL shared by @1/@2 (fresh rendering) and @3 (correction) |
| `Repositories/V7DependentVersionGuardSql.ts` | rollback guard: a version refuses to roll back while a later version has ledger rows |
| `Repositories/V7DomainMigrationRepository.ts` | runs a body through `PostgresClient.transaction` |
| `V7DomainMigration.ts` | `run()` / `rollback()` / `reconcile()` for a later tool; `V7DomainMigration.rehome()` is @2, `V7DomainMigration.dontMarker()` is @3, `V7DomainMigration.learnedSkills()` is @4 |
| `V7SubjectDomainMap.ts` | subject slug → domain table (data): `RULES` (@1, as applied) and `RULES_V2` (@2, with specificity) |
| `V7ItemLabelMap.ts` | kind/ptype → label, label → noun, content markers, origin → level (data) |
| `V7DomainMigrationIdentity.ts` | version, `written_by` marker, ledger table, advisory lock |
| `V7DomainMigrationSqlFiles.ts` | writes `sql/*.sql` from the renderer (`forRehome()` for `sql/v2`) |
| `../../database/migrations/0198_create_v7_domain_migration_ledger.ts` | ledger table (run.sql also creates it `IF NOT EXISTS`, so it works before an app rebuild) |

Regenerate the SQL after changing a map (any TS runner works), e.g.:

```sh
npx tsx -e "import fs from 'node:fs'; import { V7DomainMigrationSqlFiles as F } from './pkg/sulla-desktop/agent/memory/migration/V7DomainMigrationSqlFiles'; const w = { writeFile: (p, t) => fs.writeFileSync(p, t) }; new F(w).writeTo('pkg/sulla-desktop/agent/memory/migration/sql'); F.forRehome(w).writeTo('pkg/sulla-desktop/agent/memory/migration/sql/v2'); F.forDontMarker(w).writeTo('pkg/sulla-desktop/agent/memory/migration/sql/v3'); F.forLearnedSkills(w).writeTo('pkg/sulla-desktop/agent/memory/migration/sql/v4')"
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
  `Skill <slug> (<noun>): …`. Global items are unprefixed. **DON'T items also carry the label in front of the
  text** (`Sulla VM (rule): DON'T: Assume the host home is mounted`, global: `DON'T: Push to main`), the way v7
  showed them (`**DON'T** …`) and seed packs author them (`DON'T: …`); a text that already starts with `DON'T:` is
  not marked twice. Rows @1/@2 wrote before this marker existed are corrected by @3. Content is not truncated (the live max is under 2,000).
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
| any / dont | DON'T | rule, text prefixed `DON'T: ` |
| any / lesson | LESSON | lesson |
| any / direction | DECIDED | decision |
| any / preference | PREFER | preference |
| conclusion / (none) | TRUE | fact |
| policy / (none) | DO | rule |
| anything else | TRUE | fact |

Only DON'T needs a text marker: "(rule)" reads as DO, so without it a prohibition reads as its opposite. LESSON,
DECIDED, TRUE and PREFER are carried by their noun (`(lesson)`, `(decision)`, `(fact)`, `(preference)`) and a DO
is what "(rule)" already says; global (unprefixed) DO/PREFER/TRUE items are plain positive statements, so nothing
inverts. `V7ItemLabelMap.legacy()` is the map without markers, exactly as @1/@2 first shipped (it renders the old
run.sql byte for byte).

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

**Writer-owned chains.** If a rollback kept an observation because a live writer had revised it (the writer's
revision is now its revision 1 and current), a later run leaves that chain to the writer: no migration revision,
evidence or ledger row is written for it (`chains_left_to_writers` in the run output; those v7 items then show in
reconcile's "v7 items without a ledger row"). Evidence and ledger rows are only written for migration revisions
that actually exist, so a skipped revision can never leave a dangling evidence row.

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

## Re-home (@2, `v7-subject-memory@2`)

@1 put 2,369 of 2,607 current items in **projects** and one v7 item (`skill_slug` brand-footprint) in **skills**.
Skills are not memories (Jonathon, 2026-12-15): v7 skills stay where they live (`subject_memory.skills`, Use
Cases/skills); @2 reads no skill rows and routes skill-tagged items by their subjects. @2 recomputes the @1 plan
with the @2 routing and re-homes every chain whose home changes.

### @2 routing (`RULES_V2` + `V7DomainRoutingSql.V2`)

* **environment**: Sulla knowledge, i.e. how Sulla itself works: `sulla`, every Sulla *system* subject (`sulla-*`
  of v7 kind `system`, plus `use-cases`, `dispatcher`, `projects`), every `tool-*` how-to, `cloudflare`,
  `infrastructure`.
* **projects** keeps the Sulla *products* v7 files as kind `project` (`sulla-desktop`, `sulla-cloud`,
  `sulla-mobile`, `sulla-server`, `sulla-media-studio`, `sulla-noir-theme`): they hold product build/design rules.
* **human**: `personal`, `jonathon`, and any scoped `preference` whose text starts with Jonathon/He/His.
* Unmapped slugs now mapped: `business-model` → business; `pascal-editor`, `sulla-video-editor`, `video` → projects.
* **Mixed subjects** resolve to the domain of the most specific subject (specificity from the v7 subject kind:
  project/client/person 1, system/tool 2, broad area 3). Still ambiguous only when the most specific subjects
  disagree (e.g. `sulla-agents` + `github`).
* No skills rule: skill-tagged items are routed by their subjects like any other item.

### What @2 writes

Per chain (first match wins): already re-homed → keep; no complete @1 home → skip; **@1 observation revised or
given evidence by a live writer → left in place** (reported as `chains skip:writer-touched`); active @1 home that
@2 cannot place → kept; active @1 home in another domain → **re-home**; @1 `migration:ambiguous` home that @2 now
places → **re-home**; otherwise keep (archived history stays where it is).

A re-home is a supersede, never a delete:

* a **new observation** in the target domain with every revision of the chain (ids
  `md5('v7-subject-memory@2:<role>:<v7 id>')`, `written_by = 'migration:v7-subject-memory@2'`,
  `source_conversation_id = 'v7:<id>#v7-subject-memory@2'`), content/evidence rebuilt from v7 (v7 id, kind label,
  why, original date, ...) plus `Re-homed by ... from <domain> observation <@1 id>, revision <@1 id>`;
* the **@1 observation archived** as history: `archived_by = 'migration:v7-subject-memory@2'`,
  `archive_reason = 'migration:rehomed to <domain> observation <@2 id> by v7-subject-memory@2'`, `updated_at`
  untouched. @1 rows already archived as `migration:ambiguous` are not touched;
* one **@2 ledger row** per re-homed v7 item (same table, `migration_version = 'v7-subject-memory@2'`). No DDL.

Guard: every existing @2 ledger row must match the plan and a chain is either fully ledgered or not at all; chains
without ledger rows (never run or rolled back) are applied. A second run inserts and archives 0.

### @2 rollback

Deletes only @2-ledgered rows with the @2 marker, then un-archives only @1 observations whose `archived_by` is the
@2 marker (status active, archive fields NULL), and deletes the @2 ledger rows: the store returns to the exact @1
state. An @2 observation a live writer revised or added evidence to is **retained whole** with its ledger rows
(`observations_retained_for_writer_rows`) and its @1 home stays archived; a rerun of @2 then no-ops on it. Roll
@2 back before @1. @1 rollback works unchanged afterwards.

### @2 reconcile

Active/archived per domain split by @1 / @2 / writers; current v7 items by subject vs the domain of their active
home; re-homed chains from → to; ambiguous before/after; writer-touched observations; checks that must all be 0
(ledger ↔ rows, @2 rows outside the ledger, double homes, lost homes, @2 archives without a re-home, migrated rows
active in skills).

### Rehearsal (2026-12-16, PGlite copy of the live store with @1 applied)

| domain | active before | active after |
|---|---:|---:|
| agent | 97 | 97 |
| business | 99 | 101 |
| environment | 53 | 962 |
| human | 10 | 23 |
| observation | 25 | 25 |
| projects | 2,384 | 1,506 |
| skills | 1 | 0 |
| world | 3 | 3 |

967 chains / 1,041 v7 items re-homed (projects → environment 905, projects → human 13, skills → projects 1, 52
@1-ambiguous chains placed: 0 left ambiguous); 915 @1 observations archived; 1 active @1 home kept because @2 cannot
place it either; run 2 = 0; every reconcile check 0; rollback @2 = fingerprint-identical to the @1 state; fake
writer rows survive rollback; v7 rows unchanged.

## DON'T marker (@3, `v7-subject-memory@3`)

@1 and @2 first rendered DON'T items with the noun only (`Sulla VM (rule): Assume the host home is mounted`), the
opposite of the v7 rule (the label survived only in the evidence: `Kind: DON'T ...`). @1/@2 now render the marker;
@3 corrects rows already written the old way (installs that ran @1 and/or @2 before the fix). It needs no v7
runtime code: it reads `subject_memory.items` and the ledger.

**What @3 touches.** Per v7 item of a marked kind (ptype `dont`), at most one row: the observation's **current**
revision, and only while it is still the earlier version's own unmodified revision: listed in the @1 or @2 ledger,
`written_by` that version's marker, `source_thread_id = 'v7:<id>'`, `current_revision_id` pointing at it, and its
content and `content_hash` equal to the old rendering (`<prefix>` + the v7 text, prefix empty or ending in
`(rule): `). Active homes first, else the newest version (e.g. the @1 `migration:ambiguous` archive). Not touched:
rows a writer superseded or merged into a new head, texts that already start with `DON'T:`, non-current history
revisions, every other label, rows written by the fixed @1/@2 (already marked).

**How.** A supersede, never an in-place update or a delete: the old head gets `is_current = false` and
`superseded_by_revision_id`; a new current revision (`md5('v7-subject-memory@3:revision:<v7 id>')`,
`revision_number + 1`, `written_by = 'migration:v7-subject-memory@3'`, `supersede_reason = 'v7 migration: DON'T
marker restored'`, `source_conversation_id = 'v7:<id>#v7-subject-memory@3'`, evidence = the old evidence plus the
old content) and one evidence row; `current_revision_id` moves; `updated_at` is untouched. One @3 ledger row per
corrected item (same table). A second run finds nothing left (0 written); reconcile check "migrated heads still
missing the marker" must be 0 after a run.

**Rollback.** Only @3-ledgered rows with the @3 marker: the old revision is current again, the @3 revision and its
evidence are deleted, ledger rows removed; the exact pre-@3 state. An @3 revision a writer has superseded since (or
added evidence to) is retained with its ledger row (`retained_for_writer_rows`). **Order: roll back @3, then @2,
then @1**; @1 and @2 rollback refuse while @3 ledger rows exist. @2 treats @3 revisions as migration rows, not
writer rows, so @2 still re-homes a chain @3 corrected (and writes the marker itself).

**Seed rows (B3 interplay).** Seeded v7 items corrected by @3 no longer equal the old rendering that
`SeededDomainObservationRepository` adopts (`legacyContent`), so B3 supersedes them to its own `LABEL: text` form.

**Rehearsal (PGlite, synthetic v7 data, 2026-12-16).** Shipped @1 → writer edits one DON'T → @3: 5 corrected
(scoped, global, chain tail, ambiguous-archived, Sulla-scoped), writer row / DO / LESSON / TRUE / PREFER /
already-marked / chain history untouched, run 2 = 0, reconcile checks 0, rollback fingerprint-identical; shipped @1
+ @2 → @3 corrects the active @2 home; @1 → @3 → @2 re-homes the corrected chain; fresh @1 renders the marker and
@3 writes 0.

## Learned skills (@4, `v7-subject-memory@4`)

Jonathon, 2026-12-16: the skills domain is where v7 **learned** skills go, so recall keeps delivering them after the
v7 runtime (and its reader `V7SubjectMemory`, which sent the top 4 skills with their full body) is gone. This
supersedes the @2 note for learned skills only: seeded skills (`worker = 'memory-seed'`) and memory-pack skills
(`worker LIKE 'memory-pack:%'`) stay authored artifacts (Use Cases/skills) and are not copied. @4 reads
`subject_memory.skills` with its own SQL and needs no v7 runtime code; v7 tables are only read.

**What @4 writes** (`written_by = 'migration:v7-subject-memory@4'`):

* one **observation per learned slug** in `skills` (`md5('v7-subject-memory@4:observation:skill:<slug>')`), active,
  or archived (`archive_reason = 'v7-retired skill: …'`) when the newest v7 version is `retired`;
  `created_at` = first version, `updated_at` = newest version;
* one **revision + one evidence row per v7 version** (`md5('v7-subject-memory@4:<revision|evidence>:skill:<slug>@<version_ts>')`),
  revision numbers in `version_ts` order with supersede pointers (`supersede_reason = 'v7 skill revision[: <change_reason>]'`);
  the **newest version is the current head**, every earlier version is a non-current revision (revisions are
  append-only rows in the existing table, so history costs nothing extra). `source_thread_id = 'v7-skill:<slug>'`,
  `source_conversation_id = 'v7-skill:<slug>@<version_ts>'`, `from_seq = to_seq = 0`, `source_agent_id` = the v7
  worker, `created_at` = the v7 `version_ts`, `level = 'inference'` (the dreamer learned it);
* **content** = `Skill <slug>: <label>`, `When: <trigger_when>`, `Trigger phrases: …`, `Trigger actions: …`, `Scope: …`
  (only when not global), a blank line, then the **full body** (never truncated; live max 3,429 characters over all
  versions, 2,921 for a head). The header carries the trigger words lexical recall matches on;
* **evidence** = v7 slug, version, version i of n, original date (UTC), v7 status, strength, scope, worker, v7
  change reason, body length;
* one **ledger row per version** (`v7_item_id = 'skill:<slug>@<version_ts>'`, `v7_tail_item_id` = the newest
  version, `v7_state` live/retired/superseded, `classification` current/history, `target_domain = 'skills'`).

**Guard and rerun.** A slug already in the @4 ledger is skipped and must still match the plan version for version
(new or vanished v7 versions raise: roll @4 back, then rerun or bump the version); an unledgered slug whose
observation id already exists raises. Every insert is `ON CONFLICT DO NOTHING`, so a second run writes 0.

**Rollback.** Deletes only @4-ledgered evidence and revisions written by the @4 marker, then the @4 observations
left empty, then the @4 ledger rows. An observation a live writer touched since (a non-@4 revision or evidence row,
or archived by someone else) is **retained whole** with its ledger rows (`observations_retained_for_writer_rows`).
@4 is independent of @1–@3 (it never touches their rows), so it rolls back in any order.

**Reconcile** (read only): v7 source vs written (slugs → observations, versions → revisions/ledger rows, heads
active/retired, longest body/content, seeded versions not migrated, writer-touched) and checks that must be 0
(learned versions without a ledger row after a run, ledger rows whose v7 version is gone, ledger rows missing
their rows, @4 rows outside the ledger, observations without exactly one current revision, status vs v7 head,
content vs the v7 version).

**Recall.** `RecallResultPacker` gives the skills domain a full-text lane (`RecallFullTextLane.SKILLS`): the top 4
ranked skills come back whole (up to 3,500 characters each) instead of the 160/320-character excerpts other
domains get, upgrading a floor excerpt in place, within the overall rendered budget.

**Live read-only check (2026-12-16).** `subject_memory.skills` has 1,176 versions / 194 slugs; learned = 246
versions / 101 slugs (all heads active), seeded = 930 versions. `sql/v4/reconcile.sql` runs on live (101 / 246
source, 0 written before the run); every run/rollback statement passes `EXPLAIN`; the plan is 101 current + 145
history revisions with 246 distinct content hashes.

```sh
docker exec sulla_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --data-only \
  -t public.multi_domain_observations -t public.multi_domain_observation_revisions \
  -t public.multi_domain_observation_evidence -t public.multi_domain_observation_bookmarks \
  -t public.memory_writer_inbox -t public.memory_v7_domain_migration_ledger \
  -f /tmp/v7mig4-restore-point.dump' && docker exec sulla_postgres ls -l /tmp/v7mig4-restore-point.dump
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v4/run.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v4/reconcile.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v4/rollback.sql
```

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

@2 (after its own restore point; `v7mig2-restore-point.dump`, same table list):

```sh
docker exec sulla_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --data-only \
  -t public.multi_domain_observations -t public.multi_domain_observation_revisions \
  -t public.multi_domain_observation_evidence -t public.multi_domain_observation_bookmarks \
  -t public.memory_writer_inbox -t public.memory_v7_domain_migration_ledger \
  -f /tmp/v7mig2-restore-point.dump' && docker exec sulla_postgres ls -l /tmp/v7mig2-restore-point.dump
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v2/run.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v2/reconcile.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v2/rollback.sql
```

@3 (after its own restore point; `v7mig3-restore-point.dump`, same table list):

```sh
docker exec sulla_postgres sh -c 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc --data-only \
  -t public.multi_domain_observations -t public.multi_domain_observation_revisions \
  -t public.multi_domain_observation_evidence -t public.multi_domain_observation_bookmarks \
  -t public.memory_writer_inbox -t public.memory_v7_domain_migration_ledger \
  -f /tmp/v7mig3-restore-point.dump' && docker exec sulla_postgres ls -l /tmp/v7mig3-restore-point.dump
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v3/run.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v3/reconcile.sql
docker exec -i sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -f -' < pkg/sulla-desktop/agent/memory/migration/sql/v3/rollback.sql
```

Last-resort restore from the dump (stop the writers first; this replaces all domain memory written since; for @2 use `/tmp/v7mig2-restore-point.dump`):

```sh
docker exec sulla_postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "TRUNCATE multi_domain_observation_evidence, multi_domain_observation_revisions, multi_domain_observations, multi_domain_observation_bookmarks, memory_writer_inbox" -c "TRUNCATE memory_v7_domain_migration_ledger" && pg_restore -U "$POSTGRES_USER" -d "$POSTGRES_DB" --data-only --disable-triggers /tmp/v7mig-restore-point.dump'
```
