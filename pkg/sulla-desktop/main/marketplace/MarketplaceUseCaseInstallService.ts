// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FilesListingPager } from '@pkg/agent/files/FilesListingPager';
import type { StoredFile } from '@pkg/agent/database/models/MarketplaceArtifactModel';
import { getSullaFilesClient } from '@pkg/main/sullaFilesClient';
import type { SullaFilesClient, FilesRequestOptions } from '@pkg/main/sullaFilesClient';
import { isRetiredCodingManagerSlug } from '@pkg/agent/builtinAgents/index';
import { MarketplaceArtifactStateReader, MarketplaceBundleFilePolicy } from './databaseInstaller';

type UseCaseType = 'agents' | 'skills' | 'workflows' | 'functions' | 'recipes';
type MarketplaceKind = 'agent' | 'skill' | 'routine' | 'function' | 'recipe';

interface FilesRow {
  id: string;
  path?: string;
  current_version_id?: string;
  published_version_id?: string | null;
  deleted_at?: unknown;
}

interface FileVersionDetails {
  file?: { path?: string; published_version_id?: string | null };
  version?: { message?: string; created_at?: string; created_by_id?: string };
  content_base64?: string;
}

interface UseCaseWriteResult {
  fileId: string;
  versionId: string;
  path: string;
  previousVersionId?: string;
  publishedVersionId: string | null;
  deleted: boolean;
}

export interface MarketplaceUseCaseInstallResult {
  state: 'published' | 'local-edit-kept';
  updated: boolean;
  warning?: string;
  confirmationMessage?: string;
  overwriteBlocked?: boolean;
  files: UseCaseWriteResult[];
}

export interface MarketplaceUseCaseInstalledFile {
  templateId: string;
  kind: MarketplaceKind;
  slug: string;
  name: string;
  version: string;
  installedAt: string;
  path: string;
}

interface InstallFile {
  name: string;
  content: StoredFile;
}

const INSTALL_AGENT = 'sulla-marketplace-install';
const REVIEW_HEADER = 'locked-v1';
const FILE_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const SLUG = /^[a-z0-9][a-z0-9._-]*$/i;

/** Writes Marketplace definitions through Files and publishes each exact version as the install approval. */
export class MarketplaceUseCaseInstallService {
  constructor(
    private readonly files: Pick<SullaFilesClient, 'request' | 'currentAuthorityId'> = getSullaFilesClient(),
    private readonly artifactState: Pick<MarketplaceArtifactStateReader, 'read'> = new MarketplaceArtifactStateReader(),
  ) {}

