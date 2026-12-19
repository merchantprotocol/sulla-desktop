// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { FilesAppManifestParser } from '@pkg/main/filesApp/FilesAppManifestParser';
import {
  FILES_APP_DEFAULT_MAX_FILE_BYTES,
  FILES_APP_HARD_MAX_FILE_BYTES,
  FILES_APP_MAX_MANIFEST_BYTES,
  FILES_APP_MAX_MESSAGE_BYTES,
  FILES_APP_MAX_TURNS_PER_MINUTE,
  FILES_APP_SAFE_DATA_EXTENSIONS,
} from '@pkg/shared/filesAppBridge';

const GOAL_JOURNAL_ROOT = 'Projects/goal-journal';

function buildValidManifestYaml(overrides: string[] = []): string {
  return [
    'version: 1',
    'name: Goal Journal',
    'description: Daily morning report and check-in funnel',
    'entry: morning-report.html',
    'pages:',
    '  - checkin.html',
    'files:',
    '  enabled: true',
    '  read:',
    '    - .json',
    '    - md',
    '  write:',
    '    - json',
    'chat:',
    '  enabled: true',
    '  agentId: goal-coach',
    '  allowedThreadKeys:',
    '    - morning-report',
    '    - checkin',
    '  maxTurnsPerMinute: 6',
    ...overrides,
  ].join('\n');
}

