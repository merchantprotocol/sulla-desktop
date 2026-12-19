// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash, generateKeyPairSync, sign } from 'node:crypto';

import type { PoolClient } from 'pg';
import * as yazl from 'yazl';

import {
  InstalledFilesBundleRepository,
  type InstalledFilesBundleDatabase,
} from '@pkg/agent/database/repositories/InstalledFilesBundleRepository';
import type {
  FilesBundleManifestFile,
  FilesTargetRoot,
  PackageFilesContentItem,
  StandaloneFilesManifest,
} from '@pkg/main/marketplace/filesBundleTypes';
import type { SullaFilesInstallClientPort } from '@pkg/main/marketplace/MarketplaceFilesInstallService';
import {
  MarketplaceSignatureVerifier,
  type MarketplaceDownloadHeaders,
  type MarketplaceSignatureManifest,
} from '@pkg/main/marketplace/signature';

interface StoredFileVersion {
  versionId: string;
  content:   Buffer;
  mime:      string;
}

interface StoredFileRecord {
  id:               string;
  collectionId:     string;
  path:             string;
  currentVersionId: string;
  versions:         Map<string, StoredFileVersion>;
  deletedAt:        string | null;
  disposalStatus:   'none' | 'pending' | 'approved';
  trashRevision:    string;
}

export interface RecordedFilesRequest {
  method:   string;
  pathname: string;
  endpoint: string;
}

/**
 * Deterministic in-memory Sulla Files HTTP server double implementing
 * `SullaFilesInstallClientPort` for Marketplace Files install/update/uninstall
 * and compensating rollback tests.
 */
export class FakeSullaFilesServer implements SullaFilesInstallClientPort {
  authorityId = 'auth-user-1';
  readonly collectionId = 'col-primary';
  readonly folders = new Set<string>();
  readonly requestLog: RecordedFilesRequest[] = [];
  private readonly filesById = new Map<string, StoredFileRecord>();
  private nextId = 1;
  private nextVersion = 1;

  /** Optional hook to simulate a 409 creation race for a specific fullPath. */
  raceOnCreate = new Map<string, Buffer>();
  /** Optional hook to fail upload (HTTP 500) on a specific fullPath. */
  failUploadOnPath = new Set<string>();

  seedFile(fullPath: string, content: string | Buffer, mime = 'application/octet-stream'): { fileId: string; versionId: string } {
    const buf = Buffer.isBuffer(content) ? Buffer.from(content) : Buffer.from(content, 'utf8');
    const existing = this.findActiveByPath(fullPath);
    if (existing) {
      const versionId = `ver-${ this.nextVersion++ }`;
      existing.versions.set(versionId, { versionId, content: buf, mime });
      existing.currentVersionId = versionId;
      return { fileId: existing.id, versionId };
    }

    // Ensure ancestor folders exist for seeded files
    const parts = fullPath.split('/');
    for (let i = 1; i < parts.length; i++) {
      this.folders.add(parts.slice(0, i).join('/'));
    }

    const fileId = `file-${ this.nextId++ }`;
    const versionId = `ver-${ this.nextVersion++ }`;
    const record: StoredFileRecord = {
      id:               fileId,
      collectionId:     this.collectionId,
      path:             fullPath,
      currentVersionId: versionId,
      versions:         new Map([[versionId, { versionId, content: buf, mime }]]),
      deletedAt:        null,
      disposalStatus:   'none',
      trashRevision:    `rev-${ this.nextVersion++ }`,
    };
    this.filesById.set(fileId, record);
    return { fileId, versionId };
  }

  readActiveText(fullPath: string): string | null {
    const rec = this.findActiveByPath(fullPath);
    if (!rec) return null;
    const ver = rec.versions.get(rec.currentVersionId);
    return ver ? ver.content.toString('utf8') : null;
  }

  activePaths(): string[] {
    return [...this.filesById.values()]
      .filter(f => f.deletedAt === null)
      .map(f => f.path)
      .sort();
  }

