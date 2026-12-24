// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';

import { Notification } from 'electron';

import { RenamedAgentPublicationRepository, type PublishedAgentRow } from '@pkg/agent/database/repositories/RenamedAgentPublicationRepository';
import { AgentDefinitionModel, type AgentRuntimeContentRow } from '@pkg/agent/database/models/AgentDefinitionModel';
import { RecipeDefinitionModel, type StoredFile } from '@pkg/agent/database/models/MarketplaceArtifactModel';
import { SkillDefinitionModel } from '@pkg/agent/database/models/SkillDefinitionModel';
import { PublishedWorkflowProjectionRepository } from '@pkg/agent/database/repositories/PublishedWorkflowProjectionRepository';
import { UseCaseFunctionProjectionRepository } from '@pkg/agent/database/repositories/UseCaseFunctionProjectionRepository';
import { BUILTIN_AGENT_RENAMES } from '@pkg/shared/agentJobNames';
import { AgentModelCategoryPolicy } from '@pkg/agent/languagemodels/AgentModelCategoryPolicy';
import { STALE_PUBLICATION_MAPPING } from '@pkg/agent/languagemodels/modelRouter';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { UseCaseRemovalRepository } from '@pkg/agent/database/repositories/UseCaseRemovalRepository';
import { UseCaseFilesStateRepository } from '@pkg/agent/database/repositories/UseCaseFilesStateRepository';
import { UseCaseFilesMigrationRepository, type UseCaseExportKind } from '@pkg/agent/database/repositories/UseCaseFilesMigrationRepository';
import { isRetiredCodingManagerSlug, RETIRED_CODING_MANAGER_SLUGS } from '@pkg/agent/builtinAgents/index';
import { hashSkillContent, parseSkillMarkdown, splitSkillMarkdown } from '@pkg/agent/services/SkillDefinitionService';
import { installMemoryPackForSkill, listPacks, uninstallPack } from '@pkg/agent/memory/MemoryPackLoader';
import { bundleToArtifact, refreshRuntimeCatalogs, type DatabaseInstallableKind } from '@pkg/main/marketplace/databaseInstaller';
import Logging from '@pkg/utils/logging';

import type { PoolClient } from 'pg';
import type { UseCaseChangePublisher } from '@pkg/agent/useCases/UseCaseChangeBus';
import { FilesListingPager } from '../agent/files/FilesListingPager';
import { agentPackageModels, readAgentPackage } from './marketplace/agentPackageManifest';
import { UseCaseFilesMigrationService } from './UseCaseFilesMigrationService';
import { RuntimeDraftExportSummary } from './RuntimeDraftExportSummary';
import { PublishedSkillDocument } from './PublishedSkillDocument';
import { UseCaseFilesWorkflowScheduleAdapter, type UseCaseWorkflowScheduleRefresher } from './UseCaseFilesWorkflowScheduleAdapter';
import { PublishedAgentRuntimeComparison, type ProjectedAgentContent } from './PublishedAgentRuntimeComparison';
import { UseCasePackageActivationLockUnavailableError, UseCasePackageActivationRequiresOwnerResolutionError, UseCasePackageActivationRetrier, UseCasePackageIdentity, type UseCasePackageType } from './UseCasePackageActivationRetrier';
import { UseCaseFilesJournalFeed, type UseCaseFilesJournalChange } from './UseCaseFilesJournalFeed';

const USE_CASE_ROW_LIMIT = 20_000;
const USE_CASE_REQUEST_TIMEOUT_MS = 120_000;
const USE_CASE_CONTENT_CACHE_MAX_BYTES = 16 * 1024 * 1024;
const STARTUP_RECONCILIATION_RETRY_BASE_MS = 2_000;
const STARTUP_RECONCILIATION_RETRY_MAX_MS = 60_000;

const console = Logging.background;
const ROOT = 'Use Cases';
/** Files tags the owner's home collection, where Use Cases live, as the 'sulla' system area (HomeSystemFileRepository.systemAreas). */
const OWNER_HOME_AREA = 'sulla';
const TYPES: readonly UseCasePackageType[] = ['agents', 'skills', 'workflows', 'functions', 'recipes'];
type UseCaseType = UseCasePackageType;
type FilesRow = { id:string; path:string; current_version_id?:string; published_version_id?:string|null; publishedVersionId?:string|null; deleted_at?:string|null };
type Request = (endpoint:string, init?:RequestInit) => Promise<Response>;
type PendingPublicationBinding = { slug:string; agentId:string; editToken:string; revision:number; fileId:string; versionId:string };
type PendingRegistrationSettlement = { unresolved:string[]; missingDefinition:PendingPublicationBinding[] };

let activeUseCaseFiles: SullaUseCaseFiles | undefined;
export function registerUseCaseFiles(service:SullaUseCaseFiles | undefined):void { activeUseCaseFiles = service; }
export async function publishUseCasePackage(type:UseCaseType, slug:string, files:Record<string,Buffer|string>):Promise<void> {
  if (!activeUseCaseFiles) throw new Error('Sulla Files use-case service is not running');
  await activeUseCaseFiles.publishPackage(type, slug, files);
}

export function activePublishedVersion(row:FilesRow):string | null {
  return row.published_version_id ?? row.publishedVersionId ?? null;
}

const kindFor = (type:UseCaseType):UseCaseExportKind => type === 'agents' ? 'agent' : type === 'skills' ? 'skill' : type === 'workflows' ? 'routine' : type === 'functions' ? 'function' : 'recipe';
const text = (file:StoredFile):string => typeof file === 'string' ? file : Buffer.from(file.content, 'base64').toString('utf8');
const stored = (value:Buffer):StoredFile => value.includes(0) || value.toString('utf8').includes('\uFFFD') ? { encoding:'base64', content:value.toString('base64') } : value.toString('utf8');
const json = (value:unknown) => JSON.stringify(value);
const strings = (value:unknown):string[] => Array.isArray(value) ? value.map(String).map(v => v.trim()).filter(Boolean) : [];
const agentModelSlot = (tier: unknown, legacy: unknown): 'primary'|'secondary'|'subconscious' => {
  if (tier === 'primary' || tier === 'secondary' || tier === 'subconscious') return tier;
  const model = typeof legacy === 'string' ? legacy.toLowerCase() : '';
  if (/(haiku|mini|flash|nano|lite|luna|fast)/.test(model)) return 'subconscious';
  if (/(sonnet|sol|turbo|medium)/.test(model)) return 'secondary';
  return 'primary';
};
const publishedAgentId = (slug:string, fileId:string):string => `agent-${ crypto.createHash('sha256').update(`sulla-use-case-agent\0${ slug }\0${ fileId }`).digest('hex').slice(0, 32) }`;


/** A lost pending registration whose exact mapping removal failed; its durable marker keeps it retryable. */
class MappingCleanupPending extends Error {}

class AgentDefinitionChangedDuringActivation extends Error {}

class RenamedRootMismatch extends Error {
  constructor(readonly selected: FilesRow) {
    super('The selected manifest differs from the root checked for ownership; both definitions were preserved.');
  }
}

/** Files is authoritative; this class only maintains the disposable Postgres runtime index. */
export class SullaUseCaseFiles {
  // A scanner can be recreated in the same app run; audit each deferred selection only once.
  private static readonly reportedRootMismatches = new Set<string>();
  private static readonly notifiedActivationFailures = new Set<string>();
  private started = false;
  private running = false;
  private activeScan: Promise<void> | null = null;
  private rescanRequested = false;
  private lastSignature = '';
  private pendingScanSignature = '';
  private readonly pendingScanPackageFailures = new Map<string,string>();
  private readonly recoveredPendingScanFailures = new Set<string>();
  private stopped = false;
  private startupReconciliationSucceeded = false;
  private lastScanSkippedForLock = false;
  private scheduleRefreshOutstanding = false;
  private startupReconciliationFailures = 0;
  private startupReconciliationTimer?: NodeJS.Timeout;
  private packageChangeFeed?: UseCaseFilesJournalFeed;
  private readonly reportedModelConflicts = new Set<string>();
  private readonly reportedIndexErrors = new Map<string,string>();
  private readonly packageOutcomes = new Map<string,string>();
  private readonly projectedPackageSignatures = new Map<string,string>();
  private readonly publishedContentCache = new Map<string,Buffer>();
  private publishedContentCacheBytes = 0;
  private readonly migration: UseCaseFilesMigrationService;
  private readonly publishedSkillDocument = new PublishedSkillDocument(parseSkillMarkdown, splitSkillMarkdown, text);
  private readonly runtimeComparison = new PublishedAgentRuntimeComparison();
  private readonly runtimeDraftSummary = new RuntimeDraftExportSummary(console);
  private readonly pendingPackageRemovalEffects = new Set<string>();

  constructor(private readonly request:Request, private readonly notifier?:UseCaseChangePublisher,
    private readonly renamedPublications = new RenamedAgentPublicationRepository(postgresClient),
    private readonly useCaseFilesState = new UseCaseFilesStateRepository(postgresClient),
    private readonly migrationRepository = new UseCaseFilesMigrationRepository(postgresClient),
    private readonly workflowSchedule:UseCaseWorkflowScheduleRefresher = new UseCaseFilesWorkflowScheduleAdapter(),
    private readonly workflowProjection = new PublishedWorkflowProjectionRepository(postgresClient),
    private readonly functionProjection = new UseCaseFunctionProjectionRepository(postgresClient),
    private readonly packageActivationRetrier = new UseCasePackageActivationRetrier({
      log: message => console.warn(message),
    })) {
    this.migration = new UseCaseFilesMigrationService(this.useCaseFilesState, this.migrationRepository, {
      readVersion: (row, versionId) => this.content(row, versionId),
      ingestAndPublish: (collectionId, path, body, baseVersionId) => this.ingestPublished(collectionId, path, body, baseVersionId),
      ingestDraft: async(collectionId, path, body, baseVersionId) => { await this.ingestDraft(collectionId, path, body, baseVersionId) },
      publishVersion: (fileId, versionId) => this.publishVersion(fileId, versionId),
    });
  }

