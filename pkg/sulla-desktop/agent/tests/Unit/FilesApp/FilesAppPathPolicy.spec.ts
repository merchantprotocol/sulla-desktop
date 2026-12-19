// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { FilesAppPathPolicy } from '@pkg/main/filesApp/FilesAppPathPolicy';

const ROOT = 'Projects/goal-journal';

describe('FilesAppPathPolicy', () => {
  const policy = new FilesAppPathPolicy();

  // Story: Goal Journal can read and write journal.json and nested safe data files strictly inside its manifest rootFolder
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 & Epic A)
  // Catches: valid data file paths inside rootFolder being rejected or losing normalized path metadata
  it('resolves safe data files at root and nested subdirectories inside rootFolder', () => {
    const rootJson = policy.resolveDataPath(ROOT, 'journal.json', 'write', ['.json']);
    expect(rootJson).toEqual({
      ok:           true,
      fullPath:     'Projects/goal-journal/journal.json',
      relativePath: 'journal.json',
      extension:    '.json',
    });

    const nestedMd = policy.resolveDataPath(ROOT, 'entries/2026/2026-12-17.MD', 'read', ['md', 'json']);
    expect(nestedMd).toEqual({
      ok:           true,
      fullPath:     'Projects/goal-journal/entries/2026/2026-12-17.MD',
      relativePath: 'entries/2026/2026-12-17.MD',
      extension:    '.md',
    });

    const spacedName = policy.resolveDataPath(ROOT, 'archive/Week 51 Summary (100%).txt', 'read', ['.txt']);
    expect(spacedName).toEqual({
      ok:           true,
      fullPath:     'Projects/goal-journal/archive/Week 51 Summary (100%).txt',
      relativePath: 'archive/Week 51 Summary (100%).txt',
      extension:    '.txt',
    });
  });

  // Story: Folder-confined Files access blocks every path traversal, encoding, backslash, null-byte, URL-scheme, and hidden-segment escape
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 & Epic A)
  // Catches: a sandboxed Files App reading or overwriting files outside its granted folder
  it.each([
    '',
    '.',
    '..',
    '../secret.json',
    '../../etc/passwd.json',
    'sub/../../secret.json',
    '../goal-journal-evil/journal.json',
    '/Projects/goal-journal/journal.json',
    'journal.json/',
    'sub//journal.json',
    './journal.json',
    'sub/./journal.json',
    '.hidden.json',
    '.git/config.json',
    'sub/.env.json',
    '%2e%2e/secret.json',
    '%2E%2E/secret.json',
    '%252e%252e/secret.json',
    'sub/%2f/journal.json',
    'sub%5c..%5csecret.json',
    'sub\\..\\secret.json',
    'journal.json\u0000.txt',
    'journal%00.json',
    'journal\n.json',
    'file:///etc/passwd.json',
    'C:/Windows/win.json',
    'javascript:alert(1).json',
  ])('denies escaping or malformed relative data path %j', (badPath) => {
    const readRes = policy.resolveDataPath(ROOT, badPath, 'read', ['.json', '.txt']);
    const writeRes = policy.resolveDataPath(ROOT, badPath, 'write', ['.json', '.txt']);

    expect(readRes.ok).toBe(false);
    if (!readRes.ok) expect(readRes.code).toBe('PATH_DENIED');

    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) expect(writeRes.code).toBe('PATH_DENIED');
  });

  // Story: Sibling folders sharing a string prefix (e.g. Projects/goal-journal-evil) cannot bypass folder confinement
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A folder confinement)
  // Catches: naive startsWith(rootFolder) checks without a trailing slash accepting sibling-prefix paths
  it('blocks sibling-prefix paths in toRelativePath and isAllowedPagePath', () => {
    expect(policy.toRelativePath(ROOT, 'Projects/goal-journal/journal.json')).toBe('journal.json');
    expect(policy.toRelativePath(ROOT, 'Projects/goal-journal-evil/journal.json')).toBeNull();
    expect(policy.toRelativePath(ROOT, 'Projects/goal-journal')).toBeNull();
    expect(policy.toRelativePath(ROOT, 'Projects/goal-journal/../goal-journal-evil/journal.json')).toBeNull();

    expect(policy.isAllowedPagePath(ROOT, 'Projects/goal-journal-evil/morning-report.html', ['morning-report.html'])).toBe(false);
  });

  // Story: Writing or reading executable/code files is unconditionally denied even inside rootFolder and across case variants
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 & Epic A executable-write denylist)
  // Catches: an app modifying its own HTML/JS to escalate privileges or dropping executable scripts inside its folder
  it.each([
    'index.html',
    'INDEX.HTML',
    'page.htm',
    'page.HTM',
    'app.xhtml',
    'payload.js',
    'payload.Js',
    'module.mjs',
    'module.MJS',
    'common.cjs',
    'common.CJS',
    'script.ts',
    'script.TS',
    'view.tsx',
    'view.jsx',
    'vector.svg',
    'vector.svgz',
    'doc.xml',
    'bin.wasm',
    'style.css',
    'run.sh',
    'run.bash',
    'run.zsh',
    'run.bat',
    'run.cmd',
    'run.ps1',
    'app.exe',
    'app.dmg',
    'bundle.app',
    'double.json.html',
    'no-extension',
  ])('unconditionally denies executable or non-data file %j even if caller passes it in allowedExtensions', (filename) => {
    const poisonedAllowlist = ['.json', '.html', '.htm', '.js', '.mjs', '.cjs', '.ts', '.svg', '.sh'];

    const writeRes = policy.resolveDataPath(ROOT, filename, 'write', poisonedAllowlist);
    const readRes = policy.resolveDataPath(ROOT, filename, 'read', poisonedAllowlist);

    expect(writeRes.ok).toBe(false);
    if (!writeRes.ok) expect(writeRes.code).toBe('PATH_DENIED');

    expect(readRes.ok).toBe(false);
    if (!readRes.ok) expect(readRes.code).toBe('PATH_DENIED');

    expect(policy.isSafeDataFilename(filename, poisonedAllowlist)).toBe(false);
  });

  // Story: Control and manifest files (_sulla-app.yaml, _folder-metadata.yaml) can never be read or overwritten by an app, even when .yaml is allowed
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A manifest integrity)
  // Catches: an app rewriting its own _sulla-app.yaml or folder metadata when .yaml/.yml extensions are enabled
  it.each([
    '_sulla-app.yaml',
    '_SULLA-APP.YAML',
    '_sulla-app.yml',
    '_Sulla-App.Yml',
    'sub/_sulla-app.yaml',
    '._sulla-app.yaml',
    '_folder-metadata.yaml',
    '_FOLDER-METADATA.YAML',
    '_folder-metadata.yml',
    'nested/_folder-metadata.yml',
  ])('blocks reserved control file %j even when .yaml and .yml are in allowedExtensions', (reservedPath) => {
    const yamlAllowlist = ['.yaml', '.yml', '.json'];

    expect(policy.resolveDataPath(ROOT, reservedPath, 'write', yamlAllowlist).ok).toBe(false);
    expect(policy.resolveDataPath(ROOT, reservedPath, 'read', yamlAllowlist).ok).toBe(false);
    expect(policy.isSafeDataFilename(reservedPath, yamlAllowlist)).toBe(false);
  });

  // Story: Separate manifest read and write extension lists are enforced per access mode
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 least-privilege files)
  // Catches: an app with read-only .md access writing .md files, or accessing unlisted safe extensions
  it('enforces the caller allowedExtensions list for the requested access mode', () => {
    expect(policy.resolveDataPath(ROOT, 'notes.md', 'read', ['.md']).ok).toBe(true);
    expect(policy.resolveDataPath(ROOT, 'notes.md', 'write', ['.json']).ok).toBe(false);
    expect(policy.resolveDataPath(ROOT, 'journal.json', 'write', []).ok).toBe(false);
  });

  // Story: Folder listing subpath stays confined inside rootFolder and rejects traversal or hidden folders
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcome #4 folder-confined list)
  // Catches: files.list listing parent directories, sibling folders, or hidden dotfiles
  it('resolves empty and nested subpaths inside rootFolder while rejecting escapes', () => {
    expect(policy.resolveSubpath(ROOT)).toEqual({
      ok:             true,
      fullPath:       ROOT,
      relativePrefix: '',
    });
    expect(policy.resolveSubpath(ROOT, '')).toEqual({
      ok:             true,
      fullPath:       ROOT,
      relativePrefix: '',
    });
    expect(policy.resolveSubpath(ROOT, 'entries/2026')).toEqual({
      ok:             true,
      fullPath:       'Projects/goal-journal/entries/2026',
      relativePrefix: 'entries/2026',
    });

    for (const badSubpath of ['.', '..', '../other', '/abs', 'a/../b', '.hidden', '%2e%2e']) {
      const res = policy.resolveSubpath(ROOT, badSubpath);
      expect(res.ok, `expected subpath ${ badSubpath } to be denied`).toBe(false);
      if (!res.ok) expect(res.code).toBe('PATH_DENIED');
    }
  });

  // Story: Multi-page folder apps can navigate between entry and declared pages inside rootFolder while blocking undeclared or external pages
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Outcomes #1-#2 Morning Report -> Check-In Funnel)
  // Catches: an app navigating to undeclared HTML files, subdirectory pages, non-HTML files, or pages in sibling folders
  it('allows declared direct-child HTML pages and rejects undeclared, nested, or escaping pages', () => {
    const allowedPages = ['morning-report.html', 'checkin.html'];

    expect(policy.resolveAllowedPage(ROOT, 'morning-report.html', allowedPages)).toEqual({
      ok:       true,
      fullPath: 'Projects/goal-journal/morning-report.html',
      page:     'morning-report.html',
    });
    expect(policy.resolveAllowedPage(ROOT, 'checkin.html', allowedPages)).toEqual({
      ok:       true,
      fullPath: 'Projects/goal-journal/checkin.html',
      page:     'checkin.html',
    });
    expect(policy.isAllowedPagePath(ROOT, 'Projects/goal-journal/checkin.html', allowedPages)).toBe(true);

    for (const badPage of [
      '',
      'other.html',
      'CHECKIN.HTML',
      'sub/checkin.html',
      '../morning-report.html',
      '%2e%2e/morning-report.html',
      '.hidden.html',
      'journal.json',
      '_sulla-app.yaml',
      'checkin.html?foo=1',
      'checkin.html#top',
    ]) {
      const res = policy.resolveAllowedPage(ROOT, badPage, [...allowedPages, 'journal.json', '_sulla-app.yaml']);
      expect(res.ok, `expected page ${ badPage } to be denied`).toBe(false);
      if (!res.ok) expect(res.code).toBe('PATH_DENIED');
    }

    expect(policy.isAllowedPagePath(ROOT, 'Projects/goal-journal/other.html', allowedPages)).toBe(false);
    expect(policy.isAllowedPagePath(ROOT, 'Projects/goal-journal/sub/checkin.html', allowedPages)).toBe(false);
    expect(policy.isAllowedPagePath(ROOT, 'Projects/other/morning-report.html', allowedPages)).toBe(false);
  });

  // Story: Root folder policy blocks collection root, Use Cases directory, and traversal roots
  // Asked: 2026-12-17 · Source: Projects/goal-journal/PROJECT.md (Epic A non-root folder confinement)
  // Catches: Files Apps mounting at collection root or inside Use Cases where agent/skill definitions live
  it('validates clean project root folders and rejects collection root, Use Cases, and malformed roots', () => {
    expect(policy.validateRootFolder('Projects/goal-journal')).toEqual({
      ok:         true,
      rootFolder: 'Projects/goal-journal',
    });

    for (const badRoot of [
      '',
      '.',
      '/',
      '/Projects/goal-journal',
      'Projects/goal-journal/',
      'Projects//goal-journal',
      'Projects/../goal-journal',
      'Projects/.hidden',
      'Projects\\goal-journal',
      'Projects/goal\u0000journal',
      'Projects/%2e%2e/goal',
      'file://Projects/goal-journal',
      'Use Cases',
      'Use Cases/agents/goal-coach',
      'use cases/skills/foo',
      '  Use Cases /workflows/bar',
    ]) {
      const res = policy.validateRootFolder(badRoot);
      expect(res.ok, `expected rootFolder ${ badRoot } to be denied`).toBe(false);
      if (!res.ok) expect(res.code).toBe('PATH_DENIED');
    }
  });
});
