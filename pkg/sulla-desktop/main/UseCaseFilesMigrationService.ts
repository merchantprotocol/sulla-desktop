// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import yaml from 'yaml';

import type { StoredFile } from '@pkg/agent/database/models/MarketplaceArtifactModel';
import type { UseCaseFilesStateRepository } from '@pkg/agent/database/repositories/UseCaseFilesStateRepository';
import { UseCaseFilesMigrationRepository, type UseCaseExportCandidate, type UseCaseExportKind, type UseCaseFilesExportRecord } from '@pkg/agent/database/repositories/UseCaseFilesMigrationRepository';
import { readDatabaseArtifact } from '@pkg/main/marketplace/databaseArtifacts';
import { configYamlAgentPackage, type ConfigYamlRuntimeFields } from '@pkg/main/marketplace/agentPackageManifest';
import type { InstallableKind } from '@pkg/main/marketplace/databaseInstaller';

const ROOT = 'Use Cases';
const TYPES = ['agents', 'skills', 'workflows', 'functions', 'recipes'] as const;
const MAX_FAILURES_LENGTH = 4_000;
const MAX_REASON_LENGTH = 500;

export interface UseCaseMigrationFileRow {
  id: string;
  path: string;
  current_version_id?: string | null;
  published_version_id?: string | null;
  publishedVersionId?: string | null;
  deleted_at?: string | null;
}

export interface UseCaseMigrationFilesGateway {
  readVersion(row: UseCaseMigrationFileRow, versionId: string): Promise<Buffer>;
  ingestAndPublish(collectionId: string, path: string, body: Buffer, baseVersionId?: string): Promise<UseCaseMigrationFileRow>;
  /** Write a new current (draft) version; the published version is left untouched. */
  ingestDraft(collectionId: string, path: string, body: Buffer, baseVersionId?: string): Promise<void>;
  publishVersion(fileId: string, versionId: string): Promise<void>;
}

/** How one runtime draft package export ended; a thrown error means it failed and will retry. */
export type RuntimeDraftExportOutcome = 'exported' | 'unchanged';

interface DatabaseArtifact {
  kind: InstallableKind;
  manifest: object;
  files: Record<string, StoredFile>;
}

interface ArtifactReader {
  read(candidate: UseCaseExportCandidate): Promise<DatabaseArtifact>;
}

class DatabaseArtifactReader implements ArtifactReader {
  async read(candidate: UseCaseExportCandidate): Promise<DatabaseArtifact> {
    if (candidate.kind === 'agent') {
      const { exportLocalAgentPackage } = await import('./marketplace/localAgentPackages');
      return { kind: 'agent', manifest: await exportLocalAgentPackage(candidate.slug, { includeModelTiers: true }), files: {} };
    }
    return readDatabaseArtifact(candidate.kind, candidate.slug) as Promise<DatabaseArtifact>;
  }
}

interface ParsedLedgerHash {
  priorHash: string;
  targetHash?: string;
  fileHashes?: Record<string, string>;
}

/** Completes the one-time migration without moving Files-owned content or rewriting DB rows. */
export class UseCaseFilesMigrationService {
  constructor(
    private readonly state: UseCaseFilesStateRepository,
    private readonly repository: UseCaseFilesMigrationRepository,
    private readonly files: UseCaseMigrationFilesGateway,
    private readonly artifacts: ArtifactReader = new DatabaseArtifactReader(),
  ) {}

  async hasIncompleteExport(packageKey: string): Promise<boolean> {
    return this.repository.hasIncompleteExport(packageKey);
  }

  async isExportedVersion(packageKey: string, fileId: string, versionId: string): Promise<boolean> {
    return this.repository.isExportedVersion(packageKey, fileId, versionId);
  }