  start():void {
    activeUseCaseFiles = this;
    if (this.started) return;
    this.started = true;
    this.stopped = false;
    this.startupReconciliationSucceeded = false;
    this.startupReconciliationFailures = 0;
    void this.runStartupReconciliation();
  }

  stop():void {
    this.stopped = true;
    this.started = false;
    if (this.startupReconciliationTimer) clearTimeout(this.startupReconciliationTimer);
    this.startupReconciliationTimer = undefined;
    this.packageChangeFeed?.stop();
    this.packageChangeFeed = undefined;
    this.packageActivationRetrier.stop();
    if (activeUseCaseFiles === this) activeUseCaseFiles = undefined;
  }

  private async runStartupReconciliation():Promise<void> {
    if (this.stopped || this.startupReconciliationSucceeded) return;
    try {
      await this.ensurePackageChangeFeed();
      if (this.stopped) return;
      await this.scan();
      if (this.stopped) return;
      if (this.lastScanSkippedForLock) {
        console.warn('[UseCases] startup reconciliation deferred: another projection holds the scan lock');
        this.scheduleStartupReconciliationRetry();
        return;
      }
      this.startupReconciliationSucceeded = true;
      this.startupReconciliationFailures = 0;
      if (this.startupReconciliationTimer) clearTimeout(this.startupReconciliationTimer);
      this.startupReconciliationTimer = undefined;
    } catch (error) {
      if (this.stopped) return;
      console.warn('[UseCases] startup reconciliation failed:', this.errorMessage(error));
      this.scheduleStartupReconciliationRetry();
    }
  }

  private scheduleStartupReconciliationRetry():void {
    if (this.stopped || this.startupReconciliationSucceeded || this.startupReconciliationTimer) return;
    const exponent = Math.min(this.startupReconciliationFailures++, 5);
    const base = Math.min(STARTUP_RECONCILIATION_RETRY_MAX_MS, STARTUP_RECONCILIATION_RETRY_BASE_MS * 2 ** exponent);
    const delay = Math.round(base * (0.75 + Math.random() * 0.5));
    console.warn(`[UseCases] startup reconciliation retry in ${ delay }ms`);
    this.startupReconciliationTimer = setTimeout(() => {
      this.startupReconciliationTimer = undefined;
      void this.runStartupReconciliation();
    }, delay);
    this.startupReconciliationTimer.unref?.();
  }

  private async ensurePackageChangeFeed():Promise<void> {
    const area = (await this.areas()).find(item => item.systemArea === OWNER_HOME_AREA);
    if (!area) throw new Error('Files reported no owner home area for Use Cases');
    if (this.packageChangeFeed?.collectionId === area.id) return;
    this.packageChangeFeed?.stop();
    const feed = new UseCaseFilesJournalFeed(area.id, (endpoint, init) => this.requestFiles(endpoint, init),
      changes => this.activateChangedPackages(area.id, changes), message => console.warn(message));
    this.packageChangeFeed = feed;
    try {
      await feed.start();
    } catch (error) {
      feed.stop();
      if (this.packageChangeFeed === feed) this.packageChangeFeed = undefined;
      throw error;
    }
  }

  private async activateChangedPackages(collectionId:string, changes:readonly UseCaseFilesJournalChange[]):Promise<void> {
    const fileIds = [...new Set(changes.flatMap(change => change.fileId ? [change.fileId] : []))];
    const identities = new Map<string,UseCasePackageIdentity>();
    for (const linked of await this.migrationRepository.listLinkedPackages(fileIds)) {
      const identity = new UseCasePackageIdentity(linked.type, linked.slug);
      identities.set(identity.key, identity);
    }
    for (const change of changes) {
      const identity = UseCasePackageIdentity.fromPath(change.path);
      if (identity) identities.set(identity.key, identity);
    }
    for (const identity of identities.values()) {
      try {
        await this.activatePackageFromFilesChange(collectionId, identity);
      } catch (error) {
        console.warn(`[UseCases] journal-triggered ${ identity.key } activation failed:`, this.errorMessage(error));
      }
    }
  }