  trashedPaths(): string[] {
    return [...this.filesById.values()]
      .filter(f => f.deletedAt !== null)
      .map(f => f.path)
      .sort();
  }

  async currentAuthorityId(): Promise<string> {
    return this.authorityId;
  }

  async json<T>(endpoint: string): Promise<T> {
    if (endpoint === '/v1/collections') {
      return [{ id: this.collectionId, name: 'Files', kind: 'knowledge' }] as unknown as T;
    }
    throw new Error(`FakeSullaFilesServer unexpected json(${ endpoint })`);
  }

  async request(endpoint: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const url = new URL(`http://sulla-files.local${ endpoint }`);
    const pathname = url.pathname;
    this.requestLog.push({ method, pathname, endpoint });

    // GET /v1/files?collectionId=...&path=...&trash=false
    if (method === 'GET' && pathname === '/v1/files') {
      const folder = url.searchParams.get('path') ?? '';
      const prefix = folder ? `${ folder }/` : '';
      const rows = [...this.filesById.values()]
        .filter(f => f.deletedAt === null && (!folder || f.path === folder || f.path.startsWith(prefix)))
        .map(f => ({
          id:                 f.id,
          path:               f.path,
          current_version_id: f.currentVersionId,
          size:               f.versions.get(f.currentVersionId)?.content.byteLength ?? 0,
          mime:               f.versions.get(f.currentVersionId)?.mime ?? 'application/octet-stream',
          deleted_at:         null,
        }));
      return this.jsonResponse(rows, 200);
    }

    // GET /v1/folders?collectionId=...
    if (method === 'GET' && pathname === '/v1/folders') {
      return this.jsonResponse([...this.folders].sort().map(p => ({ path: p })), 200);
    }

    // POST /v1/folders
    if (method === 'POST' && pathname === '/v1/folders') {
      const body = JSON.parse(String(init.body ?? '{}')) as { path?: string };
      const folderPath = String(body.path ?? '').replace(/^\/+|\/+$/g, '');
      if (this.folders.has(folderPath)) {
        return this.jsonResponse({ error: 'Folder already exists' }, 409);
      }
      this.folders.add(folderPath);
      return this.jsonResponse({ path: folderPath }, 201);
    }

    // DELETE /v1/folders?collectionId=...&path=...
    if (method === 'DELETE' && pathname === '/v1/folders') {
      const folderPath = (url.searchParams.get('path') ?? '').replace(/^\/+|\/+$/g, '');
      const prefix = `${ folderPath }/`;
      const hasChildren = [...this.filesById.values()].some(f => f.deletedAt === null && f.path.startsWith(prefix)) ||
        [...this.folders].some(f => f.startsWith(prefix));
      if (hasChildren) {
        return this.jsonResponse({ error: 'Folder is not empty' }, 409);
      }
      if (!this.folders.delete(folderPath)) {
        return this.jsonResponse({ error: 'Folder not found' }, 404);
      }
      return this.jsonResponse({ deleted: true }, 200);
    }

    // PUT /v1/files/import?collectionId=...&path=... (create-if-absent atomic upload, DR-4 / DR-10)
    if (method === 'PUT' && pathname === '/v1/files/import') {
      const fullPath = url.searchParams.get('path') ?? '';
      const headers = (init.headers ?? {}) as Record<string, string>;
      const mime = headers['content-type'] ?? headers['Content-Type'] ?? 'application/octet-stream';
      const bodyBuf = Buffer.isBuffer(init.body)
        ? Buffer.from(init.body)
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : Buffer.from(String(init.body ?? ''), 'utf8');

      if (this.failUploadOnPath.has(fullPath)) {
        return this.jsonResponse({ error: `Injected upload failure for ${ fullPath }` }, 500);
      }

      // Simulate concurrent creation race before this atomic create lands.
      const racedBytes = this.raceOnCreate.get(fullPath);
      if (racedBytes) {
        this.raceOnCreate.delete(fullPath);
        const raced = this.seedFile(fullPath, racedBytes, mime);
        return this.jsonResponse({
          error:            'File already exists (concurrent 409 race)',
          id:               raced.fileId,
          currentVersionId: raced.versionId,
        }, 409);
      }

      const existing = this.findActiveByPath(fullPath);
      if (existing) {
        return this.jsonResponse({
          error:            'File already exists',
          id:               existing.id,
          currentVersionId: existing.currentVersionId,
        }, 409);
      }

      const trashed = this.findTrashedByPath(fullPath);
      if (trashed) {
        return this.jsonResponse({
          error: 'Trashed file still exists at target path; purge before recreating',
          id:    trashed.id,
        }, 409);
      }

      const created = this.seedFile(fullPath, bodyBuf, mime);
      return this.jsonResponse({ id: created.fileId, current_version_id: created.versionId }, 201);
    }

    // PUT /v1/files/upload?collectionId=...&path=...&baseVersionId=...
    if (method === 'PUT' && pathname === '/v1/files/upload') {
      const fullPath = url.searchParams.get('path') ?? '';
      const baseVersionId = url.searchParams.get('baseVersionId') ?? undefined;
      const headers = (init.headers ?? {}) as Record<string, string>;
      const mime = headers['content-type'] ?? headers['Content-Type'] ?? 'application/octet-stream';
      const bodyBuf = Buffer.isBuffer(init.body)
        ? Buffer.from(init.body)
        : init.body instanceof Uint8Array
          ? Buffer.from(init.body)
          : Buffer.from(String(init.body ?? ''), 'utf8');

      if (this.failUploadOnPath.has(fullPath)) {
        return this.jsonResponse({ error: `Injected upload failure for ${ fullPath }` }, 500);
      }

      // Simulate concurrent creation race before this upload lands.
      const racedBytes = this.raceOnCreate.get(fullPath);
      if (racedBytes && !baseVersionId) {
        this.raceOnCreate.delete(fullPath);
        const raced = this.seedFile(fullPath, racedBytes, mime);
        return this.jsonResponse({
          error:            'File already exists (concurrent 409 race)',
          id:               raced.fileId,
          currentVersionId: raced.versionId,
        }, 409);
      }

      const existing = this.findActiveByPath(fullPath);
      if (existing) {
        if (!baseVersionId || existing.currentVersionId !== baseVersionId) {
          return this.jsonResponse({
            error:            'Version conflict',
            id:               existing.id,
            currentVersionId: existing.currentVersionId,
          }, 409);
        }
        const newVer = `ver-${ this.nextVersion++ }`;
        existing.versions.set(newVer, { versionId: newVer, content: bodyBuf, mime });
        existing.currentVersionId = newVer;
        return this.jsonResponse({ id: existing.id, current_version_id: newVer }, 200);
      }

      const created = this.seedFile(fullPath, bodyBuf, mime);
      return this.jsonResponse({ id: created.fileId, current_version_id: created.versionId }, 201);
    }

    // GET /v1/files/:id/download
    const dlMatch = pathname.match(/^\/v1\/files\/([^/]+)\/download$/);
    if (method === 'GET' && dlMatch) {
      const rec = this.filesById.get(decodeURIComponent(dlMatch[1]));
      if (!rec) return this.jsonResponse({ error: 'Not found' }, 404);
      const versionId = url.searchParams.get('versionId') ?? rec.currentVersionId;
      const ver = rec.versions.get(versionId);
      if (!ver) return this.jsonResponse({ error: 'Version not found' }, 404);
      return new Response(new Uint8Array(ver.content), {
        status:  200,
        headers: { 'content-type': ver.mime },
      });
    }

    // POST /v1/files/:id/restore
    const restoreMatch = pathname.match(/^\/v1\/files\/([^/]+)\/restore$/);
    if (method === 'POST' && restoreMatch) {
      const rec = this.filesById.get(decodeURIComponent(restoreMatch[1]));
      if (!rec) return this.jsonResponse({ error: 'Not found' }, 404);
      const body = JSON.parse(String(init.body ?? '{}')) as { versionId: string; expectedVersionId: string };
      if (rec.currentVersionId !== body.expectedVersionId) {
        return this.jsonResponse({ error: 'Expected version mismatch' }, 409);
      }
      if (!rec.versions.has(body.versionId)) {
        return this.jsonResponse({ error: 'Target version not found' }, 404);
      }
      rec.currentVersionId = body.versionId;
      return this.jsonResponse({ id: rec.id, current_version_id: rec.currentVersionId }, 200);
    }

    // POST /v1/files/:id/disposal-review (approve disposal before trash purge, DR-3 / DR-10)
    const disposalMatch = pathname.match(/^\/v1\/files\/([^/]+)\/disposal-review$/);
    if (method === 'POST' && disposalMatch) {
      const rec = this.filesById.get(decodeURIComponent(disposalMatch[1]));
      if (!rec) return this.jsonResponse({ error: 'Not found' }, 404);
      const body = JSON.parse(String(init.body ?? '{}')) as { decision?: string };
      if (body.decision !== 'approve') {
        return this.jsonResponse({ error: `Unsupported disposal decision "${ String(body.decision ?? '') }"` }, 400);
      }
      rec.disposalStatus = 'approved';
      return this.jsonResponse({ id: rec.id, disposal_status: 'approved' }, 200);
    }

    // DELETE /v1/files/:id (soft delete -> Trash)
    const delMatch = pathname.match(/^\/v1\/files\/([^/]+)$/);
    if (method === 'DELETE' && delMatch) {
      const rec = this.filesById.get(decodeURIComponent(delMatch[1]));
      if (!rec || rec.deletedAt !== null) return this.jsonResponse({ error: 'Not found' }, 404);
      rec.deletedAt = new Date().toISOString();
      rec.disposalStatus = 'pending';
      rec.trashRevision = `rev-${ this.nextVersion++ }`;
      return this.jsonResponse({ deleted: true }, 200);
    }

    // GET /v1/trash?collectionId=...
    if (method === 'GET' && pathname === '/v1/trash') {
      const trashed = [...this.filesById.values()]
        .filter(f => f.deletedAt !== null)
        .map(f => ({
          kind:             'file',
          id:               f.id,
          path:             f.path,
          revision:         f.trashRevision,
          currentTombstone: { id: f.id, deletedAt: f.deletedAt },
        }));
      return this.jsonResponse(trashed, 200);
    }

    // DELETE /v1/trash/:id/purge (requires prior disposal-review approval, DR-3 / DR-10)
    const purgeMatch = pathname.match(/^\/v1\/trash\/([^/]+)\/purge$/);
    if (method === 'DELETE' && purgeMatch) {
      const id = decodeURIComponent(purgeMatch[1]);
      const rec = this.filesById.get(id);
      if (!rec || rec.deletedAt === null) return this.jsonResponse({ error: 'Not found' }, 404);
      if (rec.disposalStatus !== 'approved') {
        return this.jsonResponse({ error: 'Disposal review must be approved before purging from Trash' }, 409);
      }
      this.filesById.delete(id);
      return this.jsonResponse({ purged: true }, 200);
    }

    // POST /v1/trash/:id/restore
    const trashRestoreMatch = pathname.match(/^\/v1\/trash\/([^/]+)\/restore$/);
    if (method === 'POST' && trashRestoreMatch) {
      const id = decodeURIComponent(trashRestoreMatch[1]);
      const rec = this.filesById.get(id);
      if (!rec || rec.deletedAt === null) return this.jsonResponse({ error: 'Not found' }, 404);
      rec.deletedAt = null;
      rec.disposalStatus = 'none';
      return this.jsonResponse({ restored: true }, 200);
    }

    return this.jsonResponse({ error: `Unhandled ${ method } ${ endpoint }` }, 404);
  }

