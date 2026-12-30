// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { FilesPreviewPathGuard } from './FilesPreviewPathGuard';

describe('FilesPreviewPathGuard', () => {
  const guard = new FilesPreviewPathGuard();
  // risk: file access control — preview paths must stay inside the granted folder.
  it.each(['../secret.html', '%2e%2e/secret.html', '%2Fetc/passwd', 'C:%5csecret', 'a%5cb', 'bad%00name'])('rejects unsafe path %s', value => {
    expect(guard.resolve('site', value)).toBeNull();
  });
  // risk: file access control — legitimate nested assets remain available below the root.
  it('allows nested files inside the granted subtree', () => {
    expect(guard.resolve('site', 'assets/css/site.css')).toBe('site/assets/css/site.css');
  });
  // risk: file access control — ".." must not climb out of the page's folder into siblings or parents.
  it.each(['../sibling/x.css', '../../x', '%2e%2e/x', '../../../etc/passwd'])('rejects escape %s from Projects/a/method', value => {
    expect(guard.resolve('Projects/a/method', value)).toBeNull();
  });
  // risk: file access control — nested files under the page folder remain allowed.
  it('allows sub/x.png inside Projects/a/method', () => {
    expect(guard.resolve('Projects/a/method', 'sub/x.png')).toBe('Projects/a/method/sub/x.png');
  });
  // risk: file access control — root '' means collection root; ".." still cannot leave it.
  it('treats empty root as the collection root and rejects leaving it', () => {
    expect(guard.resolve('', 'docs/x.html')).toBe('docs/x.html');
    expect(guard.resolve('', '../x.html')).toBeNull();
  });

  // Story: Jonathon's subfolder HTML pages load ../style.css while nothing can climb above the collection (epic fix/files-preview-allow-parent-paths)
  // Asked: 2026-12-28 · Source: chat 1:04 PM PT / ACCEPTANCE FP1, FP5
  // Catches: collection-root scope allowing parent assets but also traversal, encoded dots, or ambiguous directory forms
  describe('FP1/FP5 collection-root scope', () => {
    it('allows parent-relative assets that stay inside the collection', () => {
      expect(guard.resolve('', 'Projects/a/b/../style.css')).toBe('Projects/a/style.css');
      expect(guard.resolve('', 'a/b/../../shared.css')).toBe('shared.css');
      expect(guard.resolve('', 'job%20one/media/p%20q.jpg')).toBe('job one/media/p q.jpg');
    });
    it.each(['%2e/', '.', './', 'a/', 'a/%2e%2e/', '../secret.json', '..', '../', '%2e%2e/secret.json', 'a/../../secret.json', '/etc/passwd', '%2fetc%2fpasswd', 'a\\b', 'a%5cb', 'x%00y', 'https://x/y', 'javascript:alert(1)', 'file:%2f%2f%2fetc', '%'])('rejects %j at the collection root', value => {
      expect(guard.resolve('', value)).toBeNull();
    });
    // risk: a trailing slash or dot must not alias the root folder or let a sibling HTML slip through as a "directory".
    it.each(['.', './', 'checkin.html/', 'a/..', 'a/../', ''])('rejects directory-like %j under a subfolder root', value => {
      expect(guard.resolve('site', value)).toBeNull();
    });
    it('still allows files below a subfolder root', () => {
      expect(guard.resolve('site', 'a/../b.css')).toBe('site/b.css');
    });
  });
});