  /** Non-package installs publish through Files; database-only user edits are never overwritten without a Files history seed. */
  async install(kind: MarketplaceKind, slug: string, version: string, templateId: string, files: Record<string, StoredFile>, overwrite = false): Promise<MarketplaceUseCaseInstallResult> {
    if (!SLUG.test(slug) || slug === '.' || slug === '..') throw new Error('Marketplace item has an invalid slug.');
    if (kind === 'agent' && isRetiredCodingManagerSlug(slug)) throw new Error(`agents/${ slug } is retired and cannot be installed`);
    if (!templateId.trim()) throw new Error('Marketplace item has no template id.');
    if (!version.trim()) throw new Error('Marketplace item has no version.');
    const type = this.typeFor(kind);
    const folderPath = `Use Cases/${ type }/${ slug }`;
    const items = this.filesFrom(files);
    if (!items.length) throw new Error(`Marketplace ${ kind } ${ slug } has no files to install.`);

    const authorityId = await this.files.currentAuthorityId();
    if (!authorityId) throw new Error('Sign in to Files before installing Marketplace items.');
    const collectionId = await this.json<{ collectionId?: string }>('/v1/agent-files/use-case-collection', {}, this.agentAuthority());
    if (!collectionId.collectionId) throw new Error('Files did not return the Use Cases collection.');
    const existing = await this.currentFiles(collectionId.collectionId, folderPath);
    const incoming = new Map<string, InstallFile>(items.map(file => [`${ folderPath }/${ file.name }`, file] as const));
    const guard = overwrite ? undefined : await this.protectLocalEdits(kind, slug, existing, incoming);
    if (guard) return { state: 'local-edit-kept', updated: false, warning: guard, files: [] };
    const primary = this.primaryNames(kind).find(name => incoming.has(`${ folderPath }/${ name }`));
    if (primary && !existing.has(`${ folderPath }/${ primary }`)) {
      const current = await this.artifactState.read(kind, slug);
      if (current.exists) {
        const localEdit = current.contentEdited;
        const protectedSource = current.systemOwned || !['marketplace', 'local', 'user'].includes(current.sourceKind ?? '');
        if (localEdit) {
          const warning = `Local edit kept for ${ this.displayKind(kind) } ${ slug }; the Marketplace version was not applied. Its current database content is not present in Files, so overwrite is blocked even after confirmation to avoid losing a restorable version.`;
          return { state: 'local-edit-kept', updated: false, warning, overwriteBlocked: true, files: [] };
        }
        if (protectedSource && !overwrite) {
          const source = current.systemOwned ? 'built-in/system' : current.sourceKind ?? 'unknown';
          const warning = `Existing ${ source } ${ this.displayKind(kind) } ${ slug } was kept; the Marketplace version was not applied. Reinstall with overwrite only if you want to replace it.`;
          const confirmationMessage = `Marketplace found an existing ${ source } ${ this.displayKind(kind) } ${ slug } only in the runtime database. Replace it with the Marketplace version? The old row is not currently in Files history.`;
          return { state: 'local-edit-kept', updated: false, warning, confirmationMessage, files: [] };
        }
      }
    }

    const installMessage = this.installMessage(kind, slug, version, templateId);
    const writes = await this.writeFiles(collectionId.collectionId, folderPath, items, existing, installMessage);
    // Publish the definition file last so the runtime projector cannot observe the new manifest
    // before its support files have been written and published.
    for (const write of this.primaryLast(kind, writes)) {
      await this.publish(write, installMessage, authorityId);
    }

    const retainedPaths = await this.removeStalePublishedFiles(kind, slug, folderPath, incoming, existing, authorityId, overwrite);
    const warning = retainedPaths.length
      ? `Files no longer included in the Marketplace bundle remain published: ${ retainedPaths.join(', ') }.`
      : undefined;
    return { state: 'published', updated: existing.size > 0, ...(warning ? { warning } : {}), files: writes };
  }

  async listInstalled(): Promise<MarketplaceUseCaseInstalledFile[]> {
    const collection = await this.json<{ collectionId?: string }>('/v1/agent-files/use-case-collection', {}, this.agentAuthority());
    if (!collection.collectionId) throw new Error('Files did not return the Use Cases collection.');
    const installed = new Map<string, MarketplaceUseCaseInstalledFile>();
    for (const kind of ['agent', 'skill', 'routine', 'function', 'recipe'] as const) {
      const type = this.typeFor(kind);
      for await (const page of FilesListingPager.pages<FilesRow>(
        url => this.files.request(url, {}, this.agentAuthority()), '/v1/files',
        { collectionId: collection.collectionId, path: `Use Cases/${ type }` },
      )) {
        for (const row of page) {
          if (!row.path?.startsWith(`Use Cases/${ type }/`) || !row.published_version_id || row.deleted_at != null ||
              !this.primaryNames(kind).some(name => row.path?.endsWith(`/${ name }`))) continue;
          const details = await this.versionDetails(row.id, row.published_version_id);
          const parsed = this.parseInstallMessage(details.version?.message ?? '');
          if (!parsed || parsed.kind !== kind) continue;
          installed.set(`${ kind }:${ parsed.slug }`, {
            templateId: parsed.templateId,
            kind,
            slug: parsed.slug,
            name: parsed.slug,
            version: parsed.version,
            installedAt: details.version?.created_at ?? '',
            path: `/mnt/sulla-files/Use Cases/${ type }/${ parsed.slug }`,
          });
        }
      }
    }
    return [...installed.values()];
  }

