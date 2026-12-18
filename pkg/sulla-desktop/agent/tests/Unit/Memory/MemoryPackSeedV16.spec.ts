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
const SECRET_PATTERNS: [RegExp, string][] = [
  [/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/, 'private key'],
  [/\b(?:sk|ghp|github_pat)_[A-Za-z0-9_-]{20,}\b/, 'API token'],
  [/\bAKIA[0-9A-Z]{16}\b/, 'AWS access key'],
  [/(?:password|api[_-]?key|secret|token)\s*[:=]\s*["']?[^\s"'<>]{8,}/i, 'embedded credential'],
];

describe('core memory seed v16 pack contract and upgrade safety', () => {
  beforeEach(() => {
    database.current = new FakeSeededDomainDatabase();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  // Story: Fresh and upgraded installs ship core memory seed v16 with valid Files-backed agent memory subject and skill that fit recall limits without silently dropped lines
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC1)
  // Catches: manifest not bumped to v16, missing sulla-files-memory/sulla-manage-file-memories, dropped non-standard H2s or wrapped bullets, personal paths/secrets, or entries exceeding 7,900 chars
  it('validates the shipped v16 memory seed pack cleanly with zero dropped sections, wrapped bullets, personal paths, or over-limit entries', () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const loader = new MemoryPackLoader(parser, new MemoryPackDomainEntryBuilder(), undefined, undefined, undefined, () => seedDir);
    const builder = new MemoryPackDomainEntryBuilder();

    expect(MEMORY_SEED_VERSION).toBe(16);

    const files = parser.readDirectory(seedDir);
    expect(loader.validate(files, MEMORY_SEED_WORKER)).toEqual([]);

    const pack = parser.parse(files, MEMORY_SEED_WORKER);
    expect(pack.version).toBe(16);

    const filesMemorySubject = pack.subjects.find(subject => subject.slug === 'sulla-files-memory');
    expect(filesMemorySubject).toBeDefined();
    expect(filesMemorySubject?.front.parent).toBe('sulla-memory');
    expect(filesMemorySubject?.overview.length).toBeGreaterThan(20);
    expect(filesMemorySubject?.items.length).toBeGreaterThan(0);

    const filesMemorySkill = pack.skills.find(skill => skill.front.slug === 'sulla-manage-file-memories');
    expect(filesMemorySkill).toBeDefined();
    expect(filesMemorySkill?.front.scope).toEqual(expect.arrayContaining(['sulla-files-memory']));

    // Verify Epic A touched subjects use only supported H2 headings, and all subjects use only single-line bullets under Facts/Rules.
    const epicTouchedSubjects = new Set(['sulla-files-memory', 'sulla-files', 'sulla-memory']);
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

    // Verify zero personal absolute paths or secret patterns across every shipped seed file.
    for (const file of files) {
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

    const readme = fs.readFileSync(path.join(seedDir, 'README.md'), 'utf8');
    expect(readme).toContain('multi_domain_observations');
    expect(readme).not.toContain('loads it into the legacy v7 `subject_memory` tables');
  });

  // Story: Upgrading to core memory seed v16 is idempotent, adopts migrated v7:seed:* rows without duplication, and never overwrites writer-superseded or externally archived rows
  // Asked: 2026-12-17 · Source: Epic A Feature Brief & ACCEPTANCE.md (AC3)
  // Catches: duplicate observations on v7 upgrade, second-run churn, or clobbering user/writer edits and archives
  it('is idempotent on repeated v16 seed runs, adopts v7:seed:* rows, and preserves writer-superseded and externally archived observations', async () => {
    const seedDir = resolveMemorySeedDir();
    const parser = new MemoryPackParser();
    const builder = new MemoryPackDomainEntryBuilder();
    const hasher = new MultiDomainObservationValidator();
    const pack = parser.parse(parser.readDirectory(seedDir), MEMORY_SEED_WORKER);
    const entries = builder.build(pack, { namespace: 'seed:', label: `core memory seed v${ pack.version }` });

    // Pick three real shipped entries with legacyContent (subject bullets) to simulate an upgraded DB.
    const bulletEntries = entries.filter(entry => typeof entry.legacyContent === 'string' && entry.legacyContent.length > 0);
    expect(bulletEntries.length).toBeGreaterThanOrEqual(3);
    const [adoptedEntry, supersededEntry, archivedEntry] = bulletEntries;

    // 1. Pre-existing migrated v7:seed:* row matching legacyContent -> must be adopted with zero duplication.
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

    // 2. Pre-existing seeded row superseded by a domain writer -> must be skipped and writer revision kept current.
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

    // 3. Pre-existing seeded row archived by a user -> must stay archived and never be reactivated or duplicated.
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

    // Run v16 seeder first time.
    await initialize();

    // Adopted v7 row was not duplicated or rewritten.
    const adoptedMatches = database.current.revisions.filter(
      row => row.source_thread_id.endsWith(adoptedEntry.key),
    );
    expect(adoptedMatches).toHaveLength(1);
    expect(adoptedMatches[0].revision_id).toBe('00000000-0000-4000-8000-000000000101');

    // Writer-superseded observation kept its writer revision as current and gained no extra observation.
    const supersededObs = database.current.observations.find(obs => obs.observation_id === '00000000-0000-4000-8000-000000000002');
    expect(supersededObs?.current_revision_id).toBe('00000000-0000-4000-8000-000000000202');
    expect(database.current.revisions.filter(row => row.source_thread_id === `seeded:${ supersededEntry.key }`)).toHaveLength(1);

    // Externally archived observation stayed archived.
    const archivedObs = database.current.observations.find(obs => obs.observation_id === '00000000-0000-4000-8000-000000000003');
    expect(archivedObs?.status).toBe('archived');
    expect(archivedObs?.archived_by).toBe('user');
    expect(database.current.revisions.filter(row => row.source_thread_id === `seeded:${ archivedEntry.key }`)).toHaveLength(1);

    // New v16 entries landed cleanly.
    expect(database.current.revisions.some(row => row.source_thread_id === 'seeded:seed:overview/sulla-files-memory')).toBe(true);
    expect(database.current.revisions.some(row => row.source_thread_id === 'seeded:seed:skills/sulla-manage-file-memories')).toBe(true);
    expect(database.current.statements.some(sql => /subject_memory/i.test(sql))).toBe(false);

    // Run v16 seeder a second time -> strictly 0 writes and unchanged observation/revision counts.
    const writesAfterFirst = database.current.writes.length;
    const obsAfterFirst = database.current.observations.length;
    const revAfterFirst = database.current.revisions.length;

    await initialize();

    expect(database.current.writes).toHaveLength(writesAfterFirst);
    expect(database.current.observations).toHaveLength(obsAfterFirst);
    expect(database.current.revisions).toHaveLength(revAfterFirst);
  });
});
