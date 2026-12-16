// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { MarketplaceUseCaseInstallService } from './MarketplaceUseCaseInstallService';

type Row = { id: string; path: string; current_version_id: string; published_version_id: string | null; deleted_at?: string };
type Call = { path: string; init: RequestInit; body?: Record<string, any> };

const FILE_ID = '11111111-1111-4111-8111-111111111111';
const REQUEST_ID = '22222222-2222-4222-8222-222222222222';
const noLegacyArtifact = { read: async() => ({ exists: false, userEdited: false, contentEdited: false, sourceKind: undefined, systemOwned: false }) };

class FakeFiles {
  readonly calls: Call[] = [];
  readonly rows: Row[];
  readonly details = new Map<string, { message?: string; created_by_id?: string; created_at?: string; content?: string }>();
  private write = 0;

  constructor(rows: Row[] = []) { this.rows = rows }

  currentAuthorityId = async() => 'authority-1';

  request = async(path: string, init: RequestInit = {}) => {
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : undefined;
    this.calls.push({ path, init, body });
    if (path === '/v1/agent-files/use-case-collection') return Response.json({ collectionId: 'home' });
    if (path.startsWith('/v1/files?')) {
      const requested = new URL(`http://files${ path }`);
      const prefix = requested.searchParams.get('path') ?? '';
      const trash = requested.searchParams.get('trash') === 'true';
      return Response.json(this.rows.filter(row => row.path.startsWith(prefix) && Boolean(row.deleted_at) === trash));
    }
    if (path.startsWith('/v1/files/') && init.method === 'DELETE') return new Response(null, { status: 204 });
    if (path === '/v1/agent-files' && init.method === 'POST') {
      this.write += 1;
      return Response.json({ fileId: `${ FILE_ID.slice(0, -1) }${ this.write }`, versionId: `written-${ this.write }`, path: body?.path });
    }
    if (path.includes('/publish-request') && init.method === 'POST') {
      return new Response(JSON.stringify({ id: REQUEST_ID }), { headers: { 'content-type': 'application/json', 'x-sulla-publish-review': 'locked-v1' } });
    }
    if (path.includes('/publish-requests/') && path.endsWith('/approve')) return new Response(null, { status: 204 });
    const version = new URL(`http://files${ path }`).searchParams.get('versionId');
    if (path.startsWith('/v1/agent-files/') && version) {
      const detail = this.details.get(version) ?? {};
      return Response.json({
        version: detail,
        ...(detail.content === undefined ? {} : { content_base64: Buffer.from(detail.content).toString('base64') }),
      });
    }
    throw new Error(`Unexpected Files request: ${ path }`);
  };
}