  private findActiveByPath(fullPath: string): StoredFileRecord | undefined {
    for (const rec of this.filesById.values()) {
      if (rec.deletedAt === null && rec.path === fullPath) return rec;
    }
    return undefined;
  }

  private findTrashedByPath(fullPath: string): StoredFileRecord | undefined {
    for (const rec of this.filesById.values()) {
      if (rec.deletedAt !== null && rec.path === fullPath) return rec;
    }
    return undefined;
  }

  private jsonResponse(body: unknown, status: number): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    });
  }
}

interface FakeDbState {
  bundles:  Map<string, Record<string, any>>;
  entries:  Map<string, Array<Record<string, any>>>;
  packages: Map<string, Record<string, any>>;
  pkgItems: Map<string, Array<Record<string, any>>>;
}

function cloneDbState(state: FakeDbState): FakeDbState {
  return {
    bundles:  new Map([...state.bundles.entries()].map(([k, v]) => [k, structuredClone(v)])),
    entries:  new Map([...state.entries.entries()].map(([k, v]) => [k, structuredClone(v)])),
    packages: new Map([...state.packages.entries()].map(([k, v]) => [k, structuredClone(v)])),
    pkgItems: new Map([...state.pkgItems.entries()].map(([k, v]) => [k, structuredClone(v)])),
  };
}

