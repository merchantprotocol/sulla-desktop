// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MEMORY_SEED_VERSION, initialize } from '@pkg/agent/database/seeders/MemorySeedSeeder';
import { SeededDomainObservationRepository } from '@pkg/agent/database/repositories/SeededDomainObservationRepository';
import { MemoryPackDomainEntryBuilder } from '@pkg/agent/memory/MemoryPackDomainEntries';
import {
  MEMORY_SEED_WORKER,
  MemoryPackLoader,
  MemoryPackParser,
  type MemoryPackFile,
} from '@pkg/agent/memory/MemoryPackLoader';
import { MultiDomainObservationValidator } from '@pkg/agent/memory/MultiDomainObservationValidator';
import { resolveMemorySeedDir } from '@pkg/agent/utils/sullaPaths';

import { FakeSeededDomainDatabase } from './FakeSeededDomainDatabase';

const database = vi.hoisted(() => ({ current: null as unknown as FakeSeededDomainDatabase }));

vi.mock('@pkg/agent/database/PostgresClient', () => ({
  postgresClient: { transaction: (operation: never) => database.current.transaction(operation) },
}));

const ALLOWED_SUBJECT_H2 = new Set(['overview', 'facts', 'rules']);
const PERSONAL_HOME_PATH_RE = /(?:^|[\s"'`])(?:\/(?:Users|home)\/[A-Za-z0-9._-]+\/|[A-Za-z]:\\Users\\[^\\\s]+\\)/m;
const HOST_MIRROR_CLAIM_RE = /~\/sulla\/files\/Memory|host-mirror|host-sync/i;
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'private key'],
  [/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{20,}\b/, 'API token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/(?:password|api[_-]?key|secret|token)\s*[:=]\s*["']?[^\s"'<>]{8,}/i, 'embedded credential'],
];

const V16_SULLA_FILES_MEMORY_SUBJECT = `---
slug: sulla-files-memory
name: Sulla Files Agent Memory
kind: system
parent: sulla-memory
aliases: ["Memory/", "MEMORY.md", "/mnt/sulla-files/Memory", "file memory", "agent memory files", "self-managed memory"]
---

## Overview
Sulla Files Agent Memory is the durable markdown document layer under \`/mnt/sulla-files/Memory/\`, complementing the automatic eight-domain PostgreSQL observation store. It holds agent-maintained structured reference documents, runbooks, ledgers, environment maps, and multi-section notes that survive container and VM restarts. Its canonical root pointer index is \`/mnt/sulla-files/Memory/MEMORY.md\`, with provisioned subfolders \`Memory/sulla/\`, \`Memory/claude-code/\`, and \`Memory/codex/\` for full topic files. On normal chat turns, Sulla automatically injects \`Memory/MEMORY.md\` inside \`<file_memory_index>\` alongside \`<brain_memory>\` so agents see their index without an extra read.

## Facts
- Provisioned memory folders in Sulla Files are \`Memory/\`, \`Memory/sulla/\`, \`Memory/claude-code/\`, and \`Memory/codex/\`.
- The canonical root pointer index is \`/mnt/sulla-files/Memory/MEMORY.md\` (host-mirrored at \`~/sulla/files/Memory/MEMORY.md\`).
- Agent writes under \`Memory/\` publish immediately with no Decide approval step unless per-file \`require_approval = true\` is explicitly set; every write is versioned and audited by the Files service.
- Files under \`Memory/\` survive agent container and VM restarts, unlike container working directories and \`/tmp\`.
- On normal chat turns (skipped in workflow runs), Sulla reads the host-mirrored \`~/sulla/files/Memory/MEMORY.md\` and injects it inside \`<file_memory_index>\` alongside \`<brain_memory>\`.
- \`<file_memory_index>\` is capped at 200 lines and 8,192 bytes (8 KB) UTF-8 total; content beyond either limit is truncated with a truncation notice.
- If Files sync is offline or paused, \`<file_memory_index>\` degrades gracefully to the last host-synced copy of \`~/sulla/files/Memory/MEMORY.md\`.
- The two memory layers have distinct roles: eight-domain PostgreSQL memory stores automatic atomic sentences (facts, rules, lessons, preferences with provenance), while Files \`Memory/\` stores agent-maintained structured docs, runbooks, ledgers, and multi-section notes indexed by \`Memory/MEMORY.md\`.

## Rules
- DO: Keep \`/mnt/sulla-files/Memory/MEMORY.md\` as a concise one-line-per-link pointer index only, staying well under 200 lines and 8,192 bytes UTF-8. Why: the index is auto-injected into chat context and truncated past those limits.
- DO: Put full prose, procedures, ledgers, and multi-section notes in topic files under \`Memory/sulla/\` or the matching provider subfolder (\`Memory/claude-code/\`, \`Memory/codex/\`), then link them from \`Memory/MEMORY.md\`. Why: topic files keep the injected index small while keeping full detail one read away.
- DO: Update existing memory files in place instead of creating \`-v2\`, \`-new\`, \`-copy\`, or \`-final\` copies. Why: Sulla Files already keeps full version history for every edit.
- DO: Prune stale or broken links from \`Memory/MEMORY.md\` when a topic file is merged, renamed, or retired. Why: dead entries waste context budget and mislead future turns.
- DO: Read \`/mnt/sulla-files/Memory/MEMORY.md\` directly in workflow runs or when verifying the latest edit during a turn. Why: auto-injection is skipped in workflow runs and reflects the host-synced copy from turn start.
- DON'T: Store secrets, credentials, API keys, private tokens, or crypto-wallet data in \`Memory/\`. Why: \`Memory/\` is plain markdown in Sulla Files and \`MEMORY.md\` is injected into prompts.
- DON'T: Dump ephemeral scratch, worker briefs, logs, build output, test data, or temporary task status into \`Memory/\`. Why: scratch belongs in the container working directory or \`/tmp\`, and task status belongs in \`Projects/<slug>/TASKS.md\`.
- DON'T: Duplicate atomic human preferences or short one-sentence rules into prose files when eight-domain memory already records them automatically. Why: keeping atomic sentences in Postgres and structured docs in \`Memory/\` avoids drift between layers.
`;

const V16_MANAGE_FILE_MEMORIES_SKILL = `---
slug: sulla-manage-file-memories
label: Manage Files-backed agent memory
trigger_when: When you need to read, create, update, organize, or prune durable agent memory documents in Sulla Files under Memory/ and keep Memory/MEMORY.md concise and indexed.
trigger_actions: [read file memory, update MEMORY.md, create a memory note, organize agent memory files, prune stale memory links]
trigger_phrases: [MEMORY.md, Memory/, file memory, agent memory files, self-managed memory, memory index, save a runbook in Memory]
scope: [sulla-files-memory, sulla-memory, sulla-files]
---

**When:** Use this skill whenever you maintain durable structured agent notes, runbooks, ledgers, or multi-section reference documents in \`/mnt/sulla-files/Memory/\` or update the \`/mnt/sulla-files/Memory/MEMORY.md\` pointer index.

**Do:**
1. Check \`<file_memory_index>\` first on normal chat turns: if \`Memory/MEMORY.md\` exists, Sulla already auto-injected it alongside \`<brain_memory>\` (up to 200 lines and 8,192 bytes UTF-8 from the host-mirrored \`~/sulla/files/Memory/MEMORY.md\`, falling back to the last host-synced copy if sync is offline or paused). In workflow runs—where auto-injection is skipped—or after editing mid-turn, read \`/mnt/sulla-files/Memory/MEMORY.md\` directly.
2. Search existing memory files before creating a new document so you update in place instead of duplicating:
   \`sulla files/search '{"query":"<topic>","folder":"Memory"}'\`
   \`sulla files/list '{"path":"Memory"}'\`
`;

describe('core memory seed v18 pack contract and v16 -> v18 upgrade safety', () => {
  beforeEach(() => {
    database.current = new FakeSeededDomainDatabase();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  // Story: Fresh and upgraded installs ship core memory seed v18 with valid Files-backed agent memory subject and skill free of host-mirror/host-sync claims and enforcing Projects/ (human) vs Memory/ (agent) separation
  // Asked: 2026-12-18 · Source: Epic A live-build fix & 2026-12-18 Projects-vs-Memory rule
  // Catches: manifest not bumped to v18, stale host-mirror/host-sync/~/sulla/files/Memory claims, stale Projects/*/TASKS.md directives, dropped non-standard H2s or wrapped bullets, personal paths/secrets, or entries exceeding 7,900 chars
  it('validates the shipped v18 memory seed pack cleanly with zero host-mirror claims, dropped sections, wrapped bullets, personal paths, or over-limit entries', () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const loader = new MemoryPackLoader(parser, new MemoryPackDomainEntryBuilder(), undefined, undefined, undefined, () => seedDir);
    const builder = new MemoryPackDomainEntryBuilder();

    expect(MEMORY_SEED_VERSION).toBe(18);

    const files = parser.readDirectory(seedDir);
    expect(loader.validate(files, MEMORY_SEED_WORKER)).toEqual([]);

    const pack = parser.parse(files, MEMORY_SEED_WORKER);
    expect(pack.version).toBe(18);

    const filesMemorySubject = pack.subjects.find(subject => subject.slug === 'sulla-files-memory');
    expect(filesMemorySubject).toBeDefined();
    expect(filesMemorySubject?.front.parent).toBe('sulla-memory');
    expect(filesMemorySubject?.overview.length).toBeGreaterThan(20);
    expect(filesMemorySubject?.items.length).toBeGreaterThan(0);

    const filesMemorySkill = pack.skills.find(skill => skill.front.slug === 'sulla-manage-file-memories');
    expect(filesMemorySkill).toBeDefined();
    expect(filesMemorySkill?.front.scope).toEqual(expect.arrayContaining(['sulla-files-memory']));

    // Verify touched subjects use only supported H2 headings, and all subjects use only single-line bullets under Facts/Rules.
    const epicTouchedSubjects = new Set(['sulla-files-memory', 'sulla-files', 'sulla-memory', 'sulla-projects', 'sulla-heartbeat']);
    for (const subject of pack.subjects) {
      if (epicTouchedSubjects.has(subject.slug)) {
        const headings = [...subject.body.matchAll(/^##\s+(.+?)\s*$/gm)].map(match => match[1].trim().toLowerCase());
        const droppedHeadings = headings.filter(heading => !ALLOWED_SUBJECT_H2.has(heading));
        expect(droppedHeadings, `${ subject.file } has non-standard H2 headings that MemoryPackParser silently drops`).toEqual([]);
      }

      for (const sectionName of ['Facts', 'Rules']) {
        const match = subject.body.match(new RegExp(`(?:^|\\n)## ${ sectionName }\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, 'i'));
        if (!match) continue;
        const lines = match[1].split('\n').filter(line => line.trim().length > 0);
        const nonBulletLines = lines.filter(line => !/^\s*-\s+(.+?)\s*$/.test(line));
        expect(nonBulletLines, `${ subject.file } (${ sectionName }) has wrapped or non-bullet lines dropped by MemoryPackParser`).toEqual([]);
      }
    }

    // Verify zero host-mirror/host-sync claims, zero personal absolute paths, and zero secret patterns across EVERY shipped seed file.
    for (const file of files) {
      expect(HOST_MIRROR_CLAIM_RE.test(file.content), `${ file.name } still contains a host-mirror/host-sync/~/sulla/files/Memory claim`).toBe(false);
      expect(PERSONAL_HOME_PATH_RE.test(file.content), `${ file.name } contains a personal home path`).toBe(false);
      for (const [pattern, label] of SECRET_PATTERNS) {
        expect(pattern.test(file.content), `${ file.name } matches ${ label }`).toBe(false);
      }
    }

    // Verify every built domain entry fits within MAX_CONTENT (7,900 chars) and Epic A entries are not truncated.
    const epicKeyPrefixes = [
      'seed:overview/sulla-files-memory',
      'seed:sulla-files-memory:',
      'seed:skills/sulla-manage-file-memories',
      'seed:overview/sulla-files',
      'seed:sulla-files:',
      'seed:skills/sulla-save-work-in-files',
      'seed:overview/sulla-memory',
      'seed:sulla-memory:',
      'seed:skills/sulla-remember-and-recall',
      'seed:overview/sulla-projects',
      'seed:sulla-projects:',
      'seed:skills/sulla-manage-a-project',
      'seed:overview/sulla-heartbeat',
      'seed:sulla-heartbeat:',
    ];
    const entries = builder.build(pack, { namespace: 'seed:', label: `core memory seed v${ pack.version }` });
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.content.length, `${ entry.key } exceeds ${ MemoryPackDomainEntryBuilder.MAX_CONTENT } chars`).toBeLessThanOrEqual(MemoryPackDomainEntryBuilder.MAX_CONTENT);
      if (epicKeyPrefixes.some(prefix => entry.key === prefix || entry.key.startsWith(prefix))) {
        expect(entry.content.endsWith('\n… (truncated)'), `${ entry.key } was truncated`).toBe(false);
      }
    }

    expect(entries.some(entry => entry.key === 'seed:overview/sulla-files-memory' && entry.domain === 'environment')).toBe(true);
    expect(entries.some(entry => entry.key === 'seed:skills/sulla-manage-file-memories' && entry.domain === 'skills')).toBe(true);
  });

  // Story: Every shipped memory-seed subject uses only H2 headings parsed by MemoryPackParser so authored knowledge is never silently dropped
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC1)
  // Catches: non-standard ## headings in any resources/memory-seed/subjects/*.md silently ignored by MemoryPackParser
  it('has zero unexpected non-standard H2 headings across all shipped memory-seed subject files', () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const pack = parser.parse(parser.readDirectory(seedDir), MEMORY_SEED_WORKER);
    // Pre-existing non-standard H2 (commit 481fff6), untouched by Epic A and tracked separately as a pre-existing BUG.
    const KNOWN_PREEXISTING_NON_STANDARD_H2 = new Set([
      'subjects/sulla-repository.md: ## Building plugins against this repo',
    ]);
    const offenders: string[] = [];

    for (const subject of pack.subjects) {
      const headings = [...subject.body.matchAll(/^##\s+(.+?)\s*$/gm)].map(match => match[1].trim());
      for (const heading of headings) {
        if (!ALLOWED_SUBJECT_H2.has(heading.toLowerCase())) {
          const entry = `${ subject.file }: ## ${ heading }`;
          if (!KNOWN_PREEXISTING_NON_STANDARD_H2.has(entry)) {
            offenders.push(entry);
          }
        }
      }
    }

    expect(offenders).toEqual([]);
  });

  // Story: Existing seed docs and README stay aligned with eight-domain seeding, <multi_domain_memory>, and the Memory/ auto-publish carve-out
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC2)
  // Catches: stale v7 seeding claims in README, stale <multi_domain_recall> tag names, or conflicting Files approval rules for Memory/
  it('aligns existing seed entries and README with Memory/ auto-publish and <multi_domain_memory>', () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const builder = new MemoryPackDomainEntryBuilder();
    const pack = parser.parse(parser.readDirectory(seedDir), MEMORY_SEED_WORKER);
    const entries = builder.build(pack, { namespace: 'seed:', label: `core memory seed v${ pack.version }` });

    const bySubject = (slug: string) => entries
      .filter(entry => entry.key === `seed:overview/${ slug }` || entry.key.startsWith(`seed:${ slug }:`))
      .map(entry => entry.content)
      .join('\n');
    const skillText = (slug: string) => entries.find(entry => entry.key === `seed:skills/${ slug }`)?.content ?? '';

    const sullaFilesText = bySubject('sulla-files');
    const saveWorkSkill = skillText('sulla-save-work-in-files');
    const sullaMemoryText = bySubject('sulla-memory');
    const rememberSkill = skillText('sulla-remember-and-recall');
    const sullaProjectsText = bySubject('sulla-projects');
    const manageProjectSkill = skillText('sulla-manage-a-project');
    const sullaHeartbeatText = bySubject('sulla-heartbeat');
    const resumeSkill = skillText('sulla-resume-after-restart');

    expect(sullaFilesText).toContain('Memory/');
    expect(sullaFilesText).toMatch(/require_approval/i);
    expect(saveWorkSkill).toContain('Memory/');
    expect(saveWorkSkill).toMatch(/publish(?:es)? immediately|no Decide approval/i);

    expect(sullaMemoryText).toContain('<multi_domain_memory>');
    expect(sullaMemoryText).not.toContain('<multi_domain_recall>');
    expect(sullaMemoryText).toContain('<file_memory_index>');
    expect(rememberSkill).toContain('<brain_memory>');
    expect(rememberSkill).not.toContain('<multi_domain_recall>');
    expect(rememberSkill).toContain('<file_memory_index>');

    // 2026-12-18 rule: Projects/ is strictly for the human; agent task lists & working notes live in Memory/.
    expect(sullaProjectsText).toContain('Memory/');
    expect(sullaProjectsText).toContain('Memory/MEMORY.md');
    expect(manageProjectSkill).toContain('Memory/');
    expect(manageProjectSkill).not.toMatch(/create `PROJECT\.md` plus `TASKS\.md`/i);
    expect(sullaHeartbeatText).toContain('Memory/sulla/heartbeat-idea-lab/');
    expect(sullaHeartbeatText).not.toContain('Projects/heartbeat-idea-lab/');
    expect(resumeSkill).toContain('Memory');
    expect(resumeSkill).not.toContain('"query":"TASKS.md"');
    for (const file of parser.readDirectory(seedDir)) {
      if (!file.name.startsWith('subjects/') && !file.name.startsWith('skills/')) continue;
      expect(file.content, `${ file.name } must not direct agents to store task status in Projects/<slug>/TASKS.md`).not.toMatch(/(?<![A-Za-z0-9_/-])Projects\/<slug>\/(?:PROJECT|TASKS)\.md/);
      expect(file.content, `${ file.name } must not direct Heartbeat to store its idea lab in Projects/`).not.toContain('Projects/heartbeat-idea-lab/');
    }

    const readme = fs.readFileSync(path.join(seedDir, 'README.md'), 'utf8');
    expect(readme).toContain('multi_domain_observations');
    expect(readme).not.toContain('loads it into the legacy v7 `subject_memory` tables');
  });

  // Story: Upgrading an existing v16 install to v18 soft-archives old host-mirror and retired project-tasks bullets, supersedes sulla-manage-file-memories cleanly to rev 2, preserves adopted v7 rows and writer/user edits, and is idempotent on repeat runs
  // Asked: 2026-12-18 · Source: Epic A live-build fix & 2026-12-18 Projects-vs-Memory rule
  // Catches: stale v16 host-mirror or Projects/<slug>/TASKS.md bullets staying active, failed skill supersession, v7:seed:* duplication, overwritten writer revisions, or second-run write churn
  it('upgrades a v16 installation cleanly to v18 (soft-archiving retired bullets, superseding skill to rev 2, keeping v7/writer/user rows intact, and writing 0 on repeat)', async () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const builder = new MemoryPackDomainEntryBuilder();
    const hasher = new MultiDomainObservationValidator();
    const v18Files = parser.readDirectory(seedDir);
    const v18Pack = parser.parse(v18Files, MEMORY_SEED_WORKER);
    const v18Entries = builder.build(v18Pack, { namespace: 'seed:', label: `core memory seed v${ v18Pack.version }` });

    // Construct the real v16 pack by substituting the v16 manifest, sulla-files-memory subject, and sulla-manage-file-memories skill.
    const v16Files: MemoryPackFile[] = v18Files.map(file => {
      if (file.name === 'manifest.json') return { name: file.name, content: '{ "version": 16 }\n' };
      if (file.name === 'subjects/sulla-files-memory.md') return { name: file.name, content: V16_SULLA_FILES_MEMORY_SUBJECT };
      if (file.name === 'skills/sulla-manage-file-memories.md') return { name: file.name, content: V16_MANAGE_FILE_MEMORIES_SKILL };
      return file;
    });
    const v16Pack = parser.parse(v16Files, MEMORY_SEED_WORKER);
    const v16Entries = builder.build(v16Pack, { namespace: 'seed:', label: 'core memory seed v16' });

    // Identify the retired v16 sulla-files-memory bullets (including the 3 host-mirror Facts bullets and the v16 Projects/<slug>/TASKS.md rule), plus the 1 rule whose Why: changed (same key).
    const v18Keys = new Set(v18Entries.map(entry => entry.key));
    const removedV16Entries = v16Entries.filter(
      entry => entry.key.startsWith('seed:sulla-files-memory:') && !v18Keys.has(entry.key),
    );
    const removedV16HostMirrorEntries = removedV16Entries.filter(entry => HOST_MIRROR_CLAIM_RE.test(entry.content));
    expect(removedV16HostMirrorEntries).toHaveLength(3);
    expect(removedV16Entries.some(entry => entry.content.includes('Projects/<slug>/TASKS.md'))).toBe(true);

    const updatedRuleV16Entry = v16Entries.find(
      entry => entry.key.startsWith('seed:sulla-files-memory:') && v18Keys.has(entry.key) && HOST_MIRROR_CLAIM_RE.test(entry.content),
    );
    expect(updatedRuleV16Entry).toBeDefined();

    // Pick three unchanged non-sulla-files-memory bullet entries with legacyContent to verify v7 adoption, writer override, and user archive.
    const stableBullets = v18Entries.filter(
      entry => typeof entry.legacyContent === 'string' && entry.legacyContent.length > 0 && !entry.key.startsWith('seed:sulla-files-memory:'),
    );
    expect(stableBullets.length).toBeGreaterThanOrEqual(3);
    const [adoptedEntry, supersededEntry, archivedEntry] = stableBullets;

    // Pre-populate the database with the v7 adopted row, the writer-superseded row, and the user-archived row.
    database.current.observations.push({
      observation_id: '00000000-0000-4000-8000-000000000001',
      domain: adoptedEntry.domain,
      status: 'active',
      archived_by: null,
      current_revision_id: '00000000-0000-4000-8000-000000000101',
    });
    database.current.revisions.push({
      revision_id: '00000000-0000-4000-8000-000000000101',
      observation_id: '00000000-0000-4000-8000-000000000001',
      revision_number: 1,
      content: adoptedEntry.legacyContent!,
      content_hash: hasher.contentHash(adoptedEntry.legacyContent!),
      source_thread_id: `${ SeededDomainObservationRepository.LEGACY_PREFIX }${ adoptedEntry.key }`,
      source_agent_id: MEMORY_SEED_WORKER,
      is_current: true,
    });

    database.current.observations.push({
      observation_id: '00000000-0000-4000-8000-000000000002',
      domain: supersededEntry.domain,
      status: 'active',
      archived_by: null,
      current_revision_id: '00000000-0000-4000-8000-000000000202',
    });
    database.current.revisions.push(
      {
        revision_id: '00000000-0000-4000-8000-000000000201',
        observation_id: '00000000-0000-4000-8000-000000000002',
        revision_number: 1,
        content: 'Older seed sentence.',
        content_hash: hasher.contentHash('Older seed sentence.'),
        source_thread_id: `${ SeededDomainObservationRepository.SOURCE_PREFIX }${ supersededEntry.key }`,
        source_agent_id: MEMORY_SEED_WORKER,
        is_current: false,
      },
      {
        revision_id: '00000000-0000-4000-8000-000000000202',
        observation_id: '00000000-0000-4000-8000-000000000002',
        revision_number: 2,
        content: 'Human-corrected domain writer revision.',
        content_hash: hasher.contentHash('Human-corrected domain writer revision.'),
        source_thread_id: 'thread-user-override',
        source_agent_id: 'environment-writer',
        is_current: true,
      },
    );

    database.current.observations.push({
      observation_id: '00000000-0000-4000-8000-000000000003',
      domain: archivedEntry.domain,
      status: 'archived',
      archived_by: 'user',
      current_revision_id: '00000000-0000-4000-8000-000000000301',
    });
    database.current.revisions.push({
      revision_id: '00000000-0000-4000-8000-000000000301',
      observation_id: '00000000-0000-4000-8000-000000000003',
      revision_number: 1,
      content: archivedEntry.content,
      content_hash: hasher.contentHash(archivedEntry.content),
      source_thread_id: `${ SeededDomainObservationRepository.SOURCE_PREFIX }${ archivedEntry.key }`,
      source_agent_id: MEMORY_SEED_WORKER,
      is_current: true,
    });

    // Install v16 first to represent an existing upgraded installation.
    const repo = new SeededDomainObservationRepository(database.current as any);
    await repo.sync({
      namespace: 'seed:',
      writtenBy: MEMORY_SEED_WORKER,
      entries: v16Entries,
      archiveReason: 'core memory seed v16 no longer contains this item',
    });

    // Now run the shipped v18 seeder.
    await initialize();

    // 1. All retired v16 bullets (host-mirror + old Projects/<slug>/TASKS.md wording) were soft-archived with archived_by = 'memory-seed' (never deleted).
    for (const oldEntry of removedV16Entries) {
      const rev = database.current.revisions.find(row => row.source_thread_id === `seeded:${ oldEntry.key }`);
      expect(rev, `old v16 revision ${ oldEntry.key } must remain in history`).toBeDefined();
      const obs = database.current.observations.find(row => row.observation_id === rev!.observation_id);
      expect(obs?.status).toBe('archived');
      expect(obs?.archived_by).toBe(MEMORY_SEED_WORKER);
    }

    // 2. Updated sulla-manage-file-memories skill was superseded cleanly to revision 2.
    const skillRevs = database.current.revisions
      .filter(row => row.source_thread_id === 'seeded:seed:skills/sulla-manage-file-memories')
      .sort((a, b) => a.revision_number - b.revision_number);
    expect(skillRevs).toHaveLength(2);
    expect(skillRevs[0].revision_number).toBe(1);
    expect(skillRevs[0].is_current).toBe(false);
    expect(skillRevs[1].revision_number).toBe(2);
    expect(skillRevs[1].is_current).toBe(true);
    expect(skillRevs[1].content).toContain('Sulla Files service');
    expect(HOST_MIRROR_CLAIM_RE.test(skillRevs[1].content)).toBe(false);
    const skillObs = database.current.observations.find(obs => obs.observation_id === skillRevs[0].observation_id);
    expect(skillObs?.status).toBe('active');
    expect(skillObs?.current_revision_id).toBe(skillRevs[1].revision_id);

    // 3. The sulla-files-memory rule whose Why: changed (same key) was superseded cleanly to revision 2.
    const ruleRevs = database.current.revisions
      .filter(row => row.source_thread_id === `seeded:${ updatedRuleV16Entry!.key }`)
      .sort((a, b) => a.revision_number - b.revision_number);
    expect(ruleRevs).toHaveLength(2);
    expect(ruleRevs[0].is_current).toBe(false);
    expect(ruleRevs[1].revision_number).toBe(2);
    expect(ruleRevs[1].is_current).toBe(true);
    expect(HOST_MIRROR_CLAIM_RE.test(ruleRevs[1].content)).toBe(false);

    // 4. Zero active observations in the upgraded database retain any host-mirror/host-sync claim or Projects/<slug>/TASKS.md directive.
    const activeCurrentContents = database.current.observations
      .filter(obs => obs.status === 'active')
      .map(obs => database.current.revisions.find(rev => rev.revision_id === obs.current_revision_id)?.content ?? '');
    expect(activeCurrentContents.some(text => HOST_MIRROR_CLAIM_RE.test(text))).toBe(false);
    expect(activeCurrentContents.some(text => text.includes('Projects/<slug>/TASKS.md'))).toBe(false);

    // 5. Adopted v7:seed:* row was not duplicated or rewritten.
    const adoptedMatches = database.current.revisions.filter(row => row.source_thread_id.endsWith(adoptedEntry.key));
    expect(adoptedMatches).toHaveLength(1);
    expect(adoptedMatches[0].revision_id).toBe('00000000-0000-4000-8000-000000000101');

    // 6. Writer-superseded observation kept its domain-writer revision as current.
    const supersededObs = database.current.observations.find(obs => obs.observation_id === '00000000-0000-4000-8000-000000000002');
    expect(supersededObs?.current_revision_id).toBe('00000000-0000-4000-8000-000000000202');
    expect(database.current.revisions.filter(row => row.source_thread_id === `seeded:${ supersededEntry.key }`)).toHaveLength(1);

    // 7. Externally archived observation stayed archived by 'user'.
    const archivedObs = database.current.observations.find(obs => obs.observation_id === '00000000-0000-4000-8000-000000000003');
    expect(archivedObs?.status).toBe('archived');
    expect(archivedObs?.archived_by).toBe('user');
    expect(database.current.revisions.filter(row => row.source_thread_id === `seeded:${ archivedEntry.key }`)).toHaveLength(1);

    // 8. Never touched retired subject_memory tables.
    expect(database.current.statements.some(sql => /subject_memory/i.test(sql))).toBe(false);

    // 9. Running v17 seeder a second time performs strictly 0 writes and leaves counts unchanged.
    const writesAfterFirst = database.current.writes.length;
    const obsAfterFirst = database.current.observations.length;
    const revAfterFirst = database.current.revisions.length;

    await initialize();

    expect(database.current.writes).toHaveLength(writesAfterFirst);
    expect(database.current.observations).toHaveLength(obsAfterFirst);
    expect(database.current.revisions).toHaveLength(revAfterFirst);
  });
});