describe('MarketplaceUseCaseInstallService', () => {
  // Story: Jonathon can install a new marketplace skill, agent, workflow, or function and use it immediately without a Decide card.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S1
  // Catches: an install remaining a draft, publishing a different version, or routing publication through the ordinary decision flow.
  it.each([
    ['skill', 'skills', 'SKILL.md'],
    ['agent', 'agents', 'agent.yaml'],
    ['routine', 'workflows', 'routine.yaml'],
    ['function', 'functions', 'function.yaml'],
  ] as const)('writes and directly publishes the exact new %s version', async(kind, type, primary) => {
    const files = new FakeFiles();
    const service = new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact);

    const result = await service.install(kind, 'example', '1.2.3', 'template-1', { [primary]: 'definition' });

    expect(result).toMatchObject({ state: 'published', updated: false });
    const write = files.calls.find(call => call.path === '/v1/agent-files')!;
    expect(write.body).toMatchObject({ path: `Use Cases/${ type }/example/${ primary }`, content: 'definition' });
    const request = files.calls.find(call => call.path.endsWith('/publish-request'))!;
    const approve = files.calls.find(call => call.path.endsWith('/approve'))!;
    expect(request.path).toContain('/versions/written-1/publish-request');
    expect(request.init.headers).toMatchObject({ 'x-sulla-publish-review': 'locked-v1' });
    expect(approve.body?.expectedReview).toMatchObject({ versionId: 'written-1', path: write.body?.path, publishedVersionId: null });
    expect(files.calls.some(call => call.path.includes('decisions') || call.path.includes('request_publish'))).toBe(false);
  });

  // Story: Jonathon can update a marketplace install without losing the previous version from Files history.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S2
  // Catches: an update creating over the file, deleting history, or approving against the wrong published base.
  it('appends and publishes an update against the prior Files version', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'old-version', published_version_id: 'old-version' }]);
    files.details.set('old-version', { message: 'Published by marketplace install: skill example v1.0.0 (template template-1)', created_by_id: 'sulla-marketplace-install' });

    const result = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install('skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': 'new' });

    expect(result).toMatchObject({ state: 'published', updated: true });
    expect(files.calls.find(call => call.path === '/v1/agent-files')?.body).toMatchObject({ expectedVersionId: 'old-version' });
    expect(files.calls.find(call => call.path.endsWith('/approve'))?.body?.expectedReview).toMatchObject({ versionId: 'written-1', publishedVersionId: 'old-version' });
    expect(files.calls.some(call => call.init.method === 'DELETE')).toBe(false);
  });

  // Story: Jonathon keeps a locally edited marketplace item unless he explicitly chooses overwrite.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S4
  // Catches: a locally authored draft being silently replaced by a marketplace bundle.
  it('keeps a non-marketplace draft without writing or publishing', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'local-draft', published_version_id: null }]);
    files.details.set('local-draft', { message: 'Edited locally', created_by_id: 'human' });

    const result = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install('skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': 'marketplace' });

    expect(result).toMatchObject({ state: 'local-edit-kept', updated: false });
    expect(files.calls.some(call => call.path === '/v1/agent-files' || call.path.endsWith('/approve'))).toBe(false);
  });

  // Story: Jonathon can reinstall an identical unmarked legacy marketplace item without it being mistaken for a local edit.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S4
  // Catches: legacy content that has not changed being permanently stranded outside marketplace updates.
  it('installs over identical unmarked legacy content', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'legacy-version', published_version_id: null }]);
    files.details.set('legacy-version', { message: 'Imported before marketplace attribution', created_by_id: 'human', content: '# Same\n' });

    const result = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install(
      'skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': '# Same\n' },
    );

    expect(result).toMatchObject({ state: 'published', updated: true });
    expect(files.calls.find(call => call.path === '/v1/agent-files')?.body).toMatchObject({ expectedVersionId: 'legacy-version' });
    expect(files.calls.some(call => call.path.endsWith('/approve'))).toBe(true);
  });

  // Story: Jonathon keeps unmarked local changes when their content differs from the marketplace bundle.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S4
  // Catches: a locally modified published file being silently replaced merely because it has no marketplace marker.
  it('keeps differing unmarked content without writing or publishing', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'local-version', published_version_id: 'local-version' }]);
    files.details.set('local-version', { message: 'Edited locally', created_by_id: 'human', content: '# Keep mine\n' });

    const result = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install(
      'skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': '# Marketplace\n' },
    );

    expect(result).toMatchObject({ state: 'local-edit-kept', updated: false });
    expect(result.warning).toContain('Reinstall with overwrite');
    expect(files.calls.some(call => call.path === '/v1/agent-files' || call.path.endsWith('/approve'))).toBe(false);
  });

  // Story: Jonathon can explicitly overwrite a locally edited marketplace item when he chooses overwrite:true.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S4
  // Catches: the explicit replacement choice being ignored and leaving the requested marketplace update unapplied.
  it('bypasses local-edit protection when overwrite is true', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'local-version', published_version_id: 'local-version' }]);
    files.details.set('local-version', { message: 'Edited locally', created_by_id: 'human', content: '# Keep mine\n' });
    const service = new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact);

    const result = await service.install(
      'skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': '# Marketplace\n' }, true,
    );

    expect(result).toMatchObject({ state: 'published', updated: true });
    expect(files.calls.find(call => call.path === '/v1/agent-files')?.body).toMatchObject({ expectedVersionId: 'local-version' });
    expect(files.calls.some(call => call.path.endsWith('/approve'))).toBe(true);
  });

  // Story: Jonathon sees marketplace attribution in Files history and installed-item discovery reads that attribution.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S5
  // Catches: an untraceable publish or listInstalled failing to recognize a valid marketplace publication.
  it('records the canonical install message and parses it when listing installed items', async() => {
    const path = 'Use Cases/skills/example/SKILL.md';
    const files = new FakeFiles([{ id: FILE_ID, path, current_version_id: 'published-1', published_version_id: 'published-1' }]);
    files.details.set('published-1', { message: 'Published by marketplace install: skill example v1.2.3 (template template-1)', created_at: '2026-12-10T00:00:00Z' });

    const installed = await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).listInstalled();

    expect(installed).toEqual([{ templateId: 'template-1', kind: 'skill', slug: 'example', name: 'example', version: '1.2.3', installedAt: '2026-12-10T00:00:00Z', path: '/mnt/sulla-files/Use Cases/skills/example' }]);
  });

  // Story: Jonathon's marketplace install publishes support files before the primary definition becomes live.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md S6
  // Catches: the runtime observing a new primary definition before its referenced support files exist.
  it('publishes the primary definition last', async() => {
    const files = new FakeFiles();
    await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install('skill', 'example', '1.0.0', 'template-1', {
      'SKILL.md': 'primary', 'references/data.md': 'support',
    });

    const approvedPaths = files.calls.filter(call => call.path.endsWith('/approve')).map(call => call.body?.expectedReview?.path);
    expect(approvedPaths).toEqual(['Use Cases/skills/example/references/data.md', 'Use Cases/skills/example/SKILL.md']);
  });

  // Story: Jonathon can reinstall a marketplace item without obsolete bundle files surviving, while local or non-install-owned files stay intact and Files history is retained.
  // Asked: 2026-12-11 · Source: QA-FIXES-2026-12-11-BRIEF.md S4
  // Catches: stale install-owned files remaining active, or reinstall deleting user-authored files and their history.
  it('trashes only stale install-owned files during reinstall', async() => {
    const folder = 'Use Cases/skills/example';
    const primary = `${ folder }/SKILL.md`;
    const staleOwned = `${ folder }/references/removed.md`;
    const localFile = `${ folder }/notes.md`;
    const editedOwned = `${ folder }/references/edited.md`;
    const files = new FakeFiles([
      { id: FILE_ID, path: primary, current_version_id: 'primary-old', published_version_id: 'primary-old' },
      { id: 'owned-id', path: staleOwned, current_version_id: 'owned-old', published_version_id: 'owned-old' },
      { id: 'local-id', path: localFile, current_version_id: 'local-old', published_version_id: 'local-old' },
      { id: 'edited-id', path: editedOwned, current_version_id: 'edited-draft', published_version_id: 'edited-published' },
    ]);
    const marker = 'Published by marketplace install: skill example v1.0.0 (template template-1)';
    files.details.set('primary-old', { message: marker, created_by_id: 'sulla-marketplace-install' });
    files.details.set('owned-old', { message: marker, created_by_id: 'sulla-marketplace-install' });
    files.details.set('local-old', { message: 'Created by Jonathon', created_by_id: 'human' });
    files.details.set('edited-published', { message: marker, created_by_id: 'sulla-marketplace-install' });

    await new MarketplaceUseCaseInstallService(files as any, noLegacyArtifact).install(
      'skill', 'example', '2.0.0', 'template-1', { 'SKILL.md': '# New\n' },
    );

    const deletes = files.calls.filter(call => call.init.method === 'DELETE');
    expect(deletes.map(call => call.path)).toEqual(['/v1/files/owned-id']);
    expect(files.calls.find(call => call.path === '/v1/agent-files')?.body).toMatchObject({ expectedVersionId: 'primary-old' });
  });

});