/**
 * Deterministic in-memory Postgres transactional stub supporting
 * `installed_files_bundles`, `installed_files_bundle_entries`,
 * `installed_packages`, and `installed_package_items`.
 * Automatically rolls back all writes when a transaction callback throws.
 */
export class FakeMarketplacePostgres implements InstalledFilesBundleDatabase {
  private state: FakeDbState = {
    bundles:  new Map(),
    entries:  new Map(),
    packages: new Map(),
    pkgItems: new Map(),
  };

  /** Optional hook: throw on the Nth transaction (1-based) to simulate Phase 2 DB failure. */
  failNextTransactionError: Error | null = null;

  getBundles(): Record<string, any>[] {
    return [...this.state.bundles.values()];
  }

  getBundle(slug: string): Record<string, any> | undefined {
    return this.state.bundles.get(slug);
  }

  getEntries(slug: string): Record<string, any>[] {
    return this.state.entries.get(slug) ?? [];
  }

  getPackage(slug: string): Record<string, any> | undefined {
    return this.state.packages.get(slug);
  }

  getPackageItems(slug: string): Record<string, any>[] {
    return this.state.pkgItems.get(slug) ?? [];
  }

  createRepository(): InstalledFilesBundleRepository {
    return new InstalledFilesBundleRepository(this);
  }