  async completePendingMigration(collectionId: string, rows: UseCaseMigrationFileRow[]): Promise<void> {
    if ((await this.state.readMarker())?.initial_export_completed_at) return;

    const [candidates, records] = await Promise.all([
      this.repository.listExportCandidates(),
      this.repository.listExportRecords(),
    ]);
    const ledger = new Map(records.map(record => [record.package_key, record]));
    const candidatesByKey = new Map(candidates.map(candidate => [this.packageKey(candidate.kind, candidate.slug), candidate]));
    const failures: string[] = [];

    for (const record of records) {
      if (!record.completed_at && !candidatesByKey.has(record.package_key)) {
        const packageRows = rows.filter(row => this.packageKeyForPath(row.path) === record.package_key);

        if (packageRows.length === 0) {
          await this.repository.deleteIncompleteExport(record.package_key);
          continue;
        }
        if (await this.packageMatchesRecordedHash(record.package_key, packageRows, record.artifact_hash)) {
          const anchor = this.anchorForIneligibleRecord(record.package_key, packageRows);
          const anchorVersion = anchor?.published_version_id ?? anchor?.publishedVersionId ?? null;

          if (anchor && anchorVersion && anchorVersion === anchor.current_version_id) {
            await this.repository.markExportCompleted(record.package_key, record.artifact_hash, anchor.id, anchorVersion);
            continue;
          }
        }
        failures.push(`${ record.package_key }: the database row for its partial export is no longer eligible`);
      }
    }

    for (const candidate of candidates) {
      const packageKey = this.packageKey(candidate.kind, candidate.slug);
      // A deleted Files row still owns its path. Never resurrect that path as a DB export.
      const packageRows = rows.filter(row => this.packageKeyForPath(row.path) === packageKey);
      const prior = ledger.get(packageKey);

      // Existing Files packages, including draft-only packages, belong to the Files author.
      // Only an explicit ledger row proves that a partial package is safe to resume.
      if (packageRows.length && !prior) continue;
      if (packageRows.length && prior?.completed_at) continue;
      // A pre-existing Files pointer is ownership evidence even if its old path is no longer listed.
      // Never replace that pointer as a side effect of this one-time export.
      if (candidate.use_case_file_id && !prior) continue;
      if (packageRows.some(row => row.deleted_at) && prior && !prior.completed_at) {
        failures.push(`${ packageKey }: a file was archived before its partial export completed; Files content was preserved`);
        continue;
      }

      try {
        await this.exportCandidate(collectionId, candidate, packageRows, rows, prior);
      } catch (error) {
        failures.push(`${ packageKey }: ${ this.reason(error) }`);
      }
    }

    if (failures.length) throw new Error(`Use Case initial export will retry for: ${ this.truncate(failures.join('; ')) }`);
    await this.state.recordInitialExportCompleted();
  }

  /**
   * Export a newer runtime agent row over a stale published Files package as draft versions only.
   * Unchanged drafts are not rewritten, so a restart before the ledger write is idempotent.
   */
  async exportRuntimeDraft(collectionId: string, input: {
    slug: string;
    packageRows: UseCaseMigrationFileRow[];
    publishedAnchor: { id: string; versionId: string };
    runtime: ConfigYamlRuntimeFields;
  }): Promise<RuntimeDraftExportOutcome> {
    const artifact = await this.artifacts.read({ kind: 'agent', slug: input.slug, updated_at: '', use_case_file_id: null });
    const files = configYamlAgentPackage(artifact.manifest as Record<string, any>, input.runtime);
    // A package-root prompt file the row no longer has would be read back as a prompt; blank it so the
    // published draft projects exactly the row's prompts.
    const folder = `${ ROOT }/agents/${ input.slug }/`;
    for (const row of input.packageRows) {
      const name = row.path.startsWith(folder) ? row.path.slice(folder.length) : '';
      if (!row.deleted_at && name.endsWith('.md') && !name.includes('/') && name !== 'environment.md' && files[name] === undefined) files[name] = '';
    }
    const entries = Object.entries(files).sort(([left], [right]) => left === 'config.yaml' ? 1 : right === 'config.yaml' ? -1 : left.localeCompare(right));
    let wrote = false;
    for (const [name, content] of entries) {
      const path = `${ ROOT }/agents/${ input.slug }/${ name }`;
      const desired = Buffer.from(content);
      const existing = input.packageRows.find(row => row.path === path && !row.deleted_at);
      if (existing?.current_version_id && (await this.files.readVersion(existing, existing.current_version_id)).equals(desired)) continue;
      await this.files.ingestDraft(collectionId, path, desired, existing?.current_version_id ?? undefined);
      wrote = true;
    }
    await this.repository.recordRuntimeDraftExport(this.packageKey('agent', input.slug), this.hashArtifact(files),
      input.publishedAnchor.id, input.publishedAnchor.versionId);
    return wrote ? 'exported' : 'unchanged';
  }