  private async protectLocalEdits(
    kind: MarketplaceKind,
    slug: string,
    existing: Map<string, FilesRow>,
    incoming: Map<string, InstallFile>,
  ): Promise<string | undefined> {
    const marker = this.installMarker(kind, slug);
    for (const row of existing.values()) {
      if (!row.path) continue;
      const bundleFile = incoming.get(row.path);
      if (!bundleFile) continue;
      const currentVersionId = row.current_version_id ?? row.published_version_id;
      if (!currentVersionId) continue;
      const current = await this.versionDetails(row.id, currentVersionId);
      if (current.version?.created_by_id === INSTALL_AGENT && current.version.message?.startsWith(marker)) continue;
      if (this.matchesBundleContent(current, bundleFile)) continue;
      return `Local edit kept for ${ this.displayKind(kind) } ${ slug }; the Marketplace version was not applied. Reinstall with overwrite to replace it; your edit stays in Files history.`;
    }
    return undefined;
  }

  private matchesBundleContent(version: FileVersionDetails, bundleFile: InstallFile): boolean {
    if (typeof version.content_base64 !== 'string') return false;
    const existing = Buffer.from(version.content_base64, 'base64');
    const incoming = typeof bundleFile.content === 'string'
      ? Buffer.from(bundleFile.content, 'utf8')
      : Buffer.from(bundleFile.content.content, 'base64');
    return existing.equals(incoming);
  }

  private async currentFiles(collectionId: string, folderPath: string): Promise<Map<string, FilesRow>> {
    const current = new Map<string, FilesRow>();
    for (const trash of [false, true]) {
      const parameters = { collectionId, path: folderPath, ...(trash ? { trash: 'true' } : {}) };
      for await (const page of FilesListingPager.pages<FilesRow>(
        url => this.files.request(url, {}, this.agentAuthority()), '/v1/files', parameters,
      )) {
        for (const row of page) {
          if (!row.path || !row.id || (trash && current.has(row.path))) continue;
          current.set(row.path, row);
        }
      }
    }
    return current;
  }

  private async writeFiles(
    collectionId: string,
    folderPath: string,
    files: InstallFile[],
    existing: Map<string, FilesRow>,
    installMessage: string,
  ): Promise<UseCaseWriteResult[]> {
    const results: UseCaseWriteResult[] = [];
    for (const file of files) {
      const filePath = `${ folderPath }/${ file.name }`;
      const current = existing.get(filePath);
      const content = typeof file.content === 'string'
        ? { content: file.content }
        : { contentBase64: file.content.content };
      const mime = file.name.endsWith('.json') ? 'application/json'
        : /\.ya?ml$/i.test(file.name) ? 'text/yaml'
          : file.name.endsWith('.md') ? 'text/markdown' : 'application/octet-stream';
      const response = await this.json<{ fileId?: string; versionId?: string; path?: string }>('/v1/agent-files', {
        method: 'POST',
        body: JSON.stringify({
          collectionId,
          path: filePath,
          ...content,
          expectedVersionId: current?.current_version_id,
          reviveTrashed: current?.deleted_at != null,
          mime,
          message: installMessage,
        }),
      }, this.agentAuthority());
      if (!response.fileId || !response.versionId) throw new Error(`Files did not return the installed version for ${ filePath }.`);
      results.push({
        fileId: response.fileId,
        versionId: response.versionId,
        path: filePath,
        ...(current?.current_version_id ? { previousVersionId: current.current_version_id } : {}),
        publishedVersionId: current?.published_version_id ?? null,
        deleted: current?.deleted_at != null,
      });
    }
    return results;
  }