  async query<T = any>(text: string, params: any[] = []): Promise<T[]> {
    return (await this.execOnState(this.state, text, params)).rows as T[];
  }

  async queryOne<T = any>(text: string, params: any[] = []): Promise<T | null> {
    const rows = await this.query<T>(text, params);
    return rows[0] ?? null;
  }

  async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    if (this.failNextTransactionError) {
      const err = this.failNextTransactionError;
      this.failNextTransactionError = null;
      throw err;
    }

    const working = cloneDbState(this.state);
    const client = {
      query: async (sql: string, params: any[] = []) => this.execOnState(working, sql, params),
    } as unknown as PoolClient;

    const result = await callback(client);
    this.state = working;
    return result;
  }

  private async execOnState(
    db: FakeDbState,
    rawSql: string,
    params: any[],
  ): Promise<{ rows: any[]; rowCount: number }> {
    const sql = rawSql.replace(/\s+/g, ' ').trim();

    // --- installed_files_bundles ---
    if (/^SELECT .* FROM installed_files_bundles WHERE slug = \$1$/i.test(sql)) {
      const row = db.bundles.get(String(params[0]));
      return { rows: row ? [structuredClone(row)] : [], rowCount: row ? 1 : 0 };
    }
    if (/^SELECT .* FROM installed_files_bundles WHERE authority_id = \$1 AND collection_id = \$2 AND LOWER\(target_path\) = LOWER\(\$3\)/i.test(sql)) {
      const [auth, col, target] = params.map(String);
      const found = [...db.bundles.values()].find(
        b => b.authority_id === auth && b.collection_id === col && String(b.target_path).toLowerCase() === target.toLowerCase(),
      );
      return { rows: found ? [structuredClone(found)] : [], rowCount: found ? 1 : 0 };
    }
    if (/^SELECT .* FROM installed_files_bundles WHERE package_slug = \$1/i.test(sql)) {
      const rows = [...db.bundles.values()]
        .filter(b => b.package_slug === String(params[0]))
        .map(r => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (/^SELECT .* FROM installed_files_bundles ORDER BY/i.test(sql)) {
      const rows = [...db.bundles.values()].map(r => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (/^INSERT INTO installed_files_bundles/i.test(sql)) {
      const now = new Date().toISOString();
      const row = {
        slug:          String(params[0]),
        template_id:   String(params[1]),
        package_slug:  params[2] == null ? null : String(params[2]),
        version:       String(params[3]),
        name:          String(params[4]),
        authority_id:  String(params[5]),
        collection_id: String(params[6]),
        target_path:   String(params[7]),
        is_files_app:  Boolean(params[8]),
        manifest:      typeof params[9] === 'string' ? JSON.parse(params[9]) : params[9],
        author:        params[10] == null ? null : String(params[10]),
        installed_at:  params[11] ? String(params[11]) : (db.bundles.get(String(params[0]))?.installed_at ?? now),
        updated_at:    params[12] ? String(params[12]) : now,
      };
      db.bundles.set(row.slug, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (/^DELETE FROM installed_files_bundles WHERE slug = \$1/i.test(sql)) {
      const slug = String(params[0]);
      const pkgFilter = params[1] ?? null;
      const existing = db.bundles.get(slug);
      if (!existing || (pkgFilter !== null && existing.package_slug !== String(pkgFilter))) {
        return { rows: [], rowCount: 0 };
      }
      db.bundles.delete(slug);
      db.entries.delete(slug);
      return { rows: [{ slug }], rowCount: 1 };
    }

    // --- installed_files_bundle_entries ---
    if (/^SELECT .* FROM installed_files_bundle_entries WHERE bundle_slug = \$1/i.test(sql)) {
      const rows = (db.entries.get(String(params[0])) ?? []).map(r => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (/^DELETE FROM installed_files_bundle_entries WHERE bundle_slug = \$1$/i.test(sql)) {
      db.entries.delete(String(params[0]));
      return { rows: [], rowCount: 0 };
    }
    if (/^INSERT INTO installed_files_bundle_entries/i.test(sql)) {
      const slug = String(params[0]);
      const list = db.entries.get(slug) ?? [];
      list.push({
        bundle_slug:          slug,
        relative_path:        String(params[1]),
        file_id:              String(params[2]),
        installed_version_id: String(params[3]),
        content_sha256:       String(params[4]),
        seed_only:            Boolean(params[5]),
        skipped_existing:     Boolean(params[6]),
        updated_at:           params[7] ? String(params[7]) : new Date().toISOString(),
      });
      db.entries.set(slug, list);
      return { rows: [], rowCount: 1 };
    }

    // --- installed_packages ---
    if (/^SELECT .* FROM installed_packages WHERE slug = \$1 OR template_id = \$2$/i.test(sql)) {
      const slug = String(params[0]);
      const templateId = String(params[1]);
      const found = db.packages.get(slug) ?? [...db.packages.values()].find(p => p.template_id === templateId);
      return { rows: found ? [structuredClone(found)] : [], rowCount: found ? 1 : 0 };
    }
    if (/^INSERT INTO installed_packages/i.test(sql)) {
      const row = {
        slug:         String(params[0]),
        template_id:  String(params[1]),
        version:      String(params[2]),
        name:         String(params[3]),
        title:        String(params[4]),
        icon:         String(params[5] ?? ''),
        manifest:     typeof params[6] === 'string' ? JSON.parse(params[6]) : params[6],
        installed_at: db.packages.get(String(params[0]))?.installed_at ?? new Date().toISOString(),
      };
      db.packages.set(row.slug, row);
      return { rows: [structuredClone(row)], rowCount: 1 };
    }
    if (/^DELETE FROM installed_packages WHERE slug = \$1$/i.test(sql)) {
      const slug = String(params[0]);
      const existed = db.packages.delete(slug);
      db.pkgItems.delete(slug);
      return { rows: [], rowCount: existed ? 1 : 0 };
    }

    // --- installed_package_items ---
    if (/^SELECT .* FROM installed_package_items WHERE package_slug = \$1/i.test(sql)) {
      const rows = (db.pkgItems.get(String(params[0])) ?? []).map(r => structuredClone(r));
      return { rows, rowCount: rows.length };
    }
    if (/^DELETE FROM installed_package_items WHERE package_slug = \$1$/i.test(sql)) {
      db.pkgItems.delete(String(params[0]));
      return { rows: [], rowCount: 0 };
    }
    if (/^INSERT INTO installed_package_items/i.test(sql)) {
      const pkgSlug = String(params[0]);
      const list = db.pkgItems.get(pkgSlug) ?? [];
      list.push({
        package_slug:          pkgSlug,
        kind:                  String(params[1]),
        item_slug:             String(params[2]),
        installed_template_id: String(params[3]),
      });
      db.pkgItems.set(pkgSlug, list);
      return { rows: [], rowCount: 1 };
    }

    return { rows: [], rowCount: 0 };
  }
}

export async function createZipBuffer(entries: Record<string, string | Buffer>): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    for (const [entryPath, content] of Object.entries(entries)) {
      zip.addBuffer(Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8'), entryPath);
    }
    zip.end();

    const chunks: Buffer[] = [];
    zip.outputStream.on('data', (chunk: Buffer) => chunks.push(chunk));
    zip.outputStream.on('error', reject);
    zip.outputStream.on('end', () => resolve(Buffer.concat(chunks)));
  });
}

export function createTestSigningHarness() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const keysJson = JSON.stringify({
    requireSignatures: false,
    keys:              [{ keyId: 'sulla-marketplace-v1', publicKey: publicKeyPem, enabled: true }],
  });
  const verifier = new MarketplaceSignatureVerifier({
    keysPath:     '/virtual/trusted-keys.json',
    env:          {},
    readFileSync: () => keysJson,
  });

  const signArtifact = <T extends Record<string, unknown>>(
    unsignedManifest: T,
    payload: Buffer,
  ): { manifest: T & MarketplaceSignatureManifest; headers: MarketplaceDownloadHeaders } => {
    const integrity = verifier.artifactHash(unsignedManifest, payload);
    const sigBase64 = sign(null, Buffer.from(integrity, 'utf8'), privateKey).toString('base64');
    const manifest = {
      ...unsignedManifest,
      integrity,
      signature: {
        algorithm: 'ed25519' as const,
        keyId:     'sulla-marketplace-v1',
        value:     sigBase64,
      },
    };
    return {
      manifest,
      headers: {
        integrity,
        signature: `ed25519;sulla-marketplace-v1;${ sigBase64 }`,
      },
    };
  };

  return { verifier, signArtifact };
}

export async function buildSignedStandaloneBundle(params: {
  slug:       string;
  version:    string;
  targetRoot: FilesTargetRoot;
  targetSlug: string;
  files:      Record<string, string>;
  seedOnly?:  string[];
  hasApp?:    boolean;
  signing:    ReturnType<typeof createTestSigningHarness>;
}) {
  const seedSet = new Set(params.seedOnly ?? []);
  const targetPath = `${ params.targetRoot }/${ params.targetSlug }`;
  const zipEntries: Record<string, Buffer> = {};
  const bundleFiles: FilesBundleManifestFile[] = [];
  let totalBytes = 0;

  for (const [relPath, text] of Object.entries(params.files).sort(([a], [b]) => a.localeCompare(b))) {
    const buf = Buffer.from(text, 'utf8');
    totalBytes += buf.byteLength;
    const prefixedPath = `${ params.slug }/${ relPath }`;
    zipEntries[prefixedPath] = buf;
    bundleFiles.push({
      path:   prefixedPath,
      size:   buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
      ...(seedSet.has(relPath) ? { seedOnly: true } : {}),
    });
  }

  const zipBuffer = await createZipBuffer(zipEntries);
  const unsignedManifest: StandaloneFilesManifest = {
    apiVersion:      'sulla/v3',
    kind:            'Files',
    manifestVersion: 1,
    metadata:        {
      slug:    params.slug,
      name:    params.slug,
      version: params.version,
    },
    filesSummary: {
      targetRoot:     params.targetRoot,
      targetSlug:     params.targetSlug,
      targetPath,
      fileCount:      bundleFiles.length,
      totalBytes,
      seedOnly:       [...seedSet].sort(),
      hasAppManifest: params.hasApp === true,
    },
    bundle: {
      bundleSchemaVersion: 1,
      totalSize:           totalBytes,
      files:               bundleFiles,
    },
  };

  const { manifest, headers } = params.signing.signArtifact(
    unsignedManifest as unknown as Record<string, unknown>,
    zipBuffer,
  );

  return {
    detail: {
      id:             `tpl-${ params.slug }-${ params.version }`,
      slug:           params.slug,
      name:           params.slug,
      version:        params.version,
      manifest,
      author_display: 'Sulla Test',
    },
    zipBuffer,
    headers,
  };
}

export function buildPackageFilesItem(params: {
  slug:       string;
  version:    string;
  targetRoot: FilesTargetRoot;
  targetSlug: string;
  files:      Record<string, string>;
  seedOnly?:  string[];
  hasApp?:    boolean;
}): { item: PackageFilesContentItem; zipEntries: Record<string, Buffer> } {
  const seedSet = new Set(params.seedOnly ?? []);
  const targetPath = `${ params.targetRoot }/${ params.targetSlug }`;
  const zipEntries: Record<string, Buffer> = {};
  const manifestFiles: FilesBundleManifestFile[] = [];
  let totalBytes = 0;

  for (const [relPath, text] of Object.entries(params.files).sort(([a], [b]) => a.localeCompare(b))) {
    const buf = Buffer.from(text, 'utf8');
    totalBytes += buf.byteLength;
    zipEntries[`files/${ params.slug }/${ relPath }`] = buf;
    manifestFiles.push({
      path:   relPath,
      size:   buf.byteLength,
      sha256: createHash('sha256').update(buf).digest('hex'),
      ...(seedSet.has(relPath) ? { seedOnly: true } : {}),
    });
  }

  const item: PackageFilesContentItem = {
    kind:         'files',
    slug:         params.slug,
    version:      params.version,
    bundleMode:   'zip',
    targetRoot:   params.targetRoot,
    targetSlug:   params.targetSlug,
    targetPath,
    zipPrefix:    `files/${ params.slug }/`,
    files:        manifestFiles,
    filesSummary: {
      targetRoot:     params.targetRoot,
      targetSlug:     params.targetSlug,
      targetPath,
      fileCount:      manifestFiles.length,
      totalBytes,
      seedOnly:       [...seedSet].sort(),
      hasAppManifest: params.hasApp === true,
    },
    manifest: {
      apiVersion:   'sulla/v3',
      kind:         'Files',
      metadata:     { slug: params.slug, name: params.slug, version: params.version },
      bundleMode:   'zip',
      bundlePrefix: `files/${ params.slug }/`,
    },
  };

  return { item, zipEntries };
}