  private async exportCandidate(collectionId: string, candidate: UseCaseExportCandidate,
    existingPackageRows: UseCaseMigrationFileRow[], allRows: UseCaseMigrationFileRow[], prior?: UseCaseFilesExportRecord): Promise<void> {
    const packageKey = this.packageKey(candidate.kind, candidate.slug);
    const artifact = await this.artifacts.read(candidate);
    const files = this.packageFiles(artifact);
    const fileEntries = Object.entries(files);
    if (!fileEntries.length) throw new Error('the database artifact contains no package files');

    for (const [name] of fileEntries) {
      if (!name || name.startsWith('/') || name.split(/[\\/]/).some(part => part === '..')) {
        throw new Error(`the database artifact has an unsafe package path: ${ name || '(empty)' }`);
      }
    }

    const artifactHash = this.hashArtifact(files);
    const folder = `${ ROOT }/${ this.filesType(candidate.kind) }/${ candidate.slug }/`;
    const allExistingRowsAreInArtifact = existingPackageRows.every(row =>
      row.path.startsWith(folder) && Object.prototype.hasOwnProperty.call(files, row.path.slice(folder.length)));
    const parsedPrior = prior ? this.parseLedgerHash(prior.artifact_hash) : undefined;
    const allowResumingInFlightReset = Boolean(parsedPrior?.targetHash && parsedPrior.targetHash === artifactHash && parsedPrior.fileHashes);
    const observedFileHashes: Record<string, string> = {};
    const canResetUneditedPartialExport = Boolean(
      prior && !prior.completed_at && prior.artifact_hash !== artifactHash && existingPackageRows.length > 0 &&
      allExistingRowsAreInArtifact && parsedPrior &&
      await this.packageMatchesRecordedHashOrDesired(
        packageKey, existingPackageRows, parsedPrior, files, allowResumingInFlightReset, observedFileHashes,
      ),
    );
    let resetRecorded = allowResumingInFlightReset;

    if (!canResetUneditedPartialExport) {
      await this.repository.beginExport(packageKey, artifactHash, existingPackageRows.length === 0);
    }
    const anchorName = this.anchorName(artifact.kind, files);
    const orderedEntries = fileEntries.sort(([left], [right]) => left === anchorName ? 1 : right === anchorName ? -1 : left.localeCompare(right));

    for (const [name, stored] of orderedEntries) {
      const path = `${ ROOT }/${ this.filesType(candidate.kind) }/${ candidate.slug }/${ name }`;
      const desired = this.toBytes(stored);
      const existing = existingPackageRows.find(row => row.path === path);
      if (!existing) {
        const created = await this.files.ingestAndPublish(collectionId, path, desired);
        const published = { ...created, path, published_version_id: created.current_version_id ?? null };
        allRows.push(published);
        existingPackageRows.push(published);
        continue;
      }

      const versionId = existing.current_version_id;
      if (!versionId) throw new Error(`${ path } has no current Files version to resume`);
      const actual = await this.files.readVersion(existing, versionId);
      if (!actual.equals(desired)) {
        if (canResetUneditedPartialExport) {
          if (!resetRecorded && parsedPrior) {
            const marker = this.formatResetMarker(parsedPrior.priorHash, artifactHash, observedFileHashes);

            await this.repository.beginExport(packageKey, marker, true);
            resetRecorded = true;
          }
          const updated = await this.files.ingestAndPublish(collectionId, path, desired, versionId);

          existing.id = updated.id;
          existing.current_version_id = updated.current_version_id;
          existing.published_version_id = updated.current_version_id ?? null;
          continue;
        }
        throw new Error(`${ path } changed after the partial export began; its current content was preserved`);
      }
      const publishedVersion = existing.published_version_id ?? existing.publishedVersionId ?? null;
      if (publishedVersion && publishedVersion !== versionId && !allowResumingInFlightReset) {
        throw new Error(`${ path } has a newer draft over its published version; the draft was preserved`);
      }
      if (publishedVersion !== versionId) {
        await this.files.publishVersion(existing.id, versionId);
        existing.published_version_id = versionId;
      }
    }

    const anchorPath = `${ ROOT }/${ this.filesType(candidate.kind) }/${ candidate.slug }/${ anchorName }`;
    const anchor = existingPackageRows.find(row => row.path === anchorPath);
    const anchorVersion = anchor?.published_version_id ?? anchor?.publishedVersionId ?? null;
    if (!anchor || !anchorVersion || anchorVersion !== anchor.current_version_id) {
      throw new Error(`the published package is missing its exact ${ anchorName } anchor`);
    }

    if (canResetUneditedPartialExport) {
      await this.repository.beginExport(packageKey, artifactHash, true);
    }

    await this.repository.linkExportedVersion(candidate.kind, candidate.slug, candidate.updated_at, anchor.id, anchorVersion);
    await this.repository.markExportCompleted(packageKey, artifactHash, anchor.id, anchorVersion);
  }