  /** Trashes stale files still owned by this Marketplace install, plus any Python bytecode; Files keeps their old versions in history. */
  private async removeStalePublishedFiles(
    kind: MarketplaceKind,
    slug: string,
    folderPath: string,
    incoming: Map<string, InstallFile>,
    existing: Map<string, FilesRow>,
    authorityId: string,
    overwrite: boolean,
  ): Promise<string[]> {
    const retainedPaths: string[] = [];
    for (const row of existing.values()) {
      if (!row.path || !row.path.startsWith(`${ folderPath }/`) || incoming.has(row.path) || row.deleted_at != null) continue;

      // Compiled Python bytecode is never user content and is never bundled, so it is trashed whatever its owner.
      if (MarketplaceBundleFilePolicy.isGeneratedCacheFile(row.path.slice(folderPath.length + 1))) {
        await this.trash(row, authorityId);
        continue;
      }
      if (!row.published_version_id) continue;

      // Preserve a newer local draft unless the caller explicitly chose to overwrite this Use Case.
      const currentVersionId = row.current_version_id ?? row.published_version_id;
      if (currentVersionId !== row.published_version_id && !overwrite) {
        retainedPaths.push(row.path);
        continue;
      }

      const published = await this.versionDetails(row.id, row.published_version_id);
      const install = this.parseInstallMessage(published.version?.message ?? '');
      if (published.version?.created_by_id !== INSTALL_AGENT || !install || install.kind !== kind || install.slug !== slug) {
        retainedPaths.push(row.path);
        continue;
      }
      await this.trash(row, authorityId);
    }
    return retainedPaths.sort((left, right) => left.localeCompare(right));
  }

  /** Soft-deletes through Files so Trash and Files history keep every version. */
  private async trash(row: FilesRow, authorityId: string): Promise<void> {
    if (await this.files.currentAuthorityId() !== authorityId) {
      throw new Error('Files account changed during Marketplace install; switch back to the original account before retrying.');
    }
    const response = await this.files.request(
      `/v1/files/${ encodeURIComponent(row.id) }`,
      { method: 'DELETE' },
      this.agentAuthority(),
    );
    if (!response.ok) throw await this.failure(response, `Files could not remove obsolete Marketplace file ${ row.path }`);
  }