describe('FilesAppManifestParser', () => {
  const parser = new FilesAppManifestParser();

  // Story: Jonathon's two-page Goal Journal (Morning Report + Check-In Funnel) parses cleanly into a normalized manifest under one shared grant
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcomes #1-#2, Epic A)
  // Catches: valid multi-page manifests being rejected or failing to include both entry and declared pages in allowedPages
  it('parses a valid multi-page manifest, deduplicates pages and extensions, and includes entry in allowedPages', () => {
    const raw = [
      'version: 1',
      'name: "  Goal Journal  "',
      'description: "  Morning report & check-in  "',
      'entry: morning-report.html',
      'pages:',
      '  - morning-report.html',
      '  - checkin.html',
      '  - checkin.html',
      'files:',
      '  enabled: true',
      '  read:',
      '    - json',
      '    - .JSON',
      '    - "  md  "',
      '  write:',
      '    - .json',
      'chat:',
      '  enabled: true',
      '  agentId: goal-coach',
      '  allowedThreadKeys:',
      '    - morning-report',
      '    - checkin',
    ].join('\n');

    const result = parser.parse(raw, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.manifest).toEqual({
      version:      1,
      name:         'Goal Journal',
      description:  'Morning report & check-in',
      entry:        'morning-report.html',
      pages:        ['morning-report.html', 'checkin.html'],
      allowedPages: ['morning-report.html', 'checkin.html'],
      files:        {
        enabled:      true,
        read:         ['.json', '.md'],
        write:        ['.json'],
        maxFileBytes: FILES_APP_DEFAULT_MAX_FILE_BYTES,
      },
      chat: {
        enabled:           true,
        agentId:           'goal-coach',
        allowedThreadKeys: ['morning-report', 'checkin'],
        maxTurnsPerMinute: FILES_APP_MAX_TURNS_PER_MINUTE,
        maxMessageBytes:   FILES_APP_MAX_MESSAGE_BYTES,
      },
    });
  });

  // Story: Jonathon can ship a minimal single-page manifest with files and chat defaulting to disabled (deny-by-default)
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A deny-by-default)
  // Catches: capabilities accidentally defaulting to enabled when omitted from _sulla-app.yaml
  it('defaults omitted files and chat sections to disabled with entry as the sole allowed page', () => {
    const raw = [
      'version: 1',
      'name: Read Only Notes',
      'entry: index.htm',
    ].join('\n');

    const result = parser.parse(raw, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.manifest.allowedPages).toEqual(['index.htm']);
    expect(result.manifest.pages).toEqual([]);
    expect(result.manifest.files.enabled).toBe(false);
    expect(result.manifest.files.read).toEqual([]);
    expect(result.manifest.files.write).toEqual([]);
    expect(result.manifest.chat.enabled).toBe(false);
    expect(result.manifest.chat.agentId).toBeNull();
  });

  // Story: Any edit to _sulla-app.yaml changes manifestSha256 so prior trust grants are automatically invalidated
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A manifest hash pinning)
  // Catches: non-deterministic hashing or canonicalization that hides silent manifest edits from grant verification
  it('computes a deterministic SHA-256 digest from exact bytes that changes on any manifest edit', () => {
    const baseYaml = buildValidManifestYaml();
    const editedYaml = `${ baseYaml }\n`;

    const first = parser.parse(baseYaml, GOAL_JOURNAL_ROOT);
    const second = parser.parse(Buffer.from(baseYaml, 'utf8'), GOAL_JOURNAL_ROOT);
    const edited = parser.parse(editedYaml, GOAL_JOURNAL_ROOT);

    expect(first.ok && second.ok && edited.ok).toBe(true);
    if (!first.ok || !second.ok || !edited.ok) return;

    expect(first.manifestSha256).toBe(second.manifestSha256);
    expect(edited.manifestSha256).not.toBe(first.manifestSha256);
  });

  // Story: Malformed, empty, non-mapping, multi-document, or alias-bomb YAML manifests fail closed
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A deny-by-default)
  // Catches: YAML alias expansion DoS, duplicate keys, or invalid YAML slipping past validation
  it.each([
    ['empty string', ''],
    ['comments-only YAML', '# just a comment\n'],
    ['YAML array root', '- version: 1\n- name: Bad\n'],
    ['YAML scalar root', 'just a string'],
    ['broken YAML syntax', 'version: 1\nname: [unterminated'],
    ['YAML alias / anchor expansion', [
      'version: 1',
      'name: &a AliasApp',
      'description: *a',
      'entry: index.html',
    ].join('\n')],
    ['duplicate YAML keys', [
      'version: 1',
      'name: Goal Journal',
      'entry: index.html',
      'chat:',
      '  enabled: false',
      'chat:',
      '  enabled: true',
      '  agentId: goal-coach',
    ].join('\n')],
    ['multi-document YAML', '---\nversion: 1\nname: A\nentry: a.html\n---\nversion: 1\nname: B\nentry: b.html\n'],
  ])('rejects invalid YAML payload (%s) with INVALID_MANIFEST', (_label, payload) => {
    const result = parser.parse(payload, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe('INVALID_MANIFEST');
  });

  // Story: Oversized manifests are rejected before YAML parsing so a huge file cannot DoS the main process
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A manifest limits)
  // Catches: manifests larger than FILES_APP_MAX_MANIFEST_BYTES (including multibyte UTF-8) bypassing the size cap
  it('enforces the exact byte-length limit on manifests including multi-byte UTF-8 payloads', () => {
    const header = 'version: 1\nname: Goal Journal\nentry: index.html\n# ';
    const exactFit = `${ header }${ 'a'.repeat(FILES_APP_MAX_MANIFEST_BYTES - Buffer.byteLength(header, 'utf8')) }`;
    const oneByteOver = `${ exactFit }a`;
    const multibyteOver = `${ header }${ 'é'.repeat(Math.floor(FILES_APP_MAX_MANIFEST_BYTES / 2) + 1) }`;

    expect(parser.parse(exactFit, GOAL_JOURNAL_ROOT).ok).toBe(true);

    const overRes = parser.parse(oneByteOver, GOAL_JOURNAL_ROOT);
    expect(overRes.ok).toBe(false);
    if (!overRes.ok) expect(overRes.code).toBe('TOO_LARGE');

    const utf8Res = parser.parse(multibyteOver, GOAL_JOURNAL_ROOT);
    expect(utf8Res.ok).toBe(false);
    if (!utf8Res.ok) expect(utf8Res.code).toBe('TOO_LARGE');
  });

  // Story: Unknown manifest properties fail closed so untrusted apps cannot smuggle extra capabilities
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A deny-by-default)
  // Catches: extra top-level, files, or chat keys being silently accepted by a non-strict schema
  it.each([
    ['unknown top-level key', 'shell: true'],
    ['unknown files key', 'files:\n  enabled: true\n  allowAll: true'],
    ['unknown chat key', 'chat:\n  enabled: false\n  systemPrompt: override'],
    ['prototype pollution key', '__proto__:\n  polluted: true'],
    ['constructor key', 'constructor:\n  polluted: true'],
    ['wrong schema version', 'version: 2\nname: Goal\nentry: index.html'],
    ['blank whitespace name', 'version: 1\nname: "   "\nentry: index.html'],
    ['control char in name', 'version: 1\nname: "Goal\\nJournal"\nentry: index.html'],
    ['overlong name (>80 chars)', `version: 1\nname: ${ 'a'.repeat(81) }\nentry: index.html`],
    ['overlong description (>280 chars)', `version: 1\nname: Goal\ndescription: ${ 'x'.repeat(281) }\nentry: index.html`],
  ])('rejects strict schema violations (%s)', (_label, rawOrExtra) => {
    const yamlText = rawOrExtra.startsWith('version:')
      ? rawOrExtra
      : `version: 1\nname: Goal\nentry: index.html\n${ rawOrExtra }`;

    const result = parser.parse(yamlText, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_MANIFEST');
  });

  // Story: Apps inside forbidden root folders (collection root, traversal, Use Cases) cannot activate a manifest
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A folder confinement)
  // Catches: a manifest inside the collection root or Use Cases directory being granted app bridge access
  it.each([
    '',
    '/',
    '.',
    '../outside',
    'Projects/.hidden',
    'Use Cases',
    'Use Cases/agents/goal-coach',
    'use cases/skills/evil',
  ])('rejects forbidden rootFolder %j with PATH_DENIED', (badRoot) => {
    const result = parser.parse(buildValidManifestYaml(), badRoot);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('PATH_DENIED');
  });

  // Story: Multi-page apps may declare only direct-child HTML pages inside rootFolder (up to 20)
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcomes #1-#2 multi-page split)
  // Catches: manifest declaring subdirectory pages, traversal pages, non-HTML pages, or unbounded page lists
  it.each([
    ['traversal in entry', 'entry: ../escape.html'],
    ['subdirectory in entry', 'entry: sub/index.html'],
    ['double-dot in filename', 'entry: bad..page.html'],
    ['hidden entry filename', 'entry: .hidden.html'],
    ['non-HTML entry', 'entry: script.js'],
    ['percent-encoded traversal in page', 'entry: index.html\npages:\n  - "%2e%2e.html"'],
    ['subdirectory in pages', 'entry: index.html\npages:\n  - nested/checkin.html'],
    ['backslash in pages', 'entry: index.html\npages:\n  - "a\\\\b.html"'],
    ['more than 20 pages', [
      'entry: index.html',
      'pages:',
      ...Array.from({ length: 21 }, (_, idx) => `  - page-${ idx }.html`),
    ].join('\n')],
  ])('rejects unsafe entry or pages declaration (%s)', (_label, pageBlock) => {
    const raw = `version: 1\nname: Goal Journal\n${ pageBlock }`;
    const result = parser.parse(raw, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_MANIFEST');
  });

  // Story: Manifests may only request safe data extensions and never executable/control file extensions
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 & Epic A executable denylist)
  // Catches: a manifest declaring write or read access to .html, .js, .ts, .svg, .sh, or wildcard extensions
  it('accepts every safe data extension and rejects executable or unknown extensions in files.read and files.write', () => {
    const allSafeYaml = [
      'version: 1',
      'name: Goal Journal',
      'entry: index.html',
      'files:',
      '  enabled: true',
      '  read:',
      ...FILES_APP_SAFE_DATA_EXTENSIONS.map((ext) => `    - ${ ext }`),
      '  write:',
      ...FILES_APP_SAFE_DATA_EXTENSIONS.map((ext) => `    - ${ ext }`),
    ].join('\n');

    const okResult = parser.parse(allSafeYaml, GOAL_JOURNAL_ROOT);
    expect(okResult.ok).toBe(true);

    for (const unsafeExt of ['.html', '.htm', '.js', '.mjs', '.cjs', '.ts', '.svg', '.css', '.sh', '.exe', '*', '']) {
      for (const field of ['read', 'write'] as const) {
        const unsafeYaml = [
          'version: 1',
          'name: Goal Journal',
          'entry: index.html',
          'files:',
          '  enabled: true',
          `  ${ field }:`,
          `    - "${ unsafeExt }"`,
        ].join('\n');

        const rejected = parser.parse(unsafeYaml, GOAL_JOURNAL_ROOT);
        expect(rejected.ok, `expected files.${ field }=[${ unsafeExt }] to be rejected`).toBe(false);
        if (!rejected.ok) expect(rejected.code).toBe('INVALID_MANIFEST');
      }
    }
  });

  // Story: Live agent chat requires a valid, non-privileged agentId pin and bounded thread/turn/message limits
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #3 & Break-it Charter)
  // Catches: chat being enabled without an agent pin, pinning privileged sulla-desktop, or bypassing rate/size caps
  it.each([
    ['chat enabled without agentId', 'chat:\n  enabled: true'],
    ['chat enabled with null agentId', 'chat:\n  enabled: true\n  agentId: null'],
    ['chat pinning forbidden sulla-desktop', 'chat:\n  enabled: true\n  agentId: sulla-desktop'],
    ['chat disabled but pinning sulla-desktop', 'chat:\n  enabled: false\n  agentId: sulla-desktop'],
    ['invalid uppercase agentId', 'chat:\n  enabled: true\n  agentId: GoalCoach'],
    ['path traversal in agentId', 'chat:\n  enabled: true\n  agentId: ../coach'],
    ['empty allowedThreadKeys', 'chat:\n  enabled: true\n  agentId: goal-coach\n  allowedThreadKeys: []'],
    ['duplicate allowedThreadKeys', 'chat:\n  enabled: true\n  agentId: goal-coach\n  allowedThreadKeys: [daily, daily]'],
    ['more than 20 allowedThreadKeys', [
      'chat:',
      '  enabled: true',
      '  agentId: goal-coach',
      '  allowedThreadKeys:',
      ...Array.from({ length: 21 }, (_, idx) => `    - thread-${ idx }`),
    ].join('\n')],
    ['invalid thread key slug', 'chat:\n  enabled: true\n  agentId: goal-coach\n  allowedThreadKeys: ["bad/key"]'],
    ['maxTurnsPerMinute above hard cap', `chat:\n  enabled: true\n  agentId: goal-coach\n  maxTurnsPerMinute: ${ FILES_APP_MAX_TURNS_PER_MINUTE + 1 }`],
    ['maxTurnsPerMinute zero', 'chat:\n  enabled: true\n  agentId: goal-coach\n  maxTurnsPerMinute: 0'],
    ['maxMessageBytes below 256', 'chat:\n  enabled: true\n  agentId: goal-coach\n  maxMessageBytes: 255'],
    ['maxMessageBytes above cap', `chat:\n  enabled: true\n  agentId: goal-coach\n  maxMessageBytes: ${ FILES_APP_MAX_MESSAGE_BYTES + 1 }`],
    ['files maxFileBytes zero', 'files:\n  enabled: true\n  maxFileBytes: 0'],
    ['files maxFileBytes above hard cap', `files:\n  enabled: true\n  maxFileBytes: ${ FILES_APP_HARD_MAX_FILE_BYTES + 1 }`],
  ])('rejects unsafe chat or size bounds (%s)', (_label, block) => {
    const raw = `version: 1\nname: Goal Journal\nentry: index.html\n${ block }`;
    const result = parser.parse(raw, GOAL_JOURNAL_ROOT);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('INVALID_MANIFEST');
  });
});
