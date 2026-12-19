// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { MarketplaceUseCaseInstallService } from './MarketplaceUseCaseInstallService';

type Row = { id: string; path: string; current_version_id: string; published_version_id: string | null };

const noLegacyArtifact = { read: async() => ({ exists: false, userEdited: false, contentEdited: false, sourceKind: undefined, systemOwned: false }) };
const MARKER = 'Published by marketplace install: function hello-world v1.0.0 (template template-1)';
const USER_IMPORT = { message: 'Imported by user', created_by_id: 'human' };

/** Files fake: lists rows, records soft-deletes, and accepts writes and publication. */
class FakeFiles {
  readonly deleted: string[] = [];
  readonly details = new Map<string, { message: string; created_by_id: string }>();
  private write = 0;

  constructor(readonly rows: Row[]) {}

  currentAuthorityId = async() => 'authority-1';

  request = async(path: string, init: RequestInit = {}) => {
    if (path === '/v1/agent-files/use-case-collection') return Response.json({ collectionId: 'home' });
    if (path.startsWith('/v1/files?')) {
      const trash = new URL(`http://files${ path }`).searchParams.get('trash') === 'true';
      return Response.json(trash ? [] : this.rows);
    }
    if (path.startsWith('/v1/files/') && init.method === 'DELETE') {
      this.deleted.push(decodeURIComponent(path.slice('/v1/files/'.length)));
      return new Response(null, { status: 204 });
    }
    if (path === '/v1/agent-files' && init.method === 'POST') {
      this.write += 1;
      return Response.json({ fileId: `11111111-1111-4111-8111-11111111111${ this.write }`, versionId: `written-${ this.write }` });
    }
    if (path.includes('/publish-request') && init.method === 'POST') {
      return new Response(JSON.stringify({ id: '22222222-2222-4222-8222-222222222222' }), { headers: { 'x-sulla-publish-review': 'locked-v1' } });
    }
    if (path.endsWith('/approve')) return new Response(null, { status: 204 });
    const version = new URL(`http://files${ path }`).searchParams.get('versionId');
    if (path.startsWith('/v1/agent-files/') && version) return Response.json({ version: this.details.get(version) ?? {} });
    throw new Error(`Unexpected Files request: ${ path }`);
  };
}

describe('Marketplace reinstall clears stale Python bytecode', () => {
  // Story: Reinstalling hello-world leaves no stale __pycache__ in the published Use Case; the old version stays in Files history.
  // Asked: 2026-12-16 · Source: QA acceptance failure QA-4
  // Catches: user-owned bytecode surviving reinstall (and warning), or the bytecode rule trashing real user files.
  // risk: irreversible side effects — only bytecode may be trashed when it is user-owned; main.py must survive.
  it('soft-trashes user-owned bytecode without a warning and keeps a user-owned main.py', async() => {
    const folder = 'Use Cases/functions/hello-world';
    const files = new FakeFiles([
      { id: 'primary-id', path: `${ folder }/function.yaml`, current_version_id: 'primary-old', published_version_id: 'primary-old' },
      { id: 'pyc-id', path: `${ folder }/__pycache__/main.cpython-312.pyc`, current_version_id: 'pyc-old', published_version_id: 'pyc-old' },
      { id: 'pyo-id', path: `${ folder }/lib/helper.pyo`, current_version_id: 'pyo-old', published_version_id: 'pyo-old' },
      { id: 'main-id', path: `${ folder }/main.py`, current_version_id: 'main-old', published_version_id: 'main-old' },
    ]);
    files.details.set('primary-old', { message: MARKER, created_by_id: 'sulla-marketplace-install' });
    files.details.set('pyc-old', USER_IMPORT);
    files.details.set('pyo-old', USER_IMPORT);
    files.details.set('main-old', USER_IMPORT);

    const result = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install(
      'function', 'hello-world', '2.0.0', 'template-1', { 'function.yaml': 'name: hello-world\n' },
    );

    expect(result.state).toBe('published');
    expect(files.deleted.sort()).toEqual(['pyc-id', 'pyo-id']);
    expect(result.warning).toContain(`${ folder }/main.py`);
    expect(result.warning).not.toMatch(/__pycache__|\.py[co]/);
  });
});
