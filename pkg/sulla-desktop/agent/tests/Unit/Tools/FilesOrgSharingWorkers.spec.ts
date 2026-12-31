// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { FilesListSharedWorker } from '../../../tools/files/list_shared';
import { FilesShareToOrgWorker } from '../../../tools/files/share_to_org';

class FakeListSharedWorker extends FilesListSharedWorker {
  constructor(private readonly collections: any[], private readonly rows: any[] = []) { super(); }
  protected async containerJson<T>(path: string): Promise<T> { return (path === '/v1/collections' ? this.collections : this.rows) as T; }
  protected async containerRequest(): Promise<Response> { return new Response(JSON.stringify(this.rows)); }
}
/**
 * Files API stand-in at the network edge: GET /v1/files lists a folder's children as an array
 * (the real FileListingRoutes shape), download returns bytes, PUT /v1/files/import returns the
 * created file row with id and current_version_id (the real FileContentWriteRoutes shape).
 */
class FakeShareToOrgWorker extends FilesShareToOrgWorker {
  writes: any[] = [];
  listings: URL[] = [];
  constructor(private readonly collections: any[], private readonly existing: Record<string, any[]> = {}) { super(); }
  protected async containerJson<T>(path: string): Promise<T> {
    if (path === '/v1/collections') return this.collections as T;
    if (path.includes('/v1/files/')) return { path: 'Reports/current.txt', mime: 'text/plain', collection_id: 'personal' } as T;
    throw new Error(`Unexpected API call ${path}`);
  }
  protected async resolvePath(): Promise<any> { return { fileId: 'source-id' }; }
  protected async containerRequest(path: string, _input: unknown, init: RequestInit = {}): Promise<Response> {
    const url = new URL(path, 'http://files.test');
    const method = (init.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.pathname === '/v1/files') {
      this.listings.push(url);
      const key = `${url.searchParams.get('collectionId')}:${url.searchParams.get('path')}`;
      return new Response(JSON.stringify(this.existing[key] ?? []));
    }
    if (method === 'GET' && path.endsWith('/download')) return new Response('current bytes');
    if (method === 'PUT' && url.pathname === '/v1/files/import') {
      this.writes.push({ path, init });
      return new Response(JSON.stringify({ id: 'org-copy-id', path: url.searchParams.get('path'), current_version_id: 'new-version' }), { status: 201 });
    }
    throw new Error(`Unexpected API call ${method} ${path}`);
  }
}
const organization = { id: 'org-collection', workspaceScope: 'organization', orgId: 'org-1', orgName: 'Acme', name: 'Shared', level: 'edit' };

describe('organization Files tools', () => {
  it('lists only visible organization collections with their organization mount paths', async () => {
    const worker = new FakeListSharedWorker([organization, { id: 'personal', name: 'Home', workspaceScope: 'principal' }]);
    const result = await (worker as any)._validatedCall({});
    expect(JSON.parse(result.responseString)).toEqual([{ collectionId: 'org-collection', orgId: 'org-1', orgName: 'Acme', name: 'Shared', level: 'edit', path: '/mnt/sulla-files/Organizations/Acme/Shared' }]);
  });

  it('returns the mounted explorer_path, including the collision suffix, for a shared collection', async () => {
    const suffixed = { ...organization, name: 'Shared', explorer_path: 'Organizations/Acme/Shared (abcd1234)' };
    const worker = new FakeListSharedWorker([suffixed]);
    const result = await (worker as any)._validatedCall({});
    expect(JSON.parse(result.responseString)[0].path).toBe('/mnt/sulla-files/Organizations/Acme/Shared (abcd1234)');
  });

  it('copies the current source through Files API into the selected editable org collection', async () => {
    // risk: irreversible side effect -- the copy lands once, at the requested folder, in the chosen org collection only.
    const worker = new FakeShareToOrgWorker([organization]);
    const result = await (worker as any)._validatedCall({ source: '/mnt/sulla-files/Reports/current.txt', collectionId: 'org-collection', folder: 'inbox' });
    expect(JSON.parse(result.responseString)).toEqual({
      collectionId: 'org-collection',
      workbook: { path: 'inbox/current.txt', fileId: 'org-copy-id', versionId: 'new-version' },
      connectedPages: [],
      workbookBytesCopiedUnchanged: true,
    });
    expect(worker.listings).toHaveLength(1);
    expect(worker.listings[0].searchParams.get('collectionId')).toBe('org-collection');
    expect(worker.listings[0].searchParams.get('path')).toBe('inbox');
    expect(worker.writes).toHaveLength(1);
    expect(worker.writes[0].path).toContain('/v1/files/import?collectionId=org-collection');
    expect(new URL(worker.writes[0].path, 'http://files.test').searchParams.get('path')).toBe('inbox/current.txt');
    expect(worker.writes[0].init.body).toBeInstanceOf(ArrayBuffer);
  });

  it('refuses to copy over a file that already exists in the org collection and writes nothing', async () => {
    // risk: data accuracy -- sharing must never silently overwrite or duplicate an org member's file.
    const worker = new FakeShareToOrgWorker([organization], { 'org-collection:inbox': [{ id: 'theirs', path: 'inbox/current.txt' }] });
    await expect((worker as any)._validatedCall({ source: '/mnt/sulla-files/Reports/current.txt', collectionId: 'org-collection', folder: 'inbox' }))
      .rejects.toThrow('The organization collection already contains inbox/current.txt; no files were copied.');
    expect(worker.writes).toHaveLength(0);
  });

  it('refuses view-level collection writes with actionable guidance', async () => {
    const worker = new FakeShareToOrgWorker([{ ...organization, level: 'view' }]);
    await expect((worker as any)._validatedCall({ source: 'x', collectionId: 'org-collection' })).rejects.toThrow('You can view Shared but not add files to it; ask an org admin for edit');
  });

  it('refuses unknown collections and never targets a personal collection', async () => {
    const worker = new FakeShareToOrgWorker([{ id: 'personal', name: 'Home', workspaceScope: 'principal', level: 'manage' }]);
    await expect((worker as any)._validatedCall({ source: 'x', collectionId: 'personal' })).rejects.toThrow('No organization collection found. Use files/list_shared to see the collections you can use. Org collections are created by an org owner or admin.');
    expect(worker.writes).toHaveLength(0);
  });
});
