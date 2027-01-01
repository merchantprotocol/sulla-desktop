// SPDX-License-Identifier: GPL-2.0-or-later
import { FilesHttpError } from '../../../../files/containerClient';

interface StoredVersion { id: string; bytes: Buffer; message: string }
interface RecordedRequest { method: string; path: string; body?: unknown }

/**
 * A Sulla Files stand-in for one collection: versioned binary files, compare-and-swap uploads
 * on baseVersionId (409 VERSION_CONFLICT on a stale base), history, restore and agent HTML files.
 * Only the network edge is faked; the agent tools, codecs and database core under test are real.
 */
export class VersionedFilesServer {
  readonly requests: RecordedRequest[] = [];
  readonly textFiles = new Map<string, string>();
  private readonly versions = new Map<string, StoredVersion[]>();
  private readonly paths = new Map<string, string>();
  private counter = 0;

  constructor(private readonly collectionId = 'col-brightline') {}

  /** Adds a file and returns its first version id. */
  seed(fileId: string, filePath: string, bytes: Uint8Array): string {
    const id = this.nextVersion();

    this.versions.set(fileId, [{ id, bytes: Buffer.from(bytes), message: 'seed' }]);
    this.paths.set(filePath, fileId);

    return id;
  }

  /** Someone else saves first (a person in the grid), so a held base goes stale. */
  writeBehindTheAgentsBack(fileId: string, bytes: Uint8Array): string {
    const id = this.nextVersion();

    this.history(fileId).unshift({ id, bytes: Buffer.from(bytes), message: 'concurrent save' });

    return id;
  }

  current(fileId: string): StoredVersion {
    return this.history(fileId)[0];
  }

  history(fileId: string): StoredVersion[] {
    const history = this.versions.get(fileId);

    if (!history) throw new FilesHttpError(404, `No file ${ fileId }`);

    return history;
  }

  get uploads(): RecordedRequest[] {
    return this.requests.filter(request => request.method === 'PUT' && request.path.startsWith('/v1/files/upload'));
  }

  // SpreadsheetFilesPort ---------------------------------------------------------------

  async agentFilesJson<T = any>(requestPath: string, _input: unknown, init: RequestInit = {}): Promise<T> {
    const response = await this.request(requestPath, init);

    return (response.status === 204 ? undefined : await response.json()) as T;
  }

  async agentFilesRequest(requestPath: string, _input: unknown, init: RequestInit = {}): Promise<Response> {
    return this.request(requestPath, init);
  }

  /** FilesTool.containerRequest replacement for tool-level specs. */
  async request(requestPath: string, init: RequestInit = {}): Promise<Response> {
    const method = (init.method ?? 'GET').toUpperCase();
    const url = new URL(requestPath, 'http://files.test');
    const body = init.body instanceof Uint8Array ? Buffer.from(init.body) : typeof init.body === 'string' ? this.parse(init.body) : undefined;

    this.requests.push({ method, path: requestPath, body });
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (method === 'GET' && url.pathname === '/v1/files/resolve') {
      const relative = String(url.searchParams.get('path')).replace('/mnt/sulla-files/', '');
      const fileId = this.paths.get(relative);

      return fileId ? this.json({ kind: 'file', fileId }) : this.json({ error: 'not found' }, 404);
    }
    if (method === 'PUT' && url.pathname === '/v1/files/upload') return this.upload(url, body as Buffer);
    if (method === 'POST' && url.pathname === '/v1/agent-files') {
      const { path: pagePath, content } = body as { path: string; content: string };

      this.textFiles.set(pagePath, content);

      return this.json({ fileId: `html-${ pagePath }`, versionId: this.nextVersion() });
    }
    if (parts[0] === 'v1' && parts[1] === 'files' && parts[2]) {
      const fileId = parts[2];

      if (parts.length === 3 && method === 'GET') return this.json(this.metadata(fileId));
      if (parts[3] === 'download') {
        const wanted = url.searchParams.get('versionId');
        const version = this.history(fileId).find(entry => entry.id === wanted);

        return version ? new Response(new Uint8Array(version.bytes)) : this.json({ error: 'no version' }, 404);
      }
      if (parts[3] === 'history') return this.json(this.history(fileId).map(entry => ({ id: entry.id, message: entry.message })));
      if (parts[3] === 'restore' && method === 'POST') {
        const { versionId, expectedVersionId } = body as { versionId: string; expectedVersionId: string };

        if (expectedVersionId !== this.current(fileId).id) throw new FilesHttpError(409, 'stale', 'VERSION_CONFLICT', this.current(fileId).id);
        const restored = this.history(fileId).find(entry => entry.id === versionId)!;
        const id = this.nextVersion();

        this.history(fileId).unshift({ id, bytes: restored.bytes, message: `restore ${ versionId }` });

        return this.json({ current_version_id: id });
      }
    }

    return this.json({ error: `unhandled ${ method } ${ requestPath }` }, 404);
  }

  private upload(url: URL, bytes: Buffer): Response {
    const filePath = String(url.searchParams.get('path'));
    const fileId = this.paths.get(filePath);
    const base = url.searchParams.get('baseVersionId');

    if (!fileId) return this.json({ error: 'no file' }, 404);
    if (!base || base !== this.current(fileId).id) {
      throw new FilesHttpError(409, 'The file changed since base version', 'VERSION_CONFLICT', this.current(fileId).id);
    }
    const id = this.nextVersion();

    this.history(fileId).unshift({ id, bytes, message: String(url.searchParams.get('message')) });

    return this.json({ current_version_id: id });
  }

  private metadata(fileId: string) {
    const filePath = [...this.paths].find(([, id]) => id === fileId)![0];

    return {
      collection_id: this.collectionId, current_version_id: this.current(fileId).id, path: filePath,
      name: filePath.split('/').pop(), mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    };
  }

  private json(value: unknown, status = 200): Response {
    return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  }

  private parse(text: string): unknown {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }

  private nextVersion(): string {
    this.counter += 1;

    return `v${ this.counter }`;
  }
}
