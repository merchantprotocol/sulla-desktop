// SPDX-License-Identifier: GPL-2.0-or-later
import { FilesHttpError } from '@pkg/agent/files/containerClient';

/** One stored version of a Files item. */
export interface StoredVersion { id: string; bytes: Uint8Array; message: string }

/** One Files item with its full version history, as the Files service keeps it. */
export interface StoredFile { id: string; collectionId: string; path: string; mime: string; versions: StoredVersion[] }

export interface RecordedRequest { method: string; path: string; query: URLSearchParams; headers: Record<string, string>; bytes?: Uint8Array }

/**
 * Stands in for the Sulla Files HTTP API the agent spreadsheet tools call
 * (metadata, versioned download, compare-and-swap upload). Only the network hop is faked:
 * versions, CAS refusals, no-base uploads (saved on the head) and create-only behave like the real
 * service (FileContentWriteRoutes).
 */
export class InMemorySpreadsheetFiles {
  readonly requests: RecordedRequest[] = [];
  private readonly files = new Map<string, StoredFile>();
  private readonly folders = new Set<string>();
  private sequence = 0;

  add(path: string, bytes: Uint8Array, options: { collectionId?: string; mime?: string; id?: string } = {}): StoredFile {
    const id = options.id ?? `file-${ ++this.sequence }-${ path.split('/').at(-1) }`;
    const file: StoredFile = {
      id,
      collectionId: options.collectionId ?? 'collection-1',
      path,
      mime:         options.mime ?? '',
      versions:     [{ id: `${ id }-v1`, bytes: new Uint8Array(bytes), message: 'seed' }],
    };

    this.files.set(id, file);

    return file;
  }

  addFolder(path: string): void {
    this.folders.add(this.normalize(path));
  }

  get(fileId: string): StoredFile {
    const file = this.files.get(fileId);

    if (!file) throw new Error(`no stored file ${ fileId }`);

    return file;
  }

  byPath(path: string): StoredFile | undefined {
    const wanted = this.normalize(path);

    return [...this.files.values()].find(file => this.normalize(file.path) === wanted);
  }

  all(): StoredFile[] {
    return [...this.files.values()];
  }

  current(fileId: string): StoredVersion {
    return this.get(fileId).versions.at(-1)!;
  }

  /** The object passed to SpreadsheetAgentService as its SpreadsheetFilesPort. */
  get port() {
    return {
      agentFilesJson:    async(path: string, _input: unknown, init?: RequestInit) => (await this.handle(path, init)).json(),
      agentFilesRequest: (path: string, _input: unknown, init?: RequestInit) => this.handle(path, init),
    };
  }

  async handle(rawPath: string, init: RequestInit = {}): Promise<Response> {
    const url = new URL(rawPath, 'http://files.test');
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = Object.fromEntries(new Headers(init.headers as HeadersInit | undefined).entries());
    const bytes = init.body === undefined || init.body === null ? undefined : await this.bodyBytes(init.body);

    this.requests.push({ method, path: url.pathname, query: url.searchParams, headers, bytes });

    const download = /^\/v1\/files\/([^/]+)\/download$/.exec(url.pathname);
    const metadata = /^\/v1\/files\/([^/]+)$/.exec(url.pathname);

    if (method === 'GET' && download) return this.download(decodeURIComponent(download[1]), url.searchParams.get('versionId'));
    if (method === 'PUT' && url.pathname === '/v1/files/upload') return this.upload(url.searchParams, headers, bytes ?? new Uint8Array());
    if (method === 'GET' && metadata && metadata[1] !== 'upload') return this.metadata(decodeURIComponent(metadata[1]));
    throw new FilesHttpError(404, `In-memory Files has no route for ${ method } ${ url.pathname }`);
  }

  private metadata(fileId: string): Response {
    const file = this.files.get(fileId);

    if (!file) throw new FilesHttpError(404, `Files item ${ fileId } not found`);

    return Response.json({
      id:                 file.id,
      collection_id:      file.collectionId,
      path:               file.path,
      name:               file.path.split('/').at(-1),
      mime:               file.mime,
      current_version_id: file.versions.at(-1)!.id,
    });
  }

  private download(fileId: string, versionId: string | null): Response {
    const file = this.get(fileId);
    const version = versionId ? file.versions.find(item => item.id === versionId) : file.versions.at(-1);

    if (!version) throw new FilesHttpError(404, `version ${ versionId } not found`);

    return new Response(Buffer.from(version.bytes));
  }

  private upload(query: URLSearchParams, headers: Record<string, string>, bytes: Uint8Array): Response {
    const path = query.get('path') ?? '';
    const baseVersionId = query.get('baseVersionId');
    const existing = this.byPath(path);
    const expected = headers['x-sulla-expected-bytes'];

    if (expected !== undefined && Number(expected) !== bytes.byteLength) throw new FilesHttpError(400, 'byte count mismatch');
    const createOnly = query.get('ifNoneMatch') === '*' || headers['if-none-match'] === '*' || query.get('createOnly') === 'true';

    if (createOnly && this.folders.has(this.normalize(path))) {
      throw new FilesHttpError(409, 'A file or folder already exists at this Files path.', 'FILE_ALREADY_EXISTS');
    }
    if (existing && createOnly) {
      throw new FilesHttpError(409, `${ path } already exists`, 'ALREADY_EXISTS', existing.versions.at(-1)!.id);
    }
    if (existing) {
      const current = existing.versions.at(-1)!.id;

      // Like the real route: no base saves a new version on the head; a stale base is refused.
      if (baseVersionId !== null && baseVersionId !== current) throw new FilesHttpError(409, 'version conflict', 'VERSION_CONFLICT', current);
      const version = { id: `${ existing.id }-v${ existing.versions.length + 1 }`, bytes, message: query.get('message') ?? '' };

      existing.versions.push(version);

      return Response.json({ id: existing.id, current_version_id: version.id });
    }
    const created = this.add(path, bytes, { collectionId: query.get('collectionId') ?? 'collection-1', mime: headers['content-type'] ?? '' });

    created.versions[0].message = query.get('message') ?? '';

    return Response.json({ id: created.id, file_id: created.id, current_version_id: created.versions[0].id });
  }

  private async bodyBytes(body: BodyInit): Promise<Uint8Array> {
    if (body instanceof Uint8Array) return new Uint8Array(body);

    return new Uint8Array(await new Response(body).arrayBuffer());
  }

  private normalize(path: string): string {
    return path.replace(/^\/mnt\/sulla-files\//u, '').replace(/^\/+/u, '');
  }
}