  private async publish(write: UseCaseWriteResult, message: string, authorityId: string): Promise<void> {
    if (await this.files.currentAuthorityId() !== authorityId) {
      throw new Error('Files account changed during Marketplace install; switch back to the original account before retrying.');
    }
    const requestPath = `/v1/files/${ encodeURIComponent(write.fileId) }/versions/${ encodeURIComponent(write.versionId) }/publish-request`;
    const createdResponse = await this.files.request(requestPath,
      { method: 'POST', headers: { 'x-sulla-publish-review': REVIEW_HEADER }, body: JSON.stringify({ reason: message }) },
      this.agentAuthority());
    if (!createdResponse.ok) throw await this.failure(createdResponse, 'Files could not create a Marketplace publish request');
    if (createdResponse.headers.get('x-sulla-publish-review') !== REVIEW_HEADER) {
      throw new Error('Files needs the reviewed-publication update before a Marketplace item can be published.');
    }
    const created = await createdResponse.json() as { id?: string };
    if (!created.id || !FILE_ID.test(created.id)) throw new Error('Files did not return a publish request id.');
    if (await this.files.currentAuthorityId() !== authorityId) {
      throw new Error('Files account changed during Marketplace install; switch back to the original account before retrying.');
    }
    const request = await this.files.request(
      `/v1/files/publish-requests/${ encodeURIComponent(created.id) }/approve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          expectedReview: {
            fileId: write.fileId,
            versionId: write.versionId,
            path: write.path,
            publishedVersionId: write.publishedVersionId,
          },
          comment: message,
        }),
      },
    );
    if (!request.ok) throw await this.failure(request, `Files could not publish ${ write.path }`);
  }

  private async versionDetails(fileId: string, versionId: string): Promise<FileVersionDetails> {
    return this.json<FileVersionDetails>(`/v1/agent-files/${ encodeURIComponent(fileId) }?versionId=${ encodeURIComponent(versionId) }`, {}, this.agentAuthority());
  }

  private async json<T>(path: string, init: RequestInit, options?: FilesRequestOptions): Promise<T> {
    const response = await this.files.request(path, init, options);
    if (!response.ok) throw await this.failure(response, `Files request failed`);
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  private async failure(response: Response, action: string): Promise<Error> {
    const body = await response.clone().json().catch(() => ({})) as { error?: unknown; message?: unknown };
    const reason = typeof body.error === 'string' ? body.error : typeof body.message === 'string' ? body.message : `HTTP ${ response.status}`;
    return new Error(`${ action}: ${ reason }`);
  }

  private filesFrom(input: Record<string, StoredFile>): InstallFile[] {
    return Object.entries(input).map(([name, content]) => {
      if (!name || name.startsWith('/') || name.includes('\\') || name.includes('\0') || name.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error(`Marketplace bundle contains an unsafe path: ${ name }`);
      }
      if (typeof content !== 'string' && (content.encoding !== 'base64' || typeof content.content !== 'string')) {
        throw new Error(`Marketplace bundle contains an unsupported file: ${ name }`);
      }
      return { name, content };
    }).filter(file => !MarketplaceBundleFilePolicy.isGeneratedCacheFile(file.name))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  private primaryLast(kind: MarketplaceKind, writes: UseCaseWriteResult[]): UseCaseWriteResult[] {
    const primary = this.primaryNames(kind);
    return [...writes].sort((a, b) => Number(primary.some(name => a.path.endsWith(`/${ name }`))) - Number(primary.some(name => b.path.endsWith(`/${ name }`))));
  }

  private primaryNames(kind: MarketplaceKind): string[] {
    if (kind === 'agent') return ['agent.json', 'agent.yaml', 'agent.yml'];
    if (kind === 'skill') return ['SKILL.md'];
    if (kind === 'routine') return ['routine.yaml', 'workflow.yaml'];
    if (kind === 'function') return ['function.yaml'];
    return ['installation.yaml', 'manifest.yaml'];
  }

  private typeFor(kind: MarketplaceKind): UseCaseType { return kind === 'routine' ? 'workflows' : `${ kind }s` as UseCaseType }
  private displayKind(kind: MarketplaceKind): string { return kind === 'routine' ? 'workflow' : kind }
  private installMarker(kind: MarketplaceKind, slug: string): string { return `Published by marketplace install: ${ this.displayKind(kind) } ${ slug } v` }
  private installMessage(kind: MarketplaceKind, slug: string, version: string, templateId: string): string {
    const safeVersion = version.replace(/[^A-Za-z0-9.+_-]/g, '_').slice(0, 100);
    const safeTemplateId = templateId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 200);
    return `${ this.installMarker(kind, slug) }${ safeVersion } (template ${ safeTemplateId })`;
  }
  private parseInstallMessage(message: string): { kind: MarketplaceKind; slug: string; version: string; templateId: string } | undefined {
    const match = /^Published by marketplace install: (agent|skill|workflow|function|recipe) ([a-z0-9][a-z0-9._-]*) v([A-Za-z0-9.+_-]+) \(template ([A-Za-z0-9._-]+)\)$/i.exec(message);
    if (!match) return undefined;
    return { kind: match[1] === 'workflow' ? 'routine' : match[1].toLowerCase() as MarketplaceKind, slug: match[2], version: match[3], templateId: match[4] };
  }
  private agentAuthority(): FilesRequestOptions { return { authority: { kind: 'agent', agentId: INSTALL_AGENT } } }
}