  private parseLedgerHash(value: string): ParsedLedgerHash {
    if (value.startsWith('{')) {
      try {
        const parsed = JSON.parse(value) as { v?: unknown; prior?: unknown; target?: unknown; files?: unknown };
        const isHex64 = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

        if (parsed?.v === 1 && isHex64(parsed.prior) && isHex64(parsed.target) && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files)) {
          const fileHashes: Record<string, string> = {};

          for (const [name, digest] of Object.entries(parsed.files as Record<string, unknown>)) {
            if (!isHex64(digest)) return { priorHash: value };
            fileHashes[name] = digest;
          }
          return { priorHash: parsed.prior, targetHash: parsed.target, fileHashes };
        }
      } catch {
        // Fall through to treat as an opaque hash string (fails closed).
      }
    }
    return { priorHash: value };
  }

  private formatResetMarker(priorHash: string, targetHash: string, fileHashes: Record<string, string>): string {
    const sorted: Record<string, string> = {};

    for (const key of Object.keys(fileHashes).sort((a, b) => a.localeCompare(b))) {
      sorted[key] = fileHashes[key];
    }
    return JSON.stringify({ v: 1, prior: priorHash, target: targetHash, files: sorted });
  }

  private async packageMatchesRecordedHashOrDesired(
    packageKey: string,
    packageRows: UseCaseMigrationFileRow[],
    parsedPrior: ParsedLedgerHash,
    desiredFiles: Record<string, StoredFile>,
    allowResumingInFlightReset: boolean,
    observedFileHashes: Record<string, string>,
  ): Promise<boolean> {
    if (!packageRows.length) return false;
    const folder = `${ ROOT }/${ packageKey }/`;
    const allExisting: Record<string, StoredFile> = {};
    const nonDesiredExisting: Record<string, StoredFile> = {};

    for (const row of packageRows) {
      if (row.deleted_at || !row.current_version_id || !row.path.startsWith(folder)) return false;
      const publishedVersion = row.published_version_id ?? row.publishedVersionId ?? null;
      const relative = row.path.slice(folder.length);
      const bytes = await this.files.readVersion(row, row.current_version_id);
      const stored: StoredFile = { content: bytes.toString('base64'), encoding: 'base64' };
      const desired = desiredFiles[relative];
      const matchesDesired = desired !== undefined && this.toBytes(desired).equals(bytes);

      if (publishedVersion && publishedVersion !== row.current_version_id && !(allowResumingInFlightReset && matchesDesired)) {
        return false;
      }

      observedFileHashes[relative] = crypto.createHash('sha256').update(bytes).digest('hex');
      allExisting[relative] = stored;
      if (!matchesDesired) {
        nonDesiredExisting[relative] = stored;
      }
    }
    if (allowResumingInFlightReset && parsedPrior.fileHashes) {
      // Every not-yet-rewritten row must still match its exact recorded pre-reset digest.
      for (const relative of Object.keys(nonDesiredExisting)) {
        const expected = parsedPrior.fileHashes[relative];

        if (!expected || observedFileHashes[relative] !== expected) return false;
      }
      return true;
    }
    if (this.hashArtifact(allExisting) === parsedPrior.priorHash) return true;
    // Allow resuming cleanly after a crash between creating a new sibling file and updating the existing row.
    if (Object.keys(nonDesiredExisting).length === 0) return true;
    return this.hashArtifact(nonDesiredExisting) === parsedPrior.priorHash;
  }

  private async packageMatchesRecordedHash(packageKey: string, packageRows: UseCaseMigrationFileRow[], recordedHash: string): Promise<boolean> {
    if (!packageRows.length) return false;
    const folder = `${ ROOT }/${ packageKey }/`;
    const existingFiles: Record<string, StoredFile> = {};

    for (const row of packageRows) {
      if (row.deleted_at || !row.current_version_id || !row.path.startsWith(folder)) return false;
      const publishedVersion = row.published_version_id ?? row.publishedVersionId ?? null;

      if (publishedVersion && publishedVersion !== row.current_version_id) return false;
      const relative = row.path.slice(folder.length);

      const bytes = await this.files.readVersion(row, row.current_version_id);

      existingFiles[relative] = { content: bytes.toString('base64'), encoding: 'base64' };
    }
    return this.hashArtifact(existingFiles) === recordedHash;
  }

  private anchorForIneligibleRecord(packageKey: string, packageRows: UseCaseMigrationFileRow[]): UseCaseMigrationFileRow | undefined {
    const type = packageKey.split('/')[0];
    const kindMap: Record<string, InstallableKind> = {
      agents:    'agent',
      skills:    'skill',
      workflows: 'routine',
      functions: 'function',
      recipes:   'recipe',
    };
    const kind = kindMap[type];

    if (!kind) return undefined;
    const folder = `${ ROOT }/${ packageKey }/`;
    const filesMap: Record<string, StoredFile> = {};

    for (const row of packageRows) {
      if (row.path.startsWith(folder)) filesMap[row.path.slice(folder.length)] = 'present';
    }
    const anchorPath = `${ folder }${ this.anchorName(kind, filesMap) }`;

    return packageRows.find(row => row.path === anchorPath);
  }

  private packageFiles(artifact: DatabaseArtifact): Record<string, StoredFile> {
    const files = { ...artifact.files };
    if (artifact.kind === 'agent') files['agent.json'] = `${ JSON.stringify(artifact.manifest, null, 2) }\n`;
    if (artifact.kind === 'function' && !files['function.yaml']) files['function.yaml'] = yaml.stringify(artifact.manifest);
    if (artifact.kind === 'recipe' && !files['installation.yaml']) files['installation.yaml'] = yaml.stringify(artifact.manifest);
    if (artifact.kind === 'routine' && !files['routine.yaml']) files['routine.yaml'] = yaml.stringify(artifact.manifest);
    return files;
  }

  private anchorName(kind: InstallableKind, files: Record<string, StoredFile>): string {
    if (kind === 'agent') return 'agent.json';
    if (kind === 'skill') return 'SKILL.md';
    if (kind === 'routine') return files['routine.yaml'] ? 'routine.yaml' : 'workflow.yaml';
    if (kind === 'function') return 'function.yaml';
    return files['installation.yaml'] ? 'installation.yaml' : 'manifest.yaml';
  }

  private hashArtifact(files: Record<string, StoredFile>): string {
    const hash = crypto.createHash('sha256');
    for (const [name, file] of Object.entries(files).sort(([left], [right]) => left.localeCompare(right))) {
      hash.update(name).update('\0').update(this.toBytes(file)).update('\0');
    }
    return hash.digest('hex');
  }

  private toBytes(file: StoredFile): Buffer {
    return typeof file === 'string' ? Buffer.from(file) : Buffer.from(file.content, 'base64');
  }

  private packageKey(kind: UseCaseExportKind, slug: string): string {
    const type = this.filesType(kind);
    return `${ type }/${ slug }`;
  }

  private packageKeyForPath(path: string): string | undefined {
    if (!path.startsWith(`${ ROOT }/`)) return undefined;
    const [type, slug] = path.slice(`${ ROOT }/`.length).split('/');
    return (TYPES as readonly string[]).includes(type) && slug ? `${ type }/${ slug }` : undefined;
  }

  private filesType(kind: UseCaseExportKind): typeof TYPES[number] {
    if (kind === 'agent') return 'agents';
    if (kind === 'skill') return 'skills';
    if (kind === 'routine') return 'workflows';
    if (kind === 'function') return 'functions';
    return 'recipes';
  }

  private parserPosition(error: unknown): string | undefined {
    if (!error || typeof error !== 'object' || !('linePos' in error)) return undefined;
    const [position] = (error as { linePos?: { line?: number; col?: number }[] }).linePos ?? [];
    return typeof position?.line === 'number'
      ? `invalid YAML at line ${ position.line }${ typeof position.col === 'number' ? `, column ${ position.col }` : '' }`
      : undefined;
  }

  private reason(error: unknown): string {
    // Parser diagnostics may embed source excerpts; keep their line/column summary only.
    const message = this.parserPosition(error) ?? (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0];
    return message.replace(/\s+/g, ' ').replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
      .replace(/(api[_-]?key|client[_-]?secret|token|secret|password|authorization)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]')
      .slice(0, MAX_REASON_LENGTH);
  }

  private truncate(message: string): string {
    return message.length <= MAX_FAILURES_LENGTH ? message : `${ message.slice(0, MAX_FAILURES_LENGTH - 15) }… (truncated)`;
  }
}