  private async requestFiles(endpoint:string, init:RequestInit = {}):Promise<Response> {
    try {
      return await this.request(endpoint, { ...init, signal:init.signal ?? AbortSignal.timeout(USE_CASE_REQUEST_TIMEOUT_MS) });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`Files request ${ endpoint } failed: ${ message }`, { cause:error });
    }
  }

  private async areas():Promise<{ id:string; systemArea:string }[]> {
    const endpoint = '/v1/local/system-areas';
    const response = await this.requestFiles(endpoint);
    if (!response.ok) throw new Error(`Files request ${ endpoint } failed (${ response.status })`);
    return response.json();
  }

  /**
   * The full Use Cases subtree, read page by page. scan() disables anything it does not
   * see, so a partial list must never be returned: past the cap the scan fails instead.
   * Memory is bounded by the Use Cases folder (USE_CASE_ROW_LIMIT rows), not the collection.
   */
  private async list(collectionId:string):Promise<FilesRow[]> {
    const rows:FilesRow[] = [];
    for await (const page of FilesListingPager.pages<FilesRow>(url => this.requestFiles(url), '/v1/files', { collectionId, path: ROOT })) {
      if (rows.length + page.length > USE_CASE_ROW_LIMIT) throw new Error(`Use Cases folder exceeds ${ USE_CASE_ROW_LIMIT } files; nothing was activated or disabled`);
      rows.push(...page);
    }
    return rows;
  }

  /** Read only one package subtree after a Files event; siblings are never projected. */
  private async listPackage(collectionId:string, identity:UseCasePackageIdentity):Promise<FilesRow[]> {
    const packagePath = `${ ROOT }/${ identity.type }/${ identity.slug }`;
    const rows:FilesRow[] = [];
    const parameters = { collectionId, path:packagePath };
    for await (const page of FilesListingPager.pages<FilesRow>(url => this.requestFiles(url), '/v1/files', parameters)) {
      for (const row of page) {
        if (!row.path.startsWith(`${ packagePath }/`)) continue;
        if (rows.length >= USE_CASE_ROW_LIMIT) throw new Error(`${ identity.key } exceeds ${ USE_CASE_ROW_LIMIT } files; nothing was activated or disabled`);
        rows.push(row);
      }
    }
    return rows;
  }

  /** A package version is the complete set of published file versions, not just its manifest anchor. */
  private packageVersionSignature(rows:readonly FilesRow[]):string {
    return rows.filter(row => !row.deleted_at && activePublishedVersion(row))
      .map(row => `${ row.id }:${ activePublishedVersion(row) }:${ row.path }`).sort().join('|');
  }

  private rememberProjectedPackage(key:string, signature:string):void {
    this.projectedPackageSignatures.delete(key);
    this.projectedPackageSignatures.set(key, signature);
    if (this.projectedPackageSignatures.size > USE_CASE_ROW_LIMIT) {
      const oldest = this.projectedPackageSignatures.keys().next().value;
      if (oldest !== undefined) this.projectedPackageSignatures.delete(oldest);
    }
  }

  private async content(file:Pick<FilesRow, 'id'|'path'>, versionId:string):Promise<Buffer> {
    const cacheKey = `${ file.id }\0${ versionId }`;
    const cached = this.publishedContentCache.get(cacheKey);
    if (cached) {
      this.publishedContentCache.delete(cacheKey);
      this.publishedContentCache.set(cacheKey, cached);
      return cached;
    }
    const query = new URLSearchParams({ fileId:file.id, versionId });
    const endpoint = `/v1/local/system-areas/use-case-content?${ query.toString() }`;
    const response = await this.requestFiles(endpoint);
    if (!response.ok) throw new Error(`Files request ${ endpoint } failed (${ response.status }); ${ file.path } published content unavailable`);
    const result = Buffer.from(await response.arrayBuffer());
    if (result.byteLength <= USE_CASE_CONTENT_CACHE_MAX_BYTES) {
      while (this.publishedContentCacheBytes + result.byteLength > USE_CASE_CONTENT_CACHE_MAX_BYTES || this.publishedContentCache.size >= USE_CASE_ROW_LIMIT) {
        const oldest = this.publishedContentCache.entries().next().value as [string,Buffer] | undefined;
        if (!oldest) break;
        this.publishedContentCache.delete(oldest[0]);
        this.publishedContentCacheBytes -= oldest[1].byteLength;
      }
      this.publishedContentCache.set(cacheKey, result);
      this.publishedContentCacheBytes += result.byteLength;
    }
    return result;
  }

  /** Project one exact package under the same advisory lock used by startup reconciliation. */
  async activatePackage(identity:UseCasePackageIdentity, expectedCollectionId?:string):Promise<void> {
    if (this.stopped) return;
    const signature = this.pendingScanSignature;
    return this.packageActivationRetrier.activate(identity, async() => {
      await this.activatePackageWithLock(identity, expectedCollectionId);
      this.clearPendingScanPackageFailure(identity.key, signature);
    });
  }

  async activatePackageFromFilesChange(collectionId:string, identity:UseCasePackageIdentity):Promise<void> {
    return this.activatePackage(identity, collectionId);
  }

  private async activatePackageWithLock(identity:UseCasePackageIdentity, expectedCollectionId?:string):Promise<void> {
    if (this.stopped) return;
    const activeScan = this.activeScan;
    if (this.running && activeScan) await activeScan.catch(() => undefined);
    if (this.stopped) return;
    let enteredLock = false;
    let acquired: boolean | undefined;
    try {
      acquired = await this.useCaseFilesState.withMigrationScanLock(async() => {
        enteredLock = true;
        try {
          await this.projectPackage(identity, expectedCollectionId);
        } catch (error) {
          await this.useCaseFilesState.recordScanError(this.errorMessage(error)).catch(() => undefined);
          throw error;
        }
      });
      if (!enteredLock || !acquired) throw new UseCasePackageActivationLockUnavailableError();
    } catch (error) {
      if (!enteredLock && acquired !== false) await this.useCaseFilesState.recordScanError(this.errorMessage(error)).catch(() => undefined);
      throw error;
    }
  }

  private async projectPackage(identity:UseCasePackageIdentity, expectedCollectionId?:string):Promise<void> {
    const area = (await this.areas()).find(item => item.systemArea === OWNER_HOME_AREA);
    if (!area) throw new Error('Files reported no owner home area for Use Cases');
    if (expectedCollectionId && expectedCollectionId !== area.id) return;

    const rows = (await this.listPackage(area.id, identity)).filter(row => !row.deleted_at);
    if (!rows.some(row => activePublishedVersion(row))) {
      await this.deactivatePackage(identity);
      return;
    }

    if (identity.type === 'agents' || identity.type === 'skills') {
      const pending = identity.type === 'agents'
        ? await this.settlePendingRegistrations(identity.slug)
        : { unresolved:[], missingDefinition:[] };
      const result = await this.projectPublishedRuntimePackages(rows, pending, false);
      if (result.failedPackages.length) throw this.packageActivationFailure(result.failedPackages);
      return;
    }

    const result = await this.projectPublishedDefinitions(new Map([[identity.key, rows]]), false);
    if (result.failedPackages.length) throw new Error(this.failureMessage(result.failedPackages));
    if (result.workflowsActivated) await this.refreshWorkflowSchedules();
  }

  private packageActivationFailure(failures:string[]):Error {
    const message = this.failureMessage(failures);
    return failures.some(failure => failure.includes("needs the owner's decision in AI Models"))
      ? new UseCasePackageActivationRequiresOwnerResolutionError(message)
      : new Error(message);
  }

  private async deactivatePackage(identity:UseCasePackageIdentity):Promise<void> {
    const kind = kindFor(identity.type);
    const changed = await this.migrationRepository.disablePackage(kind, identity.slug);
    if (changed) this.pendingPackageRemovalEffects.add(identity.key);
    if (!this.pendingPackageRemovalEffects.has(identity.key)) {
      this.logPackageOutcome(identity.type, identity.slug, 'skipped', undefined, 'no published file version; runtime package is already inactive');
      return;
    }

    if (kind === 'routine') {
      await this.workflowSchedule.archiveWorkflow(identity.slug);
      await this.refreshWorkflowSchedules();
    }
    if (kind === 'skill') {
      if ((await listPacks()).some(pack => String(pack.slug) === identity.slug)) await uninstallPack(identity.slug);
      const { skillsRegistry } = await import('@pkg/agent/database/registry/SkillsRegistry');
      await skillsRegistry.invalidate();
    }
    if (kind !== 'agent') {
      await refreshRuntimeCatalogs([kind], { skipSkillRegistryInvalidation: kind === 'skill' });
    }
    this.notifier?.announce({ type:kind === 'routine' ? 'workflow' : kind, slug:identity.slug, change:'deleted' });
    this.pendingPackageRemovalEffects.delete(identity.key);
    this.logPackageOutcome(identity.type, identity.slug, 'skipped', undefined, 'no published file version; disabled the Files-backed runtime package');
  }

  private schedulePackageRetry(identity:UseCasePackageIdentity):void {
    if (this.stopped) return;
    const signature = this.pendingScanSignature;
    this.packageActivationRetrier.retryAfterFailure(identity, async() => {
      await this.activatePackageWithLock(identity);
      this.clearPendingScanPackageFailure(identity.key, signature);
    });
  }

  private preparePendingScanPackageFailures(signature:string):void {
    if (this.pendingScanSignature === signature) return;
    this.pendingScanSignature = signature;
    this.pendingScanPackageFailures.clear();
    this.recoveredPendingScanFailures.clear();
  }

  private recordPendingScanPackageFailures(signature:string, failures:string[]):string[] {
    if (this.pendingScanSignature !== signature) return failures;
    const current = new Map<string,string>();
    failures.forEach((failure, index) => {
      const separator = failure.indexOf(': ');
      const key = separator > 0 ? failure.slice(0, separator) : `failure-${ index }`;
      if (this.recoveredPendingScanFailures.delete(key)) return;
      current.set(key, failure);
    });
    this.pendingScanPackageFailures.clear();
    for (const [key, failure] of current) this.pendingScanPackageFailures.set(key, failure);
    this.recoveredPendingScanFailures.clear();
    return [...this.pendingScanPackageFailures.values()];
  }

  private clearPendingScanPackageFailure(key:string, signature:string):void {
    if (!signature || this.pendingScanSignature !== signature) return;
    this.pendingScanPackageFailures.delete(key);
    this.recoveredPendingScanFailures.add(key);
  }

  private packageKey(path:string):string | undefined {
    if (!path.startsWith(`${ ROOT }/`)) return undefined;
    const [type, slug] = path.slice(`${ ROOT }/`.length).split('/');
    return (TYPES as readonly string[]).includes(type) && slug ? `${ type }/${ slug }` : undefined;
  }

  private logPackageOutcome(type:UseCaseType, slug:string, outcome:'activated'|'skipped', anchor:FilesRow|undefined, reason:string):void {
    const versionId = anchor ? activePublishedVersion(anchor) : null;
    const identity = `${ anchor?.id ?? '-' }\0${ versionId ?? '-' }\0${ outcome }\0${ reason }`;
    const key = `${ type }/${ slug }`;
    if (this.packageOutcomes.get(key) === identity) return;
    this.packageOutcomes.set(key, identity);
    console.info(`[UseCases] ${ outcome } ${ key }: ${ reason }${ anchor ? ` (file ${ anchor.id }, version ${ versionId ?? 'unpublished' })` : '' }`);
  }

  private async ingestPublished(collectionId:string, path:string, body:Buffer, baseVersionId?:string):Promise<FilesRow> {
    const row = await this.ingestDraft(collectionId, path, body, baseVersionId);
    await this.publishVersion(row.id, row.current_version_id);
    return { ...row, path, published_version_id:row.current_version_id };
  }

  /** Mirror bytes as the file's new current version; its published version is unchanged. */
  private async ingestDraft(collectionId:string, path:string, body:Buffer, baseVersionId?:string):Promise<{ id:string; current_version_id:string }> {
    const hash = crypto.createHash('sha256').update(body).digest('hex');
    const query = new URLSearchParams({ collectionId, path });
    const payload = new ArrayBuffer(body.byteLength); new Uint8Array(payload).set(body);
    const endpoint = '/v1/local/system-areas/ingest?' + query;
    const headers:Record<string, string> = {
      'content-type': 'application/octet-stream',
      'x-sulla-source-hash': hash,
      ...(baseVersionId ? { 'x-sulla-files-base-version': baseVersionId } : {}),
    };
    const ingested = await this.requestFiles(endpoint, { method:'PUT', headers, body:payload });
    if (!ingested.ok) throw new Error('Files request ' + endpoint + ' failed (' + ingested.status + ')');
    return await ingested.json() as { id:string; current_version_id:string };
  }

  /** Keep a newer runtime row live and offer its content to the Files author as a draft. */
  /**
   * Never throws: a failure keeps the row and the next scan retries the export. Outcomes are tallied in
   * the per-scan summary instead of being logged per agent.
   */
  private async exportRuntimeDraft(slug:string, packageRows:FilesRow[], anchor:FilesRow, versionId:string, runtime:AgentRuntimeContentRow):Promise<'exported'|'unchanged'|'failed'> {
    try {
      const area = (await this.areas()).find(item => item.systemArea === OWNER_HOME_AREA);
      if (!area) throw new Error('Files reported no owner home area for Use Cases');
      const runLocation = runtime.run_location === 'vm' || runtime.run_location === 'container' ? runtime.run_location : undefined;
      const outcome = await this.migration.exportRuntimeDraft(area.id, {
        slug, packageRows, publishedAnchor:{ id:anchor.id, versionId },
        runtime:{ runLocation, runSandboxed:runtime.run_sandboxed === true, modelSlot:runtime.model_slot, prompt:this.runtimeComparison.rowPrompt(runtime) },
      });
      this.runtimeDraftSummary.record(slug, outcome);
      return outcome;
    } catch (error) {
      this.runtimeDraftSummary.record(slug, 'failed', this.errorMessage(error));
      return 'failed';
    }
  }

  private async publishVersion(fileId:string, versionId:string):Promise<void> {
    const endpoint = '/v1/files/' + encodeURIComponent(fileId) + '/versions/' + encodeURIComponent(versionId) + '/publish';
    const response = await this.requestFiles(endpoint, { method:'POST', body:json({ comment:'Initial Postgres use-case export' }) });
    if (!response.ok) throw new Error('Files request ' + endpoint + ' failed (' + response.status + ')');
  }

  /** Publish a human-authored use-case package through Files, never Postgres. */
  async publishPackage(type:UseCaseType, slug:string, files:Record<string,Buffer|string>):Promise<void> {
    if (type === 'agents') {
      const entries = Object.fromEntries(Object.entries(files).map(([name, value]) => [name, value.toString()]));
      agentPackageModels(readAgentPackage(entries, slug).manifest);
    }
    const area = (await this.areas()).find(item => item.systemArea === OWNER_HOME_AREA);
    if (!area) throw new Error('Sulla Files home collection is unavailable');
    for (const [name, value] of Object.entries(files)) {
      await this.ingestPublished(area.id, `${ ROOT }/${ type }/${ slug }/${ name }`, typeof value === 'string' ? Buffer.from(value) : value);
    }
    await this.activatePackage(new UseCasePackageIdentity(type, slug));
  }

  /** Legacy migration only; marker-pending scans project Files packages and never call this. */
  private async reportModelConflict(slug:string, anchor:FilesRow, versionId:string, message:string):Promise<void> {
    const key = `${ slug }\0${ anchor.id }\0${ versionId }`;
    if (this.reportedModelConflicts.has(key)) return;
    const detail = `agents/${ slug }: ${ message }`;
    const recorded = await this.requestFiles('/v1/local/system-areas/audit', { method:'POST', body:json({ fileId:anchor.id, versionId, action:'use-case-model-conflict', details:{ message:detail } }) });
    if (!recorded.ok) throw new Error(`Files could not record the model settings conflict (${ recorded.status })`);
    this.reportedModelConflicts.add(key);
    console.warn(`[UseCases] model mapping conflict: ${ detail }`);
    if (Notification.isSupported()) new Notification({ title:'Ability model settings need review', body:detail.slice(0, 240) }).show();
  }

  private async auditError(file:FilesRow|undefined, versionId:string|undefined, message:string, packageKey:string):Promise<void> {
    const fileKey = file?.id ?? packageKey;
    const errorSignature = `${ file?.path ?? packageKey }\0${ versionId ?? '-' }\0${ message }`;
    if (this.reportedIndexErrors.get(fileKey) !== errorSignature) {
      try {
        const response = await this.requestFiles('/v1/local/system-areas/audit', { method:'POST', body:json({ fileId:file?.id, versionId, action:'use-case-index-error', details:{ message } }) });
        if (response.ok) {
          this.reportedIndexErrors.delete(fileKey);
          this.reportedIndexErrors.set(fileKey, errorSignature);
          if (this.reportedIndexErrors.size > USE_CASE_ROW_LIMIT) {
            const oldest = this.reportedIndexErrors.keys().next().value;
            if (oldest !== undefined) this.reportedIndexErrors.delete(oldest);
          }
        }
      } catch { /* A failed audit write is retried with the next projection attempt. */ }
    }
    const notificationKey = `${ packageKey }\0${ versionId ?? '-' }`;
    if (!SullaUseCaseFiles.notifiedActivationFailures.has(notificationKey) && Notification.isSupported()) {
      SullaUseCaseFiles.notifiedActivationFailures.add(notificationKey);
      new Notification({ title:'Ability wasn\'t activated', body:message.slice(0, 240) }).show();
    }
  }

  /** What a published agent package would write into agent_definitions; throws on an invalid sulla/v3 manifest. */
  private projectedAgentContent(manifest:any, anchorName:string, packageSlug:string, slug:string, renamed?:PublishedAgentRow & { slug:string }):ProjectedAgentContent {
    const metadata = manifest.metadata ?? {}; const spec = manifest.spec ?? {}; const directory = spec.directory ?? {};
    if (manifest.apiVersion !== 'sulla/v3' || !metadata.title || typeof spec.prompt !== 'string' || metadata.slug !== packageSlug) throw new Error(`agents/${ slug } has an invalid sulla/v3 agent.json`);
    const rename = renamed && BUILTIN_AGENT_RENAMES.find(([old]) => old === packageSlug);
    // An omitted directory key keeps the row's value; an explicit value, including '', applies.
    return {
      name:rename && metadata.title === rename[2] ? rename[3] : metadata.title, description:metadata.description ?? '',
      prompt:spec.prompt, soul:spec.soul ?? '', goals:spec.goals ?? '',
      tools:strings(spec.tools), skills:strings(spec.skills), routines:strings(spec.routines),
      // A config.yaml manifest folds first-class columns into its top level; only its free-form keys are config.
      config:anchorName === 'config.yaml' ? this.runtimeComparison.storedConfig(spec.config) : spec.config ?? {}, promptFiles:spec.promptFiles ?? {},
      whenToCall:directory.whenToCall ?? null, whenNotToCall:directory.whenNotToCall ?? null,
      send:directory.send ?? null, returns:directory.returns ?? null, costTier:directory.costTier ?? null,
      canCall:directory.canCall === undefined || directory.canCall === null ? null : strings(directory.canCall),
      ...(typeof spec.agentAwareness === 'boolean' ? { agentAwareness:spec.agentAwareness } : {}),
      ...(anchorName === 'config.yaml' && (spec.runLocation === 'vm' || spec.runLocation === 'container') ? { runLocation:spec.runLocation } : {}),
      ...(anchorName === 'config.yaml' && typeof spec.runSandboxed === 'boolean' ? { runSandboxed:spec.runSandboxed } : {}),
    };
  }

  private async activate(type:UseCaseType, packageSlug:string, packageRows:FilesRow[], pending?:{ anchor:FilesRow }, renamed?:PublishedAgentRow & { slug:string; checkedRootId: string }, pendingRegistration?:PendingPublicationBinding):Promise<boolean> {
    if (kindFor(type) === 'agent' && isRetiredCodingManagerSlug(packageSlug)) throw new Error(`agents/${ packageSlug } is retired and cannot be activated`);
    const published = packageRows.filter(row => activePublishedVersion(row));
    if (!published.length) {
      this.logPackageOutcome(type, packageSlug, 'skipped', undefined, 'no published file version; drafts are ignored');
      return false;
    }
    const packageKey = `${ type }/${ packageSlug }`;
    const packageSignature = this.packageVersionSignature(packageRows);
    const previousSignature = this.projectedPackageSignatures.get(packageKey);
    const packageVersionChanged = previousSignature !== undefined && previousSignature !== packageSignature;
    if (!pendingRegistration && previousSignature === packageSignature) {
      this.logPackageOutcome(type, packageSlug, 'skipped', published[0], 'this published package version is already indexed');
      return false;
    }
    const files:Record<string,StoredFile> = {};
    for (const row of published) {
      const version = String(activePublishedVersion(row));
      files[row.path.split('/').slice(3).join('/')] = stored(await this.content(row, version));
    }
    const kind = kindFor(type);
    const artifact = bundleToArtifact(kind, files, packageSlug);
    const skillFileName = kind === 'skill' ? this.publishedSkillDocument.rootFileName(files) : undefined;
    const anchorName = kind === 'agent' ? readAgentPackage(Object.fromEntries(Object.entries(files).map(([name, file]) => [name, text(file)])), packageSlug).anchor : kind === 'skill' ? skillFileName ?? 'SKILL.md' : kind === 'routine' ? (files['routine.yaml'] ? 'routine.yaml' : 'workflow.yaml') : kind === 'function' ? 'function.yaml' : (files['installation.yaml'] ? 'installation.yaml' : 'manifest.yaml');
    const anchor = pending
      ? (pending.anchor.path === `${ ROOT }/${ type }/${ packageSlug }/${ anchorName }` ? pending.anchor : undefined)
      : kind === 'skill'
        ? this.publishedSkillDocument.findAnchor(published, `${ ROOT }/skills/${ packageSlug }`)
        : published.find(row => row.path === `${ ROOT }/${ type }/${ packageSlug }/${ anchorName }`);
    if (!anchor) throw new Error(`${ type }/${ packageSlug } is missing ${ anchorName }`);
    if (renamed && anchor.id !== renamed.checkedRootId) {
      // The loader skipped the checked root. Only project if no folder-slug row owns any live root.
      const rootIds = SullaUseCaseFiles.rootAgentAnchors(packageSlug, packageRows).map(row => row.id);
      const owner = await this.renamedPublications.find(packageSlug, rootIds);
      if (!owner || owner.folder_owns_root) throw new RenamedRootMismatch(anchor);
      renamed = { ...owner, checkedRootId: anchor.id };
    }
    const slug = renamed?.slug ?? packageSlug;
    const versionId = String(activePublishedVersion(anchor));
    const manifest = artifact.manifest as any;
    // Share one normalized payload between the no-op check and the projection write.
    const functionProjection = kind === 'function' ? {
      slug,
      fileId: anchor.id,
      versionId,
      name: String(manifest.name ?? manifest.metadata?.name ?? slug),
      description: String(manifest.description ?? manifest.metadata?.description ?? ''),
      manifest,
      runtime: String(manifest.spec?.runtime),
      files,
      version: String(manifest.version ?? '1.0.0'),
    } : undefined;
    let agentId:string | undefined;
    let createdAgentBinding:{ editToken:string; revision:number } | undefined;
    let observedAgent: PublishedAgentRow | null = null;
    let alreadyIndexed = false;
    if (kind === 'agent') {
      observedAgent = renamed ?? await postgresClient.queryOne<PublishedAgentRow>(
        `SELECT id,source_kind,user_edited,config @> '{"removedFromEditor":true}'::jsonb AS removed_from_editor,use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug=$1`, [slug]) ?? null;
      if (pendingRegistration) {
        const expectedAgentId = observedAgent?.id ?? publishedAgentId(slug, anchor.id);
        if (pendingRegistration.slug !== packageSlug || pendingRegistration.agentId !== expectedAgentId || pendingRegistration.fileId !== anchor.id || pendingRegistration.versionId !== versionId) {
          throw new Error(`agents/${ packageSlug } has an unsettled model mapping from a different publication; the owner must resolve it in AI Models`);
        }
        if (observedAgent) {
          if (observedAgent.use_case_file_id !== anchor.id || observedAgent.use_case_version_id !== versionId) {
            throw new Error(`agents/${ packageSlug } has an unsettled model mapping from a different publication; the owner must resolve it in AI Models`);
          }
          const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
          await workerModelRouting.clearPendingPublication(slug, observedAgent.id, { editToken:pendingRegistration.editToken, revision:pendingRegistration.revision });
          this.rememberProjectedPackage(packageKey, packageSignature);
          this.logPackageOutcome(type, slug, 'skipped', anchor, 'this published version was already indexed while its pending mapping was being checked');
          return false;
        }
      }
      if (observedAgent?.removed_from_editor) {
        this.rememberProjectedPackage(packageKey, packageSignature);
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'the definition was removed from the agent editor');
        return false;
      }
      const adoptableLegacyMarketplaceAgent = observedAgent?.source_kind === 'marketplace' &&
        observedAgent.user_edited === false && observedAgent.use_case_file_id == null;
      if (observedAgent && !['local', 'filesystem-import', 'user'].includes(observedAgent.source_kind) && !adoptableLegacyMarketplaceAgent) {
        throw new Error(`agents/${ slug } conflicts with an existing ${ observedAgent.source_kind } agent; the existing definition was preserved`);
      }
      if (observedAgent && pending) throw new Error(`agents/${ slug } already has a definition; it was preserved until the Use Cases migration runs`);
      agentId = observedAgent?.id ?? publishedAgentId(slug, anchor.id);
      alreadyIndexed = !packageVersionChanged && observedAgent?.use_case_file_id === anchor.id && observedAgent.use_case_version_id === versionId;
    } else if (kind === 'skill') {
      const existing = await SkillDefinitionModel.findBySlug(slug);
      if (existing?.use_case_file_id && (!existing.enabled || existing.deleted_at)) {
        this.rememberProjectedPackage(packageKey, packageSignature);
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'the published skill is already disabled or deleted');
        return false;
      }
      alreadyIndexed = !packageVersionChanged && existing?.use_case_file_id === anchor.id && existing.use_case_version_id === versionId;
    } else if (kind === 'routine') {
      alreadyIndexed = !packageVersionChanged && await this.workflowProjection.isVersionIndexed(slug, anchor.id, versionId);
    } else if (kind === 'function') {
      if (!functionProjection) throw new Error(`functions/${ slug } projection content is unavailable`);
      alreadyIndexed = !packageVersionChanged && await this.functionProjection.isCurrent(functionProjection);
    } else if (kind === 'recipe') {
      const existing = await RecipeDefinitionModel.findBySlugAnyState(slug);
      alreadyIndexed = !packageVersionChanged && existing?.use_case_file_id === anchor.id && existing.use_case_version_id === versionId && existing.enabled !== false;
    }
    let agentContentForCheck:ProjectedAgentContent | undefined;
    if (alreadyIndexed && kind === 'agent' && observedAgent?.user_edited !== true) {
      // The anchor version only tracks config.yaml/agent.json. A newer published prompt.md or prompt file
      // keeps that version, so compare the projected content too and re-project when any field differs.
      // Owner-edited rows keep their runtime content, as before.
      agentContentForCheck = this.projectedAgentContent(manifest, anchorName, packageSlug, slug, renamed);
      const runtime = await AgentDefinitionModel.findRuntimeContent(slug);
      const changed = runtime ? this.runtimeComparison.differences(runtime, agentContentForCheck) : [];
      if (changed.length) {
        alreadyIndexed = false;
        console.info(`[UseCases] re-projecting agents/${ slug }: published package files changed without a new anchor version (differs: ${ changed.join(', ') })`);
      }
    }
    if (alreadyIndexed) {
      // Re-scans of an already indexed version only re-check the skill memory pack; catalog refreshes
      // and "published" announcements belong to the first activation of a version.
      if (kind === 'skill') {
        const parsed = this.publishedSkillDocument.parse(files, slug);
        await installMemoryPackForSkill(slug, parsed?.content.frontmatter, files);
      }
      this.rememberProjectedPackage(packageKey, packageSignature);
      this.logPackageOutcome(type, slug, 'skipped', anchor, 'this published version is already indexed');
      return false;
    }
    let agentContent:ProjectedAgentContent | undefined;
    if (kind === 'agent') {
      agentContent = agentContentForCheck ?? this.projectedAgentContent(manifest, anchorName, packageSlug, slug, renamed);
      // Files stays the source of truth, but an unlinked or owner-edited row with different content under a
      // config.yaml package is newer runtime state: keep it running and hand it to the Files author as a config.yaml
      // draft instead of overwriting it. Legacy agent.json/agent.yaml packages keep projecting as before; a
      // config.yaml draft beside them would change the package's anchor.
      const ownedRuntimeRow = anchorName === 'config.yaml' && !!observedAgent && !pending && !renamed &&
        ['local', 'filesystem-import', 'user'].includes(observedAgent.source_kind) &&
        (observedAgent.use_case_file_id !== anchor.id || observedAgent.user_edited === true);
      if (ownedRuntimeRow) {
        const runtime = await AgentDefinitionModel.findRuntimeContent(slug);
        const changed = runtime ? this.runtimeComparison.differences(runtime, agentContent) : [];
        if (runtime && changed.length) {
          // A failed draft export must not fail the scan or overwrite the row; the next scan retries it.
          const exported = await this.exportRuntimeDraft(slug, packageRows, anchor, versionId, runtime);
          if (exported !== 'failed') this.rememberProjectedPackage(packageKey, packageSignature);
          this.logPackageOutcome(type, slug, 'skipped', anchor, exported === 'failed'
            ? `kept-runtime; draft export pending (differs: ${ changed.join(', ') })`
            : `kept-runtime; exported draft for review (differs: ${ changed.join(', ') })`);
          return false;
        }
      }
    }
    const project = async(client:PoolClient) => {
      if (kind === 'agent' && agentContent) {
        const spec = manifest.spec ?? {};
        const content = agentContent;
        const profileChoice = spec.modelChoice?.mode === 'class' ? spec.modelChoice : spec.config?.modelChoice;
        const category = profileChoice?.mode === 'class' ? new AgentModelCategoryPolicy().resolve({ choice: profileChoice, slug }) : null;
        // A missing value preserves the row at conflict time, not the pre-transaction snapshot. A projected row now
        // matches its published Files version, so user_edited clears and later publications project normally.
        const runLocation = content.runLocation ?? null;
        const runSandboxed = content.runSandboxed ?? null;
        const registered = await client.query(`INSERT INTO agent_definitions(id,slug,name,description,system_prompt,soul_content,allowed_tools,skill_refs,routine_refs,model_priority,version,status,enabled,config,prompt_content,goals_content,prompt_files,provider,model,model_slot,source_kind,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,front_door,use_case_file_id,use_case_version_id,agent_awareness,model_choice)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'[]','1.0.0','production',COALESCE($26,TRUE),$10,$5,$11,$12,$13,NULL,$14,'local',COALESCE($15,''),COALESCE($16,''),COALESCE($17,''),COALESCE($18,''),$19,COALESCE($20::text[],'{}'::text[]),$21,$22,$23,COALESCE($24,TRUE),$25)
          ${ !observedAgent ? 'ON CONFLICT DO NOTHING' : `ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,system_prompt=EXCLUDED.system_prompt,soul_content=EXCLUDED.soul_content,allowed_tools=EXCLUDED.allowed_tools,skill_refs=EXCLUDED.skill_refs,routine_refs=EXCLUDED.routine_refs,status='production',enabled=CASE WHEN agent_definitions.use_case_file_id IS NULL THEN COALESCE($26,TRUE) ELSE COALESCE($26,agent_definitions.enabled) END,config=CASE WHEN agent_definitions.config ? 'frontDoorChosen' THEN EXCLUDED.config || jsonb_build_object('frontDoorChosen',agent_definitions.config->'frontDoorChosen') ELSE EXCLUDED.config END,prompt_content=EXCLUDED.prompt_content,goals_content=EXCLUDED.goals_content,prompt_files=EXCLUDED.prompt_files,provider=EXCLUDED.provider,model=NULL,model_slot=EXCLUDED.model_slot,source_kind=CASE WHEN agent_definitions.source_kind='marketplace' THEN EXCLUDED.source_kind ELSE agent_definitions.source_kind END,when_to_call=COALESCE($15,agent_definitions.when_to_call),when_not_to_call=COALESCE($16,agent_definitions.when_not_to_call),send=COALESCE($17,agent_definitions.send),returns=COALESCE($18,agent_definitions.returns),cost_tier=COALESCE($19,agent_definitions.cost_tier),can_call=COALESCE($20::text[],agent_definitions.can_call),front_door=COALESCE(agent_definitions.front_door,EXCLUDED.front_door),use_case_file_id=EXCLUDED.use_case_file_id,use_case_version_id=EXCLUDED.use_case_version_id,agent_awareness=COALESCE($24,agent_definitions.agent_awareness),user_edited=FALSE,updated_at=NOW()` }
          ${ !observedAgent ? '' : `WHERE agent_definitions.id=EXCLUDED.id
            AND agent_definitions.source_kind=$27
            AND agent_definitions.use_case_file_id IS NOT DISTINCT FROM $28
            AND agent_definitions.use_case_version_id IS NOT DISTINCT FROM $29
            AND (agent_definitions.source_kind <> 'marketplace' OR (NOT COALESCE(agent_definitions.user_edited,FALSE) AND agent_definitions.use_case_file_id IS NULL))
            ${ observedAgent.user_edited === false ? 'AND NOT COALESCE(agent_definitions.user_edited,FALSE)' : '' }
            AND NOT COALESCE(agent_definitions.config @> '{"removedFromEditor":true}'::jsonb,FALSE)` }
          RETURNING id`,
        [agentId,slug,content.name,content.description,content.prompt,content.soul,content.tools,content.skills,content.routines,json(content.config),content.goals,json(content.promptFiles),spec.provider??null,agentModelSlot(spec.modelSlot, anchorName === 'config.yaml' ? spec.model ?? spec.config?.model : spec.model),content.whenToCall,content.whenNotToCall,content.send,content.returns,content.costTier,content.canCall,typeof spec.directory?.frontDoor==='boolean'?spec.directory.frontDoor:null,anchor.id,versionId,typeof spec.agentAwareness==='boolean'?spec.agentAwareness:null,category ? json(category) : null,spec.enabled??null,...(observedAgent ? [observedAgent.source_kind,observedAgent.use_case_file_id,observedAgent.use_case_version_id] : [])]);
        if (!registered.rows.length || String(registered.rows[0]?.id ?? '') !== agentId) {
          const message = `agents/${ slug } ${ pending ? 'was registered concurrently' : 'changed during activation' }; the newer definition was preserved`;
          if (pending) throw new Error(message);
          throw new AgentDefinitionChangedDuringActivation(message);
        }
        if (runLocation !== null) await AgentDefinitionModel.updateRunLocation(client, agentId, runLocation);
        if (runSandboxed !== null) await AgentDefinitionModel.updateRunSandboxed(client, agentId, runSandboxed);
      } else if (kind === 'skill') {
        const parsed = this.publishedSkillDocument.parse(files, slug);
        if (!parsed || parsed.slug !== slug) throw new Error(`skills/${ slug } has an invalid SKILL.md`);
        const c = parsed.content; const hash = hashSkillContent(c);
        await client.query(`INSERT INTO skill_definitions(id,slug,title,description,tags,triggers,body,frontmatter,frontmatter_text,files,version,source_kind,source_hash,content_hash,enabled,deleted_at,use_case_file_id,use_case_version_id)
          VALUES('skill-'||gen_random_uuid(),$1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'user',$11,$11,TRUE,NULL,$12,$13)
          ON CONFLICT(slug) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,tags=EXCLUDED.tags,triggers=EXCLUDED.triggers,body=EXCLUDED.body,frontmatter=EXCLUDED.frontmatter,frontmatter_text=EXCLUDED.frontmatter_text,files=EXCLUDED.files,version=EXCLUDED.version,source_kind=EXCLUDED.source_kind,source_path=NULL,source_hash=EXCLUDED.source_hash,content_hash=EXCLUDED.content_hash,enabled=TRUE,deleted_at=NULL,marketplace_template_id=NULL,marketplace_slug=NULL,marketplace_version=NULL,marketplace_author=NULL,use_case_file_id=EXCLUDED.use_case_file_id,use_case_version_id=EXCLUDED.use_case_version_id,updated_at=NOW()`,
        [slug,c.title,c.description,c.tags,c.triggers,c.body,json(c.frontmatter),c.frontmatter_text,json(c.files),c.version,hash,anchor.id,versionId]);
      } else if (kind === 'routine') {
        if (!Array.isArray(manifest.nodes) || !Array.isArray(manifest.edges)) throw new Error(`workflows/${ slug } must contain nodes and edges arrays`);
        manifest.id = slug;
        await this.workflowProjection.upsert(client, {
          slug,
          name:        String(manifest.name ?? slug),
          description: String(manifest.description ?? ''),
          version:     String(manifest.version ?? '1.0.0'),
          manifest,
          fileId:      anchor.id,
          versionId,
        });
      } else if (kind === 'function') {
        const spec=manifest.spec??{}; if (!['python','node','shell','agent'].includes(spec.runtime) || !spec.entrypoint) throw new Error(`functions/${ slug } has an invalid function.yaml`);
        if (!files[String(spec.entrypoint).split('::')[0]]) throw new Error(`functions/${ slug } is missing entrypoint ${ spec.entrypoint }`);
        const projection = functionProjection;
        if (!projection) throw new Error(`functions/${ slug } projection content is unavailable`);
        await client.query(`INSERT INTO function_definitions(slug,name,description,manifest,runtime,files,source_kind,version,use_case_file_id,use_case_version_id,enabled) VALUES($1,$2,$3,$4,$5,$6,'user',$7,$8,$9,TRUE)
          ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,manifest=EXCLUDED.manifest,runtime=EXCLUDED.runtime,files=EXCLUDED.files,version=EXCLUDED.version,source_kind=EXCLUDED.source_kind,use_case_file_id=EXCLUDED.use_case_file_id,use_case_version_id=EXCLUDED.use_case_version_id,enabled=TRUE,updated_at=NOW()`,
        [projection.slug,projection.name,projection.description,json(projection.manifest),projection.runtime,json(projection.files),projection.version,projection.fileId,projection.versionId]);
      } else {
        const composeName=String(manifest.compose?.composeFile??manifest.composeFile??'docker-compose.yml'); const compose=files[composeName]??files['docker-compose.yml']??files['compose.yaml'];
        if (!compose) throw new Error(`recipes/${ slug } is missing its compose file`);
        await client.query(`INSERT INTO recipe_definitions(slug,name,description,manifest,compose,files,source_kind,version,use_case_file_id,use_case_version_id,enabled) VALUES($1,$2,$3,$4,$5,$6,'user',$7,$8,$9,TRUE)
          ON CONFLICT(slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,manifest=EXCLUDED.manifest,compose=EXCLUDED.compose,files=EXCLUDED.files,version=EXCLUDED.version,use_case_file_id=EXCLUDED.use_case_file_id,use_case_version_id=EXCLUDED.use_case_version_id,enabled=TRUE,updated_at=NOW()`,
        [slug,manifest.name??slug,manifest.description??'',json(manifest),text(compose),json(files),manifest.version??'1.0.0',anchor.id,versionId]);
      }
    };
    let projected = false;
    try {
      if (kind === 'agent' && agentId) {
        const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
        const publication = { fileId:anchor.id, versionId };
        if (pending) await workerModelRouting.assertReusablePublicationMapping(slug, agentId, publication);
        // A same-version read cannot undo or warn on a subsequent owner edit.
        if (observedAgent?.use_case_file_id !== anchor.id || observedAgent.use_case_version_id !== versionId) {
          const declared = agentPackageModels(manifest);
          const verifyVersion = async() => {
            const response = await this.requestFiles(`/v1/files/${ encodeURIComponent(anchor.id) }`);
            if (!response.ok) throw new Error(`Files could not confirm the current publication (${ response.status })`);
            const current = await response.json() as FilesRow;
            if (current.deleted_at || current.id !== anchor.id || current.path !== anchor.path || activePublishedVersion(current) !== versionId) {
              throw new Error(`agents/${ slug } has a newer file publication. Its model settings will be checked again.`);
            }
          };
          const result = await workerModelRouting.reconcilePublishedPackageBinding(slug, agentId, declared, publication, {
            pending:!!pending, verifyVersion, ...(pending ? {} : { project }),
            ...(pendingRegistration ? { settlePending:{ editToken:pendingRegistration.editToken, revision:pendingRegistration.revision } } : {}),
          });
          if (result.outcome === 'conflict') {
            await verifyVersion();
            await this.reportModelConflict(slug, anchor, versionId, result.message);
          }
          else if (result.outcome === 'written') {
            if (pending) createdAgentBinding = result.written ?? undefined;
            else projected = true;
          }
        }
      }
      if (!projected) await postgresClient.transaction(project);
    } catch (error) {
      if (createdAgentBinding && agentId) {
        const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
        await workerModelRouting.removeBindingForDefinition(slug, agentId, createdAgentBinding).catch((cleanupError) => {
          // The marked mapping stays durable; settlePendingRegistrations retries it after a restart.
          throw new MappingCleanupPending(`${ error instanceof Error ? error.message : String(error) }; its new model mapping could not be removed yet and will be retried: ${ cleanupError instanceof Error ? cleanupError.message : String(cleanupError) }`);
        });
      }
      throw error;
    }
    if (pending && createdAgentBinding && agentId) {
      const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
      // Best effort: a marker left behind is settled by the next scan from the committed row.
      await workerModelRouting.clearPendingPublication(slug, agentId, createdAgentBinding).catch(() => undefined);
    }
    await this.afterPublishedActivation(kind, slug, files);
    this.rememberProjectedPackage(packageKey, packageSignature);
    this.logPackageOutcome(type, slug, 'activated', anchor, 'published version projected into the runtime index');
    return true;
  }

  private async afterPublishedActivation(kind:DatabaseInstallableKind, slug:string, files:Record<string,StoredFile>):Promise<void> {
    if (kind === 'skill') {
      const parsed = this.publishedSkillDocument.parse(files, slug);
      await installMemoryPackForSkill(slug, parsed?.content.frontmatter, files);
    }
    if (kind !== 'agent' && kind !== 'integration') {
      await refreshRuntimeCatalogs([kind], { skipSkillRegistryInvalidation: kind === 'skill' });
    }
    if (kind !== 'integration') {
      this.notifier?.announce({ type: kind === 'routine' ? 'workflow' : kind, slug, change: 'published' });
    }
  }

  private async disableMissing(active:Set<string>):Promise<{ workflowWasRevoked:boolean; failures:string[] }> {
    // Read before the disable so the index hears which rows left; a failed read only loses the hint (reconcile repairs it).
    const removed = await new UseCaseRemovalRepository(postgresClient).listRemoved(active);
    const missingWorkflowIds = await this.migrationRepository.listMissingLinkedWorkflows(active);
    const failures:string[] = [];
    for (const id of missingWorkflowIds) {
      try {
        await this.workflowSchedule.archiveWorkflow(id);
      } catch (error) {
        if (this.isInfrastructureUnavailable(error)) throw error;
        const message = this.errorMessage(error);
        console.warn(`[UseCases] workflows/${ id } deactivation failed; the scan will retry:`, message);
        failures.push('workflows/' + id + ': ' + message);
      }
    }
    // The repository scopes every update to use_case_file_id IS NOT NULL. In particular, retired
    // built-ins with no Files provenance remain untouched.
    await this.migrationRepository.disableMissing(active, RETIRED_CODING_MANAGER_SLUGS);
    for (const row of removed) this.notifier?.announce({ type: row.type as 'agent'|'skill'|'workflow'|'function'|'recipe', slug: row.slug, change: 'deleted' });
    return { workflowWasRevoked:missingWorkflowIds.length > 0, failures };
  }

  /** The first published root wins content; any live root can prove package ownership. */
  private static rootAgentAnchors(slug:string, packageRows:FilesRow[]):FilesRow[] {
    const roots = ['agent.json', 'agent.yaml', 'agent.yml', 'config.yaml'].map(name =>
      packageRows.find(row => row.path === `${ ROOT }/agents/${ slug }/${ name }` && activePublishedVersion(row)));
    return roots.filter((row): row is FilesRow => !!row);
  }

  /**
   * Settle every durably marked pending-registration mapping against its definition row. The row
   * with the marked id, file and version committed: drop only the marker. Another definition holds
   * the slug: remove only that exact marked mapping. The same id with other provenance: keep both
   * and report it until the owner edits the mapping (which drops the marker). No row yet: carry the
   * exact marker into package projection; absence never authorizes a deletion. Owner-edited mappings
   * carry no marker and are never touched. A failed settlement fails the scan and is retried.
   * Returns unresolved slugs and markers awaiting their exact package projection.
   */
  private async settlePendingRegistrations(onlySlug?:string):Promise<PendingRegistrationSettlement> {
    const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
    const unresolved:string[] = [];
    const missingDefinition:PendingPublicationBinding[] = [];
    for (const entry of await workerModelRouting.pendingPublicationBindings()) {
      if (onlySlug && entry.slug !== onlySlug) continue;
      const row = await postgresClient.queryOne<{id:string;use_case_file_id:string|null;use_case_version_id:string|null}>('SELECT id,use_case_file_id,use_case_version_id FROM agent_definitions WHERE slug=$1', [entry.slug]);
      if (!row) { missingDefinition.push(entry); continue; }
      const created = { editToken:entry.editToken, revision:entry.revision };
      if (row.id !== entry.agentId) await workerModelRouting.removeBindingForDefinition(entry.slug, entry.agentId, created);
      else if (row.use_case_file_id === entry.fileId && row.use_case_version_id === entry.versionId) await workerModelRouting.clearPendingPublication(entry.slug, entry.agentId, created);
      else unresolved.push(`agents/${ entry.slug }`);
    }
    return { unresolved, missingDefinition };
  }

  private async projectPublishedRuntimePackages(rows:FilesRow[],
    pendingRegistrations:PendingRegistrationSettlement = { unresolved:[], missingDefinition:[] }, scheduleFailures = true):
    Promise<{ active:Set<string>; activated:number; failedPackages:string[] }> {
    const groups = new Map<string,{ type:'agents'|'skills'; slug:string; rows:FilesRow[] }>();
    for (const row of rows) {
      if (row.deleted_at) continue;
      const match = row.path.match(/^Use Cases\/(agents|skills)\/([^/]+)\//);
      if (!match) continue;
      const type = match[1] as 'agents'|'skills'; const slug = match[2]; const key = type + '/' + slug;
      const group:{ type:'agents'|'skills'; slug:string; rows:FilesRow[] } = groups.get(key) ?? { type, slug, rows:[] };
      group.rows.push(row); groups.set(key, group);
    }
    const active = new Set<string>();
    const failedPackages:string[] = [];
    const projectedThisScan = new Map<string,string>();
    const unresolvedMappings = new Set([
      ...pendingRegistrations.unresolved,
      ...pendingRegistrations.missingDefinition.map(entry => 'agents/' + entry.slug),
    ]);
    let activated = 0;
    let reconciled = false;
    let projectedSkills = false;
    for (const [key, group] of groups) {
      const published = group.rows.filter(row => activePublishedVersion(row));
      const fallback = published[0];
      if (!published.length) {
        this.logPackageOutcome(group.type, group.slug, 'skipped', undefined, 'no published file version; drafts are ignored');
        continue;
      }
      active.add(key);
      const packageSignature = this.packageVersionSignature(group.rows);
      if (group.type === 'agents' && isRetiredCodingManagerSlug(group.slug)) {
        this.logPackageOutcome(group.type, group.slug, 'skipped', fallback, 'retired agent slug');
        continue;
      }
      const roots = group.type === 'agents' ? SullaUseCaseFiles.rootAgentAnchors(group.slug, group.rows) : [];
      const anchor = group.type === 'agents'
        ? roots[0]
        : this.publishedSkillDocument.findAnchor(published, `${ ROOT }/skills/${ group.slug }`);
      if (!anchor) {
        const reason = group.type === 'agents' ? 'no published agent.json, agent.yaml, agent.yml, or config.yaml root manifest' : 'no published SKILL.md';
        failedPackages.push(key + ': ' + reason);
        if (scheduleFailures) this.schedulePackageRetry(new UseCasePackageIdentity(group.type, group.slug));
        this.logPackageOutcome(group.type, group.slug, 'skipped', fallback, reason);
        await this.auditError(fallback, String(fallback ? activePublishedVersion(fallback) : undefined), key + ': ' + reason, key);
        continue;
      }
      const renamed = group.type === 'agents' ? await this.renamedPublications.find(group.slug, roots.map(row => row.id)) : null;
      if (renamed) active.add('agents/' + renamed.slug);
      if (renamed?.split) {
        const reason = 'root manifests have different owners';
        failedPackages.push(key + ': ' + reason);
        if (scheduleFailures) this.schedulePackageRetry(new UseCasePackageIdentity(group.type, group.slug));
        this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, reason);
        await this.auditError(anchor, String(activePublishedVersion(anchor)), key + ': ' + reason, key);
        continue;
      }
      const runtimeSlug = renamed?.slug ?? group.slug;
      const versionId = String(activePublishedVersion(anchor));
      if (await this.migration.hasIncompleteExport(key)) {
        this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'an interrupted database export is being resumed');
        continue;
      }
      if (await this.migration.isExportedVersion(key, anchor.id, versionId)) {
        this.rememberProjectedPackage(key, packageSignature);
        this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'this version was exported from an unchanged database row');
        continue;
      }
      const pendingRegistration = group.type === 'agents' && runtimeSlug === group.slug
        ? pendingRegistrations.missingDefinition.find(entry => entry.slug === group.slug && entry.agentId === publishedAgentId(group.slug, anchor.id) && entry.fileId === anchor.id && entry.versionId === versionId)
        : undefined;
      if (group.type === 'agents' && unresolvedMappings.has('agents/' + group.slug)) {
        if (!pendingRegistration) continue;
        unresolvedMappings.delete('agents/' + group.slug);
      }
      if (!pendingRegistration && this.projectedPackageSignatures.get(key) === packageSignature) {
        this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'this published package version is already indexed');
        continue;
      }
      if (group.type === 'agents') {
        const existing = renamed ?? await AgentDefinitionModel.findExactBySlug(runtimeSlug);
        const removedFromEditor = existing && ('removed_from_editor' in existing
          ? existing.removed_from_editor
          : existing.config?.removedFromEditor === true);
        if (pendingRegistration && existing) {
          if (existing.id !== pendingRegistration.agentId || existing.use_case_file_id !== anchor.id || existing.use_case_version_id !== versionId) {
            unresolvedMappings.add('agents/' + group.slug);
            continue;
          }
          try {
            const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
            await workerModelRouting.clearPendingPublication(runtimeSlug, existing.id, { editToken:pendingRegistration.editToken, revision:pendingRegistration.revision });
            this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'this published version was already indexed while its pending mapping was being checked');
          } catch (error) {
            if (this.isInfrastructureUnavailable(error)) throw error;
            const message = this.errorMessage(error);
            failedPackages.push(key + ': ' + message);
            this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'pending registration recovery failed: ' + message);
            await this.auditError(anchor, versionId, key + ': ' + message, key);
          }
          continue;
        }
        if (removedFromEditor) {
          this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'the definition was removed from the agent editor');
          continue;
        }
        const canOverwrite = !existing || ['local', 'filesystem-import', 'user'].includes(existing.source_kind);
        const indexed = canOverwrite && !!existing && existing.use_case_file_id === anchor.id && existing.use_case_version_id === versionId;
        if (indexed && this.projectedPackageSignatures.get(key) === packageSignature) {
          this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'this published version is already indexed');
          continue;
        }
      } else {
        const existing = await SkillDefinitionModel.findBySlug(group.slug);
        if (existing?.use_case_file_id && (!existing.enabled || existing.deleted_at)) {
          this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'the published skill is already disabled or deleted');
          continue;
        }
        if (existing?.use_case_file_id === anchor.id && existing.use_case_version_id === versionId && this.projectedPackageSignatures.get(key) === packageSignature) {
          this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'this published version is already indexed');
          continue;
        }
      }
      try {
        const didProject = await this.activate(group.type, group.slug, group.rows, undefined,
          renamed ? { ...renamed, checkedRootId: anchor.id } : undefined, pendingRegistration);
        if (didProject) {
          activated++;
          if (group.type === 'skills') projectedSkills = true;
        }
        reconciled = true;
        projectedThisScan.set(key, packageSignature);
      } catch (error) {
        if (this.isInfrastructureUnavailable(error)) throw error;
        if (error instanceof AgentDefinitionChangedDuringActivation) {
          this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'agent definition changed during activation; newer runtime state was preserved');
          continue;
        }
        const message = this.errorMessage(error);
        if (scheduleFailures && message !== STALE_PUBLICATION_MAPPING) this.schedulePackageRetry(new UseCasePackageIdentity(group.type, group.slug));
        if (message === STALE_PUBLICATION_MAPPING) unresolvedMappings.add('agents/' + group.slug);
        else {
          failedPackages.push(key + ': ' + message);
        }
        this.logPackageOutcome(group.type, group.slug, 'skipped', anchor, 'activation failed: ' + message);
        await this.auditError(anchor, versionId, key + ': ' + message, key);
      }
    }
    if (reconciled) {
      if (projectedSkills) {
        const { skillsRegistry } = await import('@pkg/agent/database/registry/SkillsRegistry');
        await skillsRegistry.invalidate();
      }
      for (const [key, signature] of projectedThisScan) this.rememberProjectedPackage(key, signature);
    }
    for (const key of unresolvedMappings) {
      failedPackages.push(key + ": an unsettled model mapping from a different publication needs the owner's decision in AI Models");
    }
    return { active, activated, failedPackages };
  }

  private groupPublishedPackages(rows:FilesRow[]):Map<string,FilesRow[]> {
    const groups = new Map<string,FilesRow[]>();
    for (const row of rows) {
      const key = this.packageKey(row.path);
      if (!key) continue;
      groups.set(key, [...(groups.get(key) ?? []), row]);
    }
    return groups;
  }

  /** Project workflows, functions, and recipes through one activation path in both scan modes. */
  private async projectPublishedDefinitions(groups:Map<string,FilesRow[]>, scheduleFailures = true):Promise<{ active:Set<string>; activated:number; failedPackages:string[]; workflowsActivated:boolean }> {
    const active = new Set<string>();
    const failedPackages:string[] = [];
    let activated = 0;
    let workflowsActivated = false;
    for (const [key, packageRows] of groups) {
      const [type, slug] = key.split('/') as [UseCaseType,string];
      if (type === 'agents' || type === 'skills') continue;
      if (!packageRows.some(row => activePublishedVersion(row))) {
        this.logPackageOutcome(type, slug, 'skipped', undefined, 'no published file version; drafts are ignored');
        continue;
      }
      active.add(key);
      const packageSignature = this.packageVersionSignature(packageRows);
      const anchor = packageRows.find(row => activePublishedVersion(row));
      const versionId = anchor ? String(activePublishedVersion(anchor)) : undefined;
      if (await this.migration.hasIncompleteExport(key)) {
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'an interrupted database export is being resumed');
        continue;
      }
      if (this.projectedPackageSignatures.get(key) === packageSignature) {
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'this published package version is already indexed');
        continue;
      }
      if (anchor && versionId && await this.migration.isExportedVersion(key, anchor.id, versionId)) {
        this.rememberProjectedPackage(key, packageSignature);
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'this version was exported from an unchanged database row');
        continue;
      }
      try {
        if (await this.activate(type, slug, packageRows)) {
          activated++;
          if (type === 'workflows') workflowsActivated = true;
        }
        this.rememberProjectedPackage(key, packageSignature);
      } catch (error) {
        if (this.isInfrastructureUnavailable(error)) throw error;
        const message = this.errorMessage(error);
        failedPackages.push(key + ': ' + message);
        if (scheduleFailures) this.schedulePackageRetry(new UseCasePackageIdentity(type, slug));
        this.logPackageOutcome(type, slug, 'skipped', anchor, 'activation failed: ' + message);
        await this.auditError(anchor, versionId, key + ': ' + message, key);
      }
    }
    return { active, activated, failedPackages, workflowsActivated };
  }

  private async refreshWorkflowSchedules():Promise<void> {
    await this.workflowSchedule.refresh();
  }

  private errorMessage(error: unknown): string {
    // Parser/API failures can contain payload excerpts or credentials; persist only a bounded reason.
    const linePos = error && typeof error === 'object' && 'linePos' in error
      ? (error as { linePos?: { line?: number; col?: number }[] }).linePos?.[0]
      : undefined;
    const message = typeof linePos?.line === 'number'
      ? 'invalid YAML at line ' + linePos.line + (typeof linePos.col === 'number' ? ', column ' + linePos.col : '')
      : (error instanceof Error ? error.message : String(error)).split(/\r?\n/, 1)[0];
    return message.replace(/\s+/g, ' ')
      .replace(/Bearer\s+[A-Za-z0-9._~-]+/gi, 'Bearer [redacted]')
      .replace(/(api[_-]?key|client[_-]?secret|token|secret|password|authorization)(\s*[:=]\s*)\S+/gi, '$1$2[redacted]')
      .slice(0, 3_900);
  }

  private failureMessage(failures: string[]): string {
    const details = failures.join('; ');
    return 'Use Case activation will retry for: ' + (details.length <= 3_900 ? details : details.slice(0, 3_885) + '… (truncated)');
  }

  private isInfrastructureUnavailable(error:unknown):boolean {
    if (!error || typeof error !== 'object') return false;
    const candidate = error as { code?:unknown; cause?:unknown; message?:unknown };
    const code = typeof candidate.code === 'string' ? candidate.code : '';
    if (code.startsWith('08') || [
      'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT',
      '53300', '57P01', '57P02', '57P03',
    ].includes(code)) return true;
    if (candidate.cause && candidate.cause !== error && this.isInfrastructureUnavailable(candidate.cause)) return true;
    const message = typeof candidate.message === 'string' ? candidate.message : '';
    return /^Files request .+ failed: /i.test(message)
      || /Files request .+ failed \((?:401|5\d\d)\)/i.test(message)
      || /connection (?:terminated|refused|closed)|database system is (?:starting|shutting down)/i.test(message);
  }

  private async scanLocked():Promise<void> {
    const area = (await this.areas()).find(item => item.systemArea === OWNER_HOME_AREA);
    if (!area) throw new Error('Files reported no owner home area for Use Cases');

    const state = await this.useCaseFilesState.readMarker();
    const rows = await this.list(area.id);
    const pendingRegistrations = await this.settlePendingRegistrations();
    if (!state?.initial_export_completed_at) {
      const signature = 'pending|' + rows.filter(row => !row.deleted_at && activePublishedVersion(row) && this.packageKey(row.path))
        .map(row => row.id + ':' + activePublishedVersion(row) + ':' + row.path).sort().join('|');
      this.preparePendingScanPackageFailures(signature);
      const hasPendingWork = pendingRegistrations.unresolved.length > 0 || pendingRegistrations.missingDefinition.length > 0;
      const shouldProject = signature !== this.lastSignature || hasPendingWork;
      if (shouldProject) this.recoveredPendingScanFailures.clear();
      const runtime = shouldProject
        ? await this.projectPublishedRuntimePackages(rows, pendingRegistrations, false)
        : { active:new Set<string>(), activated:0, failedPackages:[] };
      const definitions = shouldProject
        ? await this.projectPublishedDefinitions(this.groupPublishedPackages(rows.filter(row => !row.deleted_at)), false)
        : { active:new Set<string>(), activated:0, failedPackages:[], workflowsActivated:false };
      const packageFailures = shouldProject
        ? this.recordPendingScanPackageFailures(signature, [...runtime.failedPackages, ...definitions.failedPackages])
        : [...this.pendingScanPackageFailures.values()];
      const failures = [...packageFailures];
      if (packageFailures.length) console.warn('[UseCases] startup reconciliation has per-package retries:', this.failureMessage(packageFailures));
      if (definitions.workflowsActivated || this.scheduleRefreshOutstanding) {
        try {
          await this.refreshWorkflowSchedules();
          this.scheduleRefreshOutstanding = false;
        } catch (error) {
          this.scheduleRefreshOutstanding = true;
          failures.push('workflow schedules: ' + this.errorMessage(error));
        }
      }

      // Completion is gated on a failure-free pending projection: a failing package keeps the
      // one-time migration incomplete and the signature unset, so the next scan projects again.
      if (failures.length) throw new Error(this.failureMessage(failures));
      try {
        await this.migration.completePendingMigration(area.id, rows);
      } catch (error) {
        throw new Error(this.failureMessage(['migration: ' + this.errorMessage(error)]), { cause:error });
      }
      this.lastSignature = signature;
      await this.useCaseFilesState.recordScanSuccess();
      this.lastSignature = '';
      return;
    }

    const runtime = await this.projectPublishedRuntimePackages(rows, pendingRegistrations, false);
    const useCaseRows = rows.filter(row => row.path.startsWith(ROOT + '/') && !row.path.startsWith(ROOT + '/_legacy-import/'));
    const signature = 'completed|' + useCaseRows.map(row => row.id + ':' + (activePublishedVersion(row) ?? '-') + ':' + row.path + ':' + (row.deleted_at ? 'deleted' : 'live')).sort().join('|');
    if (signature === this.lastSignature && runtime.failedPackages.length === 0 && !this.scheduleRefreshOutstanding) {
      await this.useCaseFilesState.recordScanSuccess();
      return;
    }

    const activeRows = useCaseRows.filter(row => !row.deleted_at);
    const definitions = await this.projectPublishedDefinitions(this.groupPublishedPackages(activeRows), false);
    const failures = [...runtime.failedPackages, ...definitions.failedPackages];
    const active = new Set<string>([...runtime.active, ...definitions.active]);
    const revocation = await this.disableMissing(active);
    const activePackSlugs = new Set(await this.migrationRepository.listActiveMemoryPackSkills());
    for (const pack of await listPacks()) if (!activePackSlugs.has(String(pack.slug))) await uninstallPack(String(pack.slug));
    const { skillsRegistry } = await import('@pkg/agent/database/registry/SkillsRegistry');
    await skillsRegistry.invalidate();
    if (definitions.workflowsActivated || revocation.workflowWasRevoked || this.scheduleRefreshOutstanding) {
      try {
        await this.refreshWorkflowSchedules();
        this.scheduleRefreshOutstanding = false;
      } catch (error) {
        this.scheduleRefreshOutstanding = true;
        failures.push('workflow schedules: ' + this.errorMessage(error));
      }
    }

    failures.push(...revocation.failures);
    if (failures.length) throw new Error(this.failureMessage(failures));

    await this.useCaseFilesState.recordScanSuccess();
    this.lastSignature = signature;
    console.info('[UseCases] scan ok: ' + (runtime.activated + definitions.activated) + ' activated');
  }

  private async runSingleScan():Promise<void> {
    let enteredLock = false;
    let acquired: boolean | undefined;
    this.lastScanSkippedForLock = false;
    try {
      acquired = await this.useCaseFilesState.withMigrationScanLock(async() => {
        enteredLock = true;
        try {
          await this.scanLocked();
        } catch (error) {
          await this.useCaseFilesState.recordScanError(this.errorMessage(error)).catch(() => undefined);
          throw error;
        }
      });
      // Another scanner or package activation owns the lock: exit without changes. Startup
      // reconciliation reads this flag and retries on its own backoff instead of treating it as done.
      if (!acquired) this.lastScanSkippedForLock = true;
    } catch (error) {
      if (!enteredLock && acquired !== false) await this.useCaseFilesState.recordScanError(this.errorMessage(error)).catch(() => undefined);
      throw error;
    } finally {
      this.runtimeDraftSummary.endScan();
    }
  }

  private async runCoalescedScans():Promise<void> {
    let lastError: unknown;
    let hasError = false;
    do {
      this.rescanRequested = false;
      hasError = false;
      lastError = undefined;
      try {
        await this.runSingleScan();
      } catch (error) {
        hasError = true;
        lastError = error;
      }
    } while (this.rescanRequested);
    if (hasError) throw lastError;
  }

  /** True when the most recent scan exited because another projection held the scan lock. */
  get lastScanWasSkipped():boolean { return this.lastScanSkippedForLock; }

  async scan():Promise<void> {
    if (this.running && this.activeScan) {
      this.rescanRequested = true;
      return this.activeScan;
    }
    this.running = true;
    const scanPromise = (async() => {
      try {
        await this.runCoalescedScans();
      } finally {
        this.running = false;
        this.activeScan = null;
        this.rescanRequested = false;
      }
    })();
    this.activeScan = scanPromise;
    return scanPromise;
  }
}
