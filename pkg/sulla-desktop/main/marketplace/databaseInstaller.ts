// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { readAgentPackage } from './agentPackageManifest';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import yaml from 'yaml';

import { isRetiredCodingManagerSlug } from '@pkg/agent/builtinAgents/index';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { InstalledFilesBundleRepository } from '@pkg/agent/database/repositories/InstalledFilesBundleRepository';
import { RedisUseCaseChangePublisherFactory } from '@pkg/agent/useCases/RedisUseCaseChangePublisherFactory';
import type { UseCaseChangePublisher } from '@pkg/agent/useCases/UseCaseChangeBus';
import type { UseCaseChange, UseCaseType } from '@pkg/agent/useCases/UseCaseSuggestionIndex';
import type { StoredFile } from '@pkg/agent/database/models/MarketplaceArtifactModel';
import { installMemoryPackForSkill, uninstallPack } from '@pkg/agent/memory/MemoryPackLoader';
import type { MarketplaceTemplateDetail } from '@pkg/main/marketplace/client';

import type { PoolClient } from 'pg';
import { IntegrationPackageLoader, integrationGrantStore, resolveTrustedPublisherKeysPath, setIntegrationGrant, trustedPublisherVerifier } from '@pkg/agent/integrations/packageLoader';
import type { IntegrationPackage, IntegrationSignatureVerifier } from '@pkg/agent/integrations/packageLoader';

import {
  FilesBundlePolicyConstants,
  type PackageFilesContentItem,
} from './filesBundleTypes';
import { getMarketplaceKeyedLockManager, KeyedLockManager } from './KeyedLockManager';
import {
  MarketplaceFilesInstallService,
  RollbackJournal,
  type PreparedFilesBundle,
  type StagedFilesBundleInstall,
} from './MarketplaceFilesInstallService';

export type InstallableKind = 'agent' | 'skill' | 'routine' | 'function' | 'integration' | 'recipe' | 'files';
export type DatabaseInstallableKind = Exclude<InstallableKind, 'files'>;

/** Marketplace bundles never publish Python bytecode or its cache directory. */
export class MarketplaceBundleFilePolicy {
  static isGeneratedCacheFile(filePath: string): boolean {
    return filePath.split('/').some(part => part === '__pycache__') || /\.py[co]$/.test(filePath);
  }
}

/**
 * Post-commit hints to the suggestion index. The publisher is injected (tests
 * pass their own); the default broadcasts on the app's Redis channel, which
 * the main-process index subscribes to (a fresh, unretained publisher per call). `announce` never throws, so a
 * committed install/uninstall is never reported as failed; the index's
 * fingerprint reconcile repairs a lost hint.
 */
class MarketplaceSuggestionChanges {
  constructor(private readonly publisher: UseCaseChangePublisher) {}

  announce(items: { kind: InstallableKind; slug: string }[], change: UseCaseChange): void {
    for (const item of items) {
      const type = this.typeFor(item.kind);
      if (!type) continue;
      // The install is already committed; a throwing publisher must never turn it into a failure.
      try { this.publisher.announce({ type, slug: item.slug, change }) } catch { /* reconcile repairs a lost hint */ }
    }
  }

  private typeFor(kind: InstallableKind): UseCaseType | undefined {
    if (kind === 'routine') return 'workflow';
    if (kind === 'integration' || kind === 'files') return undefined;
    return kind;
  }
}

export interface StandardPackageContent {
  kind:     DatabaseInstallableKind;
  slug:     string;
  version?: string;
  manifest: Record<string, any>;
}

export type PackageContent = StandardPackageContent | PackageFilesContentItem;

export interface PackageManifest {
  apiVersion:      'sulla/v1';
  kind:            'package';
  slug:            string;
  name:            string;
  title:           string;
  line?:           string;
  topic?:          string;
  keywords?:       string[];
  icon?:           string;
  app?:            'none' | 'dashboard' | 'app';
  where?:          'both' | 'desktop';
  version:         string;
  description_md?: string;
  contents:        PackageContent[];
}

export interface InstalledArtifactRow {
  templateId:  string;
  kind:        InstallableKind;
  slug:        string;
  name:        string;
  version:     string;
  installedAt: string;
  path:        string;
}

export interface PackageInstallResult {
  ok:        boolean;
  package:   { slug: string; version: string };
  installed: { kind: InstallableKind; slug: string }[];
  skipped:   { kind: InstallableKind; slug: string; reason: string }[];
  error?:    string;
}

export interface InstallPackageOptions {
  overwrite?:           boolean;
  update?:              boolean;
  zipBuffer?:           Buffer;
  filesInstallService?: MarketplaceFilesInstallService;
  lockManager?:         KeyedLockManager;
  postCommitHook?:      () => Promise<void>;
}

export interface UninstallPackageOptions {
  filesInstallService?: MarketplaceFilesInstallService;
  lockManager?:         KeyedLockManager;
  filesRepository?:     InstalledFilesBundleRepository;
}

interface PreviousPackageSnapshot {
  pkg: {
    slug:        string;
    template_id: string;
    version:     string;
    name:        string;
    title:       string;
    icon:        string;
    manifest:    Record<string, unknown>;
    installed_at?: string;
  };
  items: Array<{
    kind:                  InstallableKind;
    item_slug:             string;
    installed_template_id: string;
  }>;
}

const ALL_PACKAGE_ITEM_KINDS: readonly InstallableKind[] = [
  'agent', 'skill', 'routine', 'function', 'integration', 'recipe', 'files',
];

function jsonObject(value: unknown): Record<string, any> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {};
}

export function isPackageFilesContentItem(item: PackageContent): item is PackageFilesContentItem {
  return item.kind === 'files';
}

/** True if a raw package manifest contains at least one `kind: 'files'` content item. */
export function packageHasFilesItems(value: unknown): boolean {
  const manifest = jsonObject(value);
  if (!Array.isArray(manifest.contents)) return false;
  return manifest.contents.some((item: unknown) => jsonObject(item).kind === 'files');
}

const agentModelSlot = (tier: unknown, legacy: unknown): 'primary'|'secondary'|'subconscious' => {
  if (tier === 'primary' || tier === 'secondary' || tier === 'subconscious') return tier;
  const model = typeof legacy === 'string' ? legacy.toLowerCase() : '';
  if (/(haiku|mini|flash|nano|lite|luna|fast)/.test(model)) return 'subconscious';
  if (/(sonnet|sol|turbo|medium)/.test(model)) return 'secondary';
  return 'primary';
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.map(String).map(v => v.trim()).filter(Boolean) : [];
}

function safeSlug(value: unknown, field = 'slug'): string {
  const slug = String(value ?? '').trim();
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(slug)) throw new Error(`${ field } must be lowercase letters, numbers, dots, underscores, or dashes`);
  return slug;
}

function stableHash(value: unknown): string {
  const sort = (input: any): any => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === 'object') return Object.fromEntries(Object.keys(input).sort().map(key => [key, sort(input[key])]));
    return input;
  };
  return `sha256:${ createHash('sha256').update(JSON.stringify(sort(value))).digest('hex') }`;
}

function looksBinary(buffer: Buffer): boolean {
  return buffer.includes(0) || buffer.toString('utf8').includes('\uFFFD');
}

/** Losslessly read an extracted bundle. The extraction layer has already rejected links and traversal. */
export function readBundleFiles(root: string): Record<string, StoredFile> {
  const files: Record<string, StoredFile> = {};
  const walk = (directory: string, prefix = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const absolute = path.join(directory, entry.name);
      const relative = prefix ? `${ prefix }/${ entry.name }` : entry.name;
      if (entry.name === '.marketplace.json' || entry.name === '.git' || entry.name === 'node_modules' || MarketplaceBundleFilePolicy.isGeneratedCacheFile(relative)) continue;
      if (entry.isDirectory()) walk(absolute, relative);
      else if (entry.isFile()) {
        const data = fs.readFileSync(absolute);
        files[relative] = looksBinary(data) ? { encoding: 'base64', content: data.toString('base64') } : data.toString('utf8');
      }
    }
  };
  walk(root);
  return files;
}

function textFile(files: Record<string, StoredFile>, ...names: string[]): string | null {
  for (const name of names) {
    const value = files[name];
    if (typeof value === 'string') return value;
  }
  return null;
}

function embeddedFiles(manifest: Record<string, any>): Record<string, StoredFile> {
  const candidates = [manifest.files, manifest.bundle?.files, manifest.spec?.files];
  for (const value of candidates) {
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, StoredFile>;
  }
  return {};
}

function embeddedDefinition(content: StandardPackageContent): { manifest: Record<string, any>; files: Record<string, StoredFile> } {
  const envelope = jsonObject(content.manifest);
  const files = embeddedFiles(envelope);
  const direct = jsonObject(envelope.definition ?? envelope.manifest ?? envelope.specification);
  const manifest = Object.keys(direct).length ? direct : envelope;

  return { manifest, files };
}

function parseYamlFile(files: Record<string, StoredFile>, names: string[], label: string): Record<string, any> {
  const raw = textFile(files, ...names);
  if (!raw) throw new Error(`${ label } is missing ${ names.join(' or ') }`);
  const parsed = yaml.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${ label } manifest must be an object`);
  return parsed;
}

function integrationManifestName(files: Record<string, StoredFile>): string | null {
  if (typeof files['integration.yaml'] === 'string') return 'integration.yaml';
  return Object.keys(files).find(name => /^[^/]+\.v\d+-auth\.yaml$/.test(name) && typeof files[name] === 'string') ?? null;
}

function packageContentToArtifact(content: StandardPackageContent): { manifest: Record<string, any>; files: Record<string, StoredFile> } {
  const embedded = embeddedDefinition(content);
  if (Object.keys(embedded.files).length === 0) return embedded;
  switch (content.kind) {
  case 'skill':
    return { manifest: embedded.manifest, files: embedded.files };
  case 'routine':
    return { manifest: textFile(embedded.files, 'routine.yaml', 'workflow.yaml') ? parseYamlFile(embedded.files, ['routine.yaml', 'workflow.yaml'], content.slug) : embedded.manifest, files: embedded.files };
  case 'function':
    return { manifest: textFile(embedded.files, 'function.yaml') ? parseYamlFile(embedded.files, ['function.yaml'], content.slug) : embedded.manifest, files: embedded.files };
  case 'integration':
    return { manifest: integrationManifestName(embedded.files) ? parseYamlFile(embedded.files, [integrationManifestName(embedded.files)!], content.slug) : embedded.manifest, files: embedded.files };
  case 'recipe':
    return { manifest: textFile(embedded.files, 'installation.yaml', 'manifest.yaml') ? parseYamlFile(embedded.files, ['installation.yaml', 'manifest.yaml'], content.slug) : embedded.manifest, files: embedded.files };
  case 'agent':
    return { manifest: textFile(embedded.files, 'agent.json') ? JSON.parse(textFile(embedded.files, 'agent.json')!) : embedded.manifest, files: embedded.files };
  }
}

export function bundleToArtifact(kind: DatabaseInstallableKind, files: Record<string, StoredFile>, slug: string): { manifest: Record<string, any>; files: Record<string, StoredFile> } {
  switch (kind) {
  case 'skill': return { manifest: {}, files };
  case 'routine': return { manifest: parseYamlFile(files, ['routine.yaml', 'workflow.yaml'], slug), files };
  case 'function': return { manifest: parseYamlFile(files, ['function.yaml'], slug), files };
  case 'integration': {
    const manifestName = integrationManifestName(files);
    if (!manifestName) throw new Error(`${ slug } is missing integration.yaml or a versioned integration manifest`);
    return { manifest: parseYamlFile(files, [manifestName], slug), files };
  }
  case 'recipe': return { manifest: parseYamlFile(files, ['installation.yaml', 'manifest.yaml'], slug), files };
  case 'agent': {
    const source = Object.fromEntries(Object.entries(files).map(([name]) => [name, textFile(files, name) ?? '']));
    return { manifest: readAgentPackage(source, slug).manifest, files };
  }
  }
}

export function publisherKeysPath(): string {
  return resolveTrustedPublisherKeysPath();
}

export function isSignedIntegrationPackageManifest(manifest: Record<string, any>): boolean {
  return manifest.apiVersion === 'sulla/v1' && manifest.kind === 'integration' &&
    Object.hasOwn(manifest, 'integrity') && Object.hasOwn(manifest, 'signature');
}

function signedPackageFiles(artifact: { manifest: Record<string, any>; files: Record<string, StoredFile> }): Record<string, StoredFile> {
  const manifestName = integrationManifestName(artifact.files);
  if (!manifestName) return artifact.files;
  const files = { ...artifact.files };
  delete files[manifestName];
  return files;
}

function packageFileBuffers(files: Record<string, StoredFile>): Record<string, string | Buffer> {
  return Object.fromEntries(Object.entries(files).map(([name, value]) => [name,
    typeof value === 'string' ? value : value.encoding === 'base64' ? Buffer.from(value.content, 'base64') : value.content,
  ]));
}

/** Verify signed integration code, then persist the immutable package rather than an editable catalog definition. */
export async function installIntegrationPackage(
  detail: MarketplaceTemplateDetail,
  artifact: { manifest: Record<string, any>; files: Record<string, StoredFile> },
  verifier: IntegrationSignatureVerifier = trustedPublisherVerifier(publisherKeysPath()),
  database: Pick<typeof postgresClient, 'transaction'> = postgresClient,
  overwrite = false,
): Promise<{ installed: boolean; reason?: string }> {
  const manifest = artifact.manifest as IntegrationPackage['manifest'];
  const pkg: IntegrationPackage = {
    manifest,
    files: packageFileBuffers(signedPackageFiles(artifact)),
    integration: { id: manifest.id } as IntegrationPackage['integration'],
  };
  const loader = new IntegrationPackageLoader(integrationGrantStore, { request: async() => { throw new Error('Integration proxy is unavailable during install') } }, verifier);
  await loader.verifyPackage(pkg);
  if (manifest.id !== detail.slug) throw new Error(`Integration package id "${ manifest.id }" does not match marketplace slug "${ detail.slug }"`);
  const previousVersions: string[] = [];
  const result = await database.transaction(async(client) => {
    const existing = await client.query('SELECT 1 FROM integration_packages WHERE id=$1 AND version=$2', [manifest.id, manifest.version]);
    if (existing.rowCount && !overwrite) return { installed: false, reason: 'already installed' };
    if (overwrite) {
      const previous = await client.query('SELECT version FROM integration_packages WHERE id=$1 AND version<>$2', [manifest.id, manifest.version]);
      previousVersions.push(...previous.rows.map(row => String(row.version)));
    }
    await client.query(`INSERT INTO integration_packages (id,version,template_id,manifest,files)
      VALUES ($1,$2,$3,$4::jsonb,$5::jsonb)
      ON CONFLICT (id,version) DO UPDATE SET template_id=EXCLUDED.template_id,manifest=EXCLUDED.manifest,files=EXCLUDED.files,installed_at=now()`, [manifest.id, manifest.version, detail.id, JSON.stringify(manifest), JSON.stringify(signedPackageFiles(artifact))]);
    if (overwrite) await client.query('DELETE FROM integration_packages WHERE id=$1 AND version<>$2', [manifest.id, manifest.version]);
    return { installed: true };
  });
  for (const version of previousVersions) await setIntegrationGrant(manifest.id, version, [], false);
  return result;
}

export interface MarketplaceArtifactState {
  exists: boolean;
  /** Legacy install guard: true when this row is not marketplace-owned or carries user/system edits. */
  userEdited: boolean;
  /** Content-level edit flag used when deciding whether a DB-only version can be safely replaced. */
  contentEdited: boolean;
  sourceKind?: string;
  systemOwned: boolean;
}

async function artifactExists(client: PoolClient, kind: DatabaseInstallableKind, slug: string): Promise<MarketplaceArtifactState> {
  const table = kind === 'routine' ? 'workflows' : kind === 'skill' ? 'skill_definitions' : kind === 'agent' ? 'agent_definitions' : `${ kind }_definitions`;
  const contentEdited = kind === 'skill'
    ? '(source_hash IS NOT NULL AND content_hash IS DISTINCT FROM source_hash)'
    : 'COALESCE(user_edited,FALSE)';
  const systemOwned = kind === 'routine' ? 'COALESCE(system,FALSE)' : kind === 'agent' ? 'COALESCE(is_builtin,FALSE)' : 'FALSE';
  const row = await client.query(`SELECT source_kind, ${ contentEdited } AS content_edited, ${ systemOwned } AS system_owned FROM ${ table } WHERE ${ kind === 'routine' ? 'id' : 'slug' } = $1`, [slug]);
  const exists = (row.rowCount ?? 0) > 0;
  const current = row.rows[0];
  const sourceKind = typeof current?.source_kind === 'string' ? current.source_kind : undefined;
  const edited = current?.content_edited === true;
  const protectedSystemRow = current?.system_owned === true;
  return {
    exists,
    // Keep the pre-Files installer behavior for database-only installs.
    userEdited: exists && (sourceKind !== 'marketplace' || edited || protectedSystemRow),
    contentEdited: edited,
    sourceKind,
    systemOwned: protectedSystemRow,
  };
}

/** Reads the legacy runtime row before a Files install when no Files primary already owns the item. */
export class MarketplaceArtifactStateReader {
  constructor(private readonly database: Pick<typeof postgresClient, 'transaction'> = postgresClient) {}

  read(kind: DatabaseInstallableKind, slug: string): Promise<MarketplaceArtifactState> {
    return this.database.transaction(client => artifactExists(client, kind, slug));
  }
}

async function installArtifact(
  client: PoolClient,
  input: { kind: DatabaseInstallableKind; slug: string; version: string; manifest: Record<string, any>; files: Record<string, StoredFile>; templateId: string; author?: string | null },
  overwrite: boolean,
): Promise<{ installed: boolean; reason?: string }> {
  const slug = safeSlug(input.slug);
  if (input.kind === 'agent' && isRetiredCodingManagerSlug(slug)) {
    const reason = 'retired Coding Manager agents are not installable';
    console.info(`Skipping marketplace agent "${ slug }": ${ reason }.`);
    return { installed: false, reason };
  }
  const current = await artifactExists(client, input.kind, slug);
  if (current.exists && (!overwrite || current.userEdited)) {
    return { installed: false, reason: current.userEdited ? 'existing item was created or edited by the user' : 'already installed' };
  }

  const manifest = jsonObject(input.manifest);
  const name = String(manifest.name ?? manifest.title ?? manifest.metadata?.title ?? slug);
  const description = String(manifest.description ?? manifest.metadata?.description ?? '');
  const author = input.author ?? manifest.metadata?.author ?? null;

  switch (input.kind) {
  case 'function': {
    const spec = jsonObject(manifest.spec);
    const runtime = String(spec.runtime ?? manifest.runtime ?? '');
    if (!['python', 'node', 'shell', 'agent'].includes(runtime)) throw new Error(`function ${ slug } has invalid runtime "${ runtime }"`);
    if (!String(spec.entrypoint ?? manifest.entrypoint ?? '').trim()) throw new Error(`function ${ slug } is missing spec.entrypoint`);
    await client.query(`INSERT INTO function_definitions
      (slug,name,description,manifest,runtime,files,source_kind,version,user_edited,marketplace_template_id,marketplace_author)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,'marketplace',$7,false,$8,$9)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,manifest=EXCLUDED.manifest,runtime=EXCLUDED.runtime,files=EXCLUDED.files,version=EXCLUDED.version,user_edited=false,marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_author=EXCLUDED.marketplace_author,updated_at=now()`,
    [slug, name, description, JSON.stringify(manifest), runtime, JSON.stringify(input.files), input.version, input.templateId, author]);
    break;
  }
  case 'integration':
    if (!String(manifest.id ?? slug).trim()) throw new Error(`integration ${ slug } is missing id`);
    manifest.id = slug;
    await client.query(`INSERT INTO integration_definitions
      (slug,name,description,manifest,files,source_kind,version,user_edited,marketplace_template_id,marketplace_author)
      VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,'marketplace',$6,false,$7,$8)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,manifest=EXCLUDED.manifest,files=EXCLUDED.files,version=EXCLUDED.version,user_edited=false,marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_author=EXCLUDED.marketplace_author,updated_at=now()`,
    [slug, name, description, JSON.stringify(manifest), JSON.stringify(input.files), input.version, input.templateId, author]);
    break;
  case 'recipe': {
    const composeName = String(manifest.compose?.composeFile ?? manifest.composeFile ?? 'docker-compose.yml');
    const compose = textFile(input.files, composeName, 'docker-compose.yml', 'compose.yaml', 'compose.yml');
    if (!compose) throw new Error(`recipe ${ slug } is missing its compose file`);
    await client.query(`INSERT INTO recipe_definitions
      (slug,name,description,manifest,compose,files,source_kind,version,user_edited,marketplace_template_id,marketplace_author)
      VALUES ($1,$2,$3,$4::jsonb,$5,$6::jsonb,'marketplace',$7,false,$8,$9)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,manifest=EXCLUDED.manifest,compose=EXCLUDED.compose,files=EXCLUDED.files,version=EXCLUDED.version,user_edited=false,marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_author=EXCLUDED.marketplace_author,updated_at=now()`,
    [slug, name, description, JSON.stringify(manifest), compose, JSON.stringify(input.files), input.version, input.templateId, author]);
    break;
  }
  case 'routine':
    if (!Array.isArray(manifest.nodes) || !Array.isArray(manifest.edges)) throw new Error(`routine ${ slug } must contain nodes and edges arrays`);
    manifest.id = slug;
    await client.query(`INSERT INTO workflows
      (id,name,description,version,status,definition,enabled,source_kind,user_edited,marketplace_template_id,marketplace_author)
      VALUES ($1,$2,$3,$4,'production',$5::jsonb,true,'marketplace',false,$6,$7)
      ON CONFLICT (id) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,version=EXCLUDED.version,status='production',definition=EXCLUDED.definition,enabled=true,source_kind='marketplace',user_edited=false,marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_author=EXCLUDED.marketplace_author,updated_at=now()`,
    [slug, name, description, input.version, JSON.stringify(manifest), input.templateId, author]);
    break;
  case 'skill': {
    const { hashSkillContent, parseSkillMarkdown } = await import('@pkg/agent/services/SkillDefinitionService');
    const skillText = textFile(input.files, 'SKILL.md') ?? (typeof manifest.content === 'string' ? manifest.content : null);
    if (!skillText) throw new Error(`skill ${ slug } is missing SKILL.md content`);
    const extraFiles = { ...input.files };
    delete extraFiles['SKILL.md'];
    const parsed = parseSkillMarkdown(skillText, slug, extraFiles);
    if (!parsed) throw new Error(`skill ${ slug } has an invalid SKILL.md`);
    if (parsed.slug !== slug) throw new Error(`skill manifest slug "${ parsed.slug }" does not match "${ slug }"`);
    const contentHash = hashSkillContent(parsed.content);
    await client.query(`INSERT INTO skill_definitions
      (id,slug,title,description,tags,triggers,body,frontmatter,frontmatter_text,files,version,source_kind,source_hash,content_hash,enabled,deleted_at,marketplace_template_id,marketplace_slug,marketplace_version,marketplace_author)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9,$10::jsonb,$11,'marketplace',$12,$12,true,NULL,$13,$2,$11,$14)
      ON CONFLICT (slug) DO UPDATE SET title=EXCLUDED.title,description=EXCLUDED.description,tags=EXCLUDED.tags,triggers=EXCLUDED.triggers,body=EXCLUDED.body,frontmatter=EXCLUDED.frontmatter,frontmatter_text=EXCLUDED.frontmatter_text,files=EXCLUDED.files,version=EXCLUDED.version,source_kind='marketplace',source_hash=EXCLUDED.source_hash,content_hash=EXCLUDED.content_hash,enabled=true,deleted_at=NULL,marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_slug=EXCLUDED.marketplace_slug,marketplace_version=EXCLUDED.marketplace_version,marketplace_author=EXCLUDED.marketplace_author,updated_at=now()`,
    [`skill-${ randomUUID() }`, slug, parsed.content.title, parsed.content.description, parsed.content.tags, parsed.content.triggers, parsed.content.body, JSON.stringify(parsed.content.frontmatter), parsed.content.frontmatter_text, JSON.stringify(parsed.content.files), input.version || parsed.content.version, contentHash, input.templateId, author]);
    break;
  }
  case 'agent': {
    const metadata = jsonObject(manifest.metadata);
    const spec = jsonObject(manifest.spec);
    if (!metadata.slug || !metadata.title || typeof spec.prompt !== 'string') throw new Error(`agent ${ slug } has an invalid sulla/v3 manifest`);
    if (String(metadata.slug) !== slug) throw new Error(`agent manifest slug "${ metadata.slug }" does not match "${ slug }"`);
    const directory = jsonObject(spec.directory);
    await client.query(`INSERT INTO agent_definitions
      (id,slug,name,description,system_prompt,soul_content,allowed_tools,skill_refs,routine_refs,model_priority,version,status,enabled,config,prompt_content,goals_content,prompt_files,provider,model,model_slot,source_kind,marketplace_template_id,marketplace_slug,marketplace_version,marketplace_author,when_to_call,when_not_to_call,send,returns,cost_tier,can_call,front_door,agent_awareness,user_edited)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'[]'::jsonb,$10,'production',true,$11::jsonb,$5,$12,$13::jsonb,$14,NULL,$15,'marketplace',$16,$2,$10,$17,$18,$19,$20,$21,$22,$23,$24,$25,false)
      ON CONFLICT (slug) DO UPDATE SET name=EXCLUDED.name,description=EXCLUDED.description,system_prompt=EXCLUDED.system_prompt,soul_content=EXCLUDED.soul_content,allowed_tools=EXCLUDED.allowed_tools,skill_refs=EXCLUDED.skill_refs,version=EXCLUDED.version,status='production',enabled=true,config=EXCLUDED.config,prompt_content=EXCLUDED.prompt_content,goals_content=EXCLUDED.goals_content,prompt_files=EXCLUDED.prompt_files,provider=EXCLUDED.provider,model=NULL,model_slot=EXCLUDED.model_slot,source_kind='marketplace',marketplace_template_id=EXCLUDED.marketplace_template_id,marketplace_slug=EXCLUDED.marketplace_slug,marketplace_version=EXCLUDED.marketplace_version,marketplace_author=EXCLUDED.marketplace_author,when_to_call=EXCLUDED.when_to_call,when_not_to_call=EXCLUDED.when_not_to_call,send=EXCLUDED.send,returns=EXCLUDED.returns,cost_tier=EXCLUDED.cost_tier,can_call=EXCLUDED.can_call,front_door=EXCLUDED.front_door,agent_awareness=EXCLUDED.agent_awareness,user_edited=false,updated_at=now()`,
    [`agent-${ randomUUID() }`, slug, metadata.title, metadata.description ?? '', spec.prompt, spec.soul ?? '', stringArray(spec.tools), stringArray(spec.skills), stringArray(spec.routines), input.version, JSON.stringify(spec.config ?? {}), spec.goals ?? '', JSON.stringify(spec.promptFiles ?? {}), spec.provider ?? null, agentModelSlot(spec.modelSlot, spec.model), input.templateId, author, directory.whenToCall ?? '', directory.whenNotToCall ?? '', directory.send ?? '', directory.returns ?? '', directory.costTier ?? null, stringArray(directory.canCall), typeof directory.frontDoor === 'boolean' ? directory.frontDoor : null, typeof spec.agentAwareness === 'boolean' ? spec.agentAwareness : true]);
    break;
  }
  }
  return { installed: true };
}

async function installMarketplaceMemoryPack(slug:string, files:Record<string,StoredFile>, source:string):Promise<boolean> {
  const { parseSkillMarkdown } = await import('@pkg/agent/services/SkillDefinitionService');
  const skillText=textFile(files,'SKILL.md');
  if(!skillText)return false;
  const parsed=parseSkillMarkdown(skillText,slug,Object.fromEntries(Object.entries(files).filter(([name])=>name!=='SKILL.md')));
  if(!parsed)throw new Error(`skill ${slug} has an invalid SKILL.md`);
  const installed=await installMemoryPackForSkill(slug,parsed.content.frontmatter,files,source);
  if(!installed)await uninstallPack(slug);
  return Boolean(installed);
}

export async function installStandaloneArtifact(
  detail: MarketplaceTemplateDetail,
  artifact: { manifest: Record<string, any>; files: Record<string, StoredFile> },
  overwrite = false,
  database: Pick<typeof postgresClient, 'transaction'> = postgresClient,
  useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create(),
): Promise<{ installed: boolean; reason?: string }> {
  const changes = new MarketplaceSuggestionChanges(useCaseChanges);
  if (detail.kind === 'package') throw new Error('Packages must be installed with installPackageManifest');
  if (detail.kind === 'files') throw new Error('Files bundles must be installed with MarketplaceFilesInstallService');
  if (detail.kind === 'integration' && isSignedIntegrationPackageManifest(artifact.manifest)) {
    return installIntegrationPackage(detail, artifact, trustedPublisherVerifier(publisherKeysPath()), database, overwrite);
  }
  const result = await database.transaction(client => installArtifact(client, {
    kind:       detail.kind as DatabaseInstallableKind,
    slug:       detail.slug,
    version:    detail.version,
    manifest:   artifact.manifest,
    files:      artifact.files,
    templateId: detail.id,
    author:     detail.author_display,
  }, overwrite));
  if (result.installed && detail.kind === 'skill') {
    try {
      await installMarketplaceMemoryPack(detail.slug, artifact.files, `marketplace:${ detail.id }`);
    } catch (error) {
      await uninstallPack(detail.slug).catch(() => false);
      await database.transaction(client => client.query(`DELETE FROM skill_definitions WHERE slug=$1 AND source_kind='marketplace' AND marketplace_template_id=$2`, [detail.slug, detail.id]));
      changes.announce([{ kind: 'skill', slug: detail.slug }], 'deleted');
      throw new Error(`Marketplace skill ${ detail.slug } was removed because its memory pack failed to install: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }
  if (result.installed) await refreshRuntimeCatalogs([detail.kind as InstallableKind]);
  // After the memory-pack step: a rolled-back skill must never be announced as installed.
  if (result.installed) changes.announce([{ kind: detail.kind as InstallableKind, slug: detail.slug }], overwrite ? 'updated' : 'installed');
  return result;
}

export async function refreshRuntimeCatalogs(
  kinds: InstallableKind[],
  options: { skipSkillRegistryInvalidation?: boolean } = {},
): Promise<void> {
  try {
    if (kinds.includes('skill') && !options.skipSkillRegistryInvalidation) {
      const { skillsRegistry } = await import('@pkg/agent/database/registry/SkillsRegistry');
      await skillsRegistry.invalidate();
    }
    if (kinds.includes('integration')) {
      const { refreshIntegrationCatalog } = await import('@pkg/agent/integrations/catalog');
      await refreshIntegrationCatalog();
    }
    if (kinds.includes('function') || kinds.includes('skill') || kinds.includes('routine') || kinds.includes('recipe')) {
      const { reloadExtensionHooks } = await import('@pkg/agent/extensions/ExtensionLoader');
      await reloadExtensionHooks();
    }
  } catch (error) {
    // The database transaction is already committed. A process that has not
    // started its registries yet must not turn a successful install into an
    // error response; startup refreshes both catalogs from Postgres.
    console.warn('Installed definitions were persisted, but live catalog refresh failed:', error);
  }
}

export function validatePackageManifest(value: unknown): PackageManifest {
  const manifest = jsonObject(value) as Partial<PackageManifest>;
  if (manifest.apiVersion !== 'sulla/v1' || manifest.kind !== 'package') throw new Error('Package manifest must be apiVersion sulla/v1 and kind package');
  safeSlug(manifest.slug, 'package slug');
  if (!manifest.name || !manifest.title || !manifest.version) throw new Error('Package manifest requires slug, name, title, and version');
  if (!Array.isArray(manifest.contents) || manifest.contents.length === 0) throw new Error('Package manifest contents must be a non-empty array');
  for (const [index, item] of manifest.contents.entries()) {
    if (!item || !ALL_PACKAGE_ITEM_KINDS.includes(item.kind)) throw new Error(`Package item ${ index } has an invalid kind`);
    safeSlug(item.slug, `package item ${ index } slug`);
    if (!item.manifest || typeof item.manifest !== 'object' || Array.isArray(item.manifest)) throw new Error(`Package item ${ index } manifest must be an object`);
    if (item.kind === 'files') {
      const filesItem = item as PackageFilesContentItem;
      if (!FilesBundlePolicyConstants.isValidSlug(filesItem.slug)) {
        throw new Error(`Package files item ${ index } slug "${ filesItem.slug }" is invalid`);
      }
      const targetPath = filesItem.targetPath ?? filesItem.filesSummary?.targetPath;
      if (!targetPath || !FilesBundlePolicyConstants.isValidTargetPath(targetPath)) {
        throw new Error(`Package files item ${ index } has invalid targetPath "${ String(targetPath ?? '') }"`);
      }
      if (filesItem.bundleMode !== 'zip' && filesItem.bundleMode !== 'inline') {
        throw new Error(`Package files item ${ index } must declare bundleMode "zip" or "inline"`);
      }
    }
  }
  return manifest as PackageManifest;
}

async function removePackageItem(client: PoolClient, kind: InstallableKind, slug: string, templateId: string, packageSlug?: string): Promise<boolean> {
  if (kind === 'files') {
    const result = await client.query(
      'DELETE FROM installed_files_bundles WHERE slug = $1 AND ($2::text IS NULL OR package_slug = $2) RETURNING slug',
      [slug, packageSlug ?? null],
    );
    return (result.rowCount ?? 0) > 0;
  }
  const statements: Record<DatabaseInstallableKind, string> = {
    function:    `DELETE FROM function_definitions WHERE slug=$1 AND source_kind='marketplace' AND user_edited=false AND marketplace_template_id=$2 RETURNING slug`,
    integration: `DELETE FROM integration_definitions WHERE slug=$1 AND source_kind='marketplace' AND user_edited=false AND marketplace_template_id=$2 RETURNING slug`,
    recipe:      `DELETE FROM recipe_definitions WHERE slug=$1 AND source_kind='marketplace' AND user_edited=false AND marketplace_template_id=$2 RETURNING slug`,
    routine:     `DELETE FROM workflows WHERE id=$1 AND source_kind='marketplace' AND user_edited=false AND marketplace_template_id=$2 RETURNING id`,
    agent:       `DELETE FROM agent_definitions WHERE slug=$1 AND source_kind='marketplace' AND user_edited=false AND marketplace_template_id=$2 RETURNING slug`,
    skill:       `DELETE FROM skill_definitions WHERE slug=$1 AND source_kind='marketplace' AND marketplace_template_id=$2 AND (source_hash IS NULL OR content_hash IS NOT DISTINCT FROM source_hash) RETURNING slug`,
  };
  const result = await client.query(statements[kind], [slug, templateId]);
  return (result.rowCount ?? 0) > 0;
}

async function restorePackageSnapshotInTx(
  client: PoolClient,
  snapshot: PreviousPackageSnapshot,
): Promise<void> {
  const { pkg, items } = snapshot;
  await client.query(`
    INSERT INTO installed_packages (slug, template_id, version, name, title, icon, manifest)
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
    ON CONFLICT (slug) DO UPDATE SET
      template_id = EXCLUDED.template_id,
      version     = EXCLUDED.version,
      name        = EXCLUDED.name,
      title       = EXCLUDED.title,
      icon        = EXCLUDED.icon,
      manifest    = EXCLUDED.manifest
  `, [pkg.slug, pkg.template_id, pkg.version, pkg.name, pkg.title, pkg.icon, JSON.stringify(pkg.manifest)]);

  await client.query('DELETE FROM installed_package_items WHERE package_slug = $1', [pkg.slug]);
  for (const item of items) {
    await client.query(
      `INSERT INTO installed_package_items (package_slug, kind, item_slug, installed_template_id)
       VALUES ($1, $2, $3, $4)`,
      [pkg.slug, item.kind, item.item_slug, item.installed_template_id],
    );
  }
}

/**
 * Installs or updates a package in a coordinated two-phase saga:
 * - Phase 0/1: validates & writes any embedded `files` items to Sulla Files with
 *   a shared `RollbackJournal`.
 * - Phase 2: single Postgres transaction upserting `installed_packages` (in-place
 *   UPDATE on same slug), `installed_package_items` (including `'files'`),
 *   `installed_files_bundles` + `installed_files_bundle_entries`, and all companion
 *   agent/skill/routine/function/integration/recipe rows.
 * - Phase 3: keeps `RollbackJournal` alive through grant revocation, memory pack
 *   installs, and post-commit hooks; compensates both Sulla Files and Postgres on
 *   any failure (MF-6, MF-7, MF-8, CD-6).
 */
export async function installPackageManifest(
  templateId: string,
  value: unknown,
  author?: string | null,
  database: Pick<typeof postgresClient, 'transaction'> = postgresClient,
  useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create(),
  options: InstallPackageOptions = {},
): Promise<PackageInstallResult> {
  const changes = new MarketplaceSuggestionChanges(useCaseChanges);
  const manifest = validatePackageManifest(value);

  const filesItems = manifest.contents.filter(isPackageFilesContentItem);
  const nonFilesItems = manifest.contents.filter(
    (item): item is StandardPackageContent => !isPackageFilesContentItem(item),
  );

  const filesService = filesItems.length > 0
    ? (options.filesInstallService ?? new MarketplaceFilesInstallService({ database }))
    : null;
  const lockManager = options.lockManager ?? getMarketplaceKeyedLockManager();

  // Validate embedded files items in memory BEFORE acquiring locks or mutating anything.
  const preparedFiles: PreparedFilesBundle[] = filesService
    ? await filesService.preparePackageFilesItems(manifest.version, filesItems, options.zipBuffer)
    : [];

  const lockKeys = KeyedLockManager.buildLockKeys(
    [manifest.slug, ...preparedFiles.map(b => b.slug)],
    preparedFiles.map(b => b.targetPath),
  );

  return lockManager.withLocks(lockKeys, async () => {
    const journal = new RollbackJournal();

    // Phase 0 + Phase 1 for embedded Files items (runs before Postgres transaction)
    let filesPhase1: { authorityId: string; collectionId: string; staged: StagedFilesBundleInstall[] } | null = null;
    if (filesService && preparedFiles.length > 0) {
      filesPhase1 = await filesService.executePackagePhase0And1(
        manifest.slug,
        templateId,
        author ?? null,
        preparedFiles,
        options.overwrite === true,
        journal,
      );
    }

    // Phase 2: Single Postgres Transaction
    let txResult: {
      installed:               PackageInstallResult['installed'];
      skipped:                 PackageInstallResult['skipped'];
      isUpdate:                boolean;
      previousPackageSnapshot: PreviousPackageSnapshot | null;
    };

    try {
      txResult = await database.transaction(async (client) => {
        const duplicate = await client.query(
          'SELECT slug, template_id, version, name, title, icon, manifest, installed_at FROM installed_packages WHERE slug = $1 OR template_id = $2',
          [manifest.slug, templateId],
        );

        let isUpdate = false;
        let previousPackageSnapshot: PreviousPackageSnapshot | null = null;

        if (duplicate.rowCount && duplicate.rows[0]) {
          const existingRow = duplicate.rows[0];
          const existingSlug = String(existingRow.slug ?? '');
          if (existingSlug && existingSlug !== manifest.slug) {
            throw new Error(`Template "${ templateId }" is already installed under package "${ existingSlug }"`);
          }
          isUpdate = true;
          const prevItemsRes = await client.query(
            'SELECT kind, item_slug, installed_template_id FROM installed_package_items WHERE package_slug = $1',
            [manifest.slug],
          );
          previousPackageSnapshot = {
            pkg: {
              slug:         String(existingRow.slug),
              template_id:  String(existingRow.template_id),
              version:      String(existingRow.version),
              name:         String(existingRow.name),
              title:        String(existingRow.title),
              icon:         String(existingRow.icon ?? ''),
              manifest:     jsonObject(existingRow.manifest),
              installed_at: existingRow.installed_at instanceof Date
                ? existingRow.installed_at.toISOString()
                : typeof existingRow.installed_at === 'string'
                  ? existingRow.installed_at
                  : undefined,
            },
            items: (prevItemsRes.rows ?? []).map((row: any) => ({
              kind:                  row.kind as InstallableKind,
              item_slug:             String(row.item_slug),
              installed_template_id: String(row.installed_template_id),
            })),
          };
        }

        const installed: PackageInstallResult['installed'] = [];
        const skipped: PackageInstallResult['skipped'] = [];
        const preserveActive = isUpdate && previousPackageSnapshot?.pkg.manifest?.active === true;

        for (const content of nonFilesItems) {
          const artifact = packageContentToArtifact(content);
          const outcome = await installArtifact(client, {
            kind:     content.kind,
            slug:     content.slug,
            version:  content.version ?? manifest.version,
            manifest: artifact.manifest,
            files:    artifact.files,
            templateId,
            author,
          }, isUpdate || options.overwrite === true);
          if (!outcome.installed) {
            skipped.push({ kind: content.kind, slug: content.slug, reason: outcome.reason ?? 'already present' });
            continue;
          }
          installed.push({ kind: content.kind, slug: content.slug });
          if (!preserveActive) {
            const disableStatements: Partial<Record<DatabaseInstallableKind, string>> = {
              agent:    `UPDATE agent_definitions SET enabled=false WHERE slug=$1 AND source_kind='marketplace'`,
              skill:    `UPDATE skill_definitions SET enabled=false WHERE slug=$1 AND source_kind='marketplace'`,
              routine:  `UPDATE workflows SET enabled=false WHERE id=$1 AND source_kind='marketplace'`,
              function: `UPDATE function_definitions SET enabled=false WHERE slug=$1 AND source_kind='marketplace'`,
              recipe:   `UPDATE recipe_definitions SET enabled=false WHERE slug=$1 AND source_kind='marketplace'`,
            };
            const disable = disableStatements[content.kind];
            if (disable) await client.query(disable, [content.slug]);
          }
        }

        if (filesPhase1) {
          for (const staged of filesPhase1.staged) {
            installed.push({ kind: 'files', slug: staged.prepared.slug });
          }
        }

        const installedManifest = { ...manifest, active: preserveActive };
        await client.query(`
          INSERT INTO installed_packages (slug, template_id, version, name, title, icon, manifest)
          VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
          ON CONFLICT (slug) DO UPDATE SET
            template_id = EXCLUDED.template_id,
            version     = EXCLUDED.version,
            name        = EXCLUDED.name,
            title       = EXCLUDED.title,
            icon        = EXCLUDED.icon,
            manifest    = EXCLUDED.manifest
        `, [manifest.slug, templateId, manifest.version, manifest.name, manifest.title, manifest.icon ?? '', JSON.stringify(installedManifest)]);

        if (isUpdate) {
          await client.query('DELETE FROM installed_package_items WHERE package_slug = $1', [manifest.slug]);
        }

        for (const item of installed) {
          await client.query(
            `INSERT INTO installed_package_items (package_slug, kind, item_slug, installed_template_id)
             VALUES ($1, $2, $3, $4)`,
            [manifest.slug, item.kind, item.slug, templateId],
          );
        }

        if (filesService && filesPhase1) {
          await filesService.persistStagedBundlesInTransaction(filesPhase1.staged, client);
        }

        return { installed, skipped, isUpdate, previousPackageSnapshot };
      });
    } catch (error) {
      if (filesService && filesPhase1) {
        await filesService.rollbackFiles(journal, filesPhase1.authorityId);
      }
      throw error;
    }

    // Phase 3: Post-commit (grants, memory packs, optional hook) — RollbackJournal stays alive!
    const installedMemoryPacks: string[] = [];
    try {
      if (filesService && filesPhase1) {
        filesService.applyPostCommitGrants(filesPhase1.staged);
      }

      for (const item of txResult.installed.filter(entry => entry.kind === 'skill')) {
        const content = nonFilesItems.find(candidate => candidate.kind === 'skill' && candidate.slug === item.slug);
        if (content) {
          const artifact = packageContentToArtifact(content);
          const didInstall = await installMarketplaceMemoryPack(item.slug, artifact.files, `marketplace:${ templateId }`);
          if (didInstall) installedMemoryPacks.push(item.slug);
        }
      }

      if (options.postCommitHook) {
        await options.postCommitHook();
      }
    } catch (error) {
      // Compensate memory packs installed in this Phase 3 attempt
      for (const packSlug of installedMemoryPacks) {
        await uninstallPack(packSlug).catch(() => false);
      }

      if (txResult.isUpdate && txResult.previousPackageSnapshot) {
        // In-place update Phase 3 failure: rollback Sulla Files to v1 + restore prior Postgres rows!
        const snapshot = txResult.previousPackageSnapshot;
        if (filesService && filesPhase1) {
          await filesService.rollbackFiles(journal, filesPhase1.authorityId);
        }
        await database.transaction(async (client) => {
          await restorePackageSnapshotInTx(client, snapshot);
          if (filesService && filesPhase1) {
            const repo = new InstalledFilesBundleRepository();
            for (const staged of filesPhase1.staged) {
              if (staged.isUpdate && staged.previousSnapshot) {
                await repo.restoreSnapshot(staged.previousSnapshot, client);
              } else {
                await repo.deleteBySlug(staged.prepared.slug, client);
              }
            }
          }
        }).catch((restoreErr) => {
          console.error(`[marketplace] Phase 3 update DB restore failed for package "${ manifest.slug }":`, restoreErr);
        });
      } else {
        // Fresh install Phase 3 failure: rollback Sulla Files (including newly created seedOnly, never pre-existing/409-raced seedOnly) + delete Postgres rows!
        if (filesService && filesPhase1) {
          await filesService.rollbackFiles(journal, filesPhase1.authorityId);
        }
        await database.transaction(async (client) => {
          for (const item of txResult.installed) {
            await removePackageItem(client, item.kind, item.slug, templateId, manifest.slug);
          }
          await client.query('DELETE FROM installed_packages WHERE slug = $1', [manifest.slug]);
        }).catch((cleanupErr) => {
          console.error(`[marketplace] Phase 3 fresh DB cleanup failed for package "${ manifest.slug }":`, cleanupErr);
        });
      }

      throw new Error(`Marketplace package ${ manifest.slug } was removed because a post-commit step failed: ${ error instanceof Error ? error.message : String(error) }`);
    }

    await refreshRuntimeCatalogs(txResult.installed.map(item => item.kind));
    changes.announce(txResult.installed, txResult.isUpdate ? 'updated' : 'installed');

    return {
      ok:        true,
      package:   { slug: manifest.slug, version: manifest.version },
      installed: txResult.installed,
      skipped:   txResult.skipped,
    };
  });
}

export interface InstalledPackageSummary {
  slug: string; templateId?: string; version: string; name: string; title: string; icon: string; installedAt: string;
  manifest: PackageManifest; active: boolean; items: { kind: InstallableKind; slug: string }[];
}

export async function listInstalledPackages(): Promise<InstalledPackageSummary[]> {
  const rows = await postgresClient.query(`SELECT p.*, COALESCE(jsonb_agg(jsonb_build_object('kind', i.kind, 'slug', i.item_slug) ORDER BY i.kind, i.item_slug) FILTER (WHERE i.item_slug IS NOT NULL), '[]'::jsonb) AS items
    FROM installed_packages p LEFT JOIN installed_package_items i ON i.package_slug = p.slug
    GROUP BY p.slug ORDER BY p.installed_at DESC`);
  return rows.map((row: any) => ({
    slug:        row.slug,
    templateId:  row.template_id != null ? String(row.template_id) : undefined,
    version:     row.version,
    name:        row.name,
    title:       row.title,
    icon:        row.icon,
    installedAt: row.installed_at instanceof Date ? row.installed_at.toISOString() : String(row.installed_at),
    manifest:    row.manifest,
    active:      row.manifest?.active !== false,
    items:       (row.items ?? []).map((item: any) => ({ kind: item.kind, slug: item.slug })),
  }));
}

export async function uninstallPackage(
  slug: string,
  removeData = false,
  useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create(),
  options: UninstallPackageOptions = {},
): Promise<{ ok: true; removed: { kind: InstallableKind; slug: string }[] }> {
  const changes = new MarketplaceSuggestionChanges(useCaseChanges);
  const lockManager = options.lockManager ?? getMarketplaceKeyedLockManager();
  const filesRepo = options.filesRepository ?? new InstalledFilesBundleRepository();

  const preBundles = await filesRepo.listByPackageSlug(slug).catch(() => []);
  const lockKeys = KeyedLockManager.buildLockKeys(
    [slug, ...preBundles.map(b => b.slug)],
    preBundles.map(b => b.targetPath),
  );

  return lockManager.withLocks(lockKeys, async () => {
    const recipeItems = await postgresClient.query(`SELECT i.item_slug
      FROM installed_package_items i
      JOIN installed_packages p ON p.slug=i.package_slug
      JOIN recipe_definitions r ON r.slug=i.item_slug AND r.marketplace_template_id=p.template_id
      WHERE i.package_slug=$1 AND i.kind='recipe'`, [slug]);
    if (recipeItems.length > 0) {
      const { stopStoredRecipe } = await import('@pkg/main/sullaRecipeDockerEvents');
      for (const item of recipeItems) await stopStoredRecipe(String(item.item_slug), removeData);
    }

    const memoryPackSkills = await postgresClient.query<{slug:string}>(`SELECT s.slug FROM installed_package_items i JOIN installed_packages p ON p.slug=i.package_slug JOIN skill_definitions s ON s.slug=i.item_slug AND s.marketplace_template_id=p.template_id WHERE i.package_slug=$1 AND i.kind='skill' AND s.frontmatter->>'memory_pack'='true'`, [slug]);

    const bundles = await filesRepo.listByPackageSlug(slug).catch(() => []);
    if (bundles.length > 0) {
      const filesService = options.filesInstallService ?? new MarketplaceFilesInstallService();
      await filesService.uninstallPackageBundles(slug, removeData);
    }

    const result = await postgresClient.transaction(async(client) => {
      const pkg = await client.query('SELECT template_id FROM installed_packages WHERE slug=$1 FOR UPDATE', [slug]);
      if (!pkg.rowCount) {
        const integrationPackages = await client.query('DELETE FROM integration_packages WHERE id=$1 RETURNING version', [slug]);
        if (!integrationPackages.rowCount) throw new Error(`Package "${ slug }" is not installed`);
        return { ok: true as const, removed: [{ kind: 'integration' as const, slug }], revokedVersions: integrationPackages.rows.map(row => String(row.version)) };
      }
      const templateId = String(pkg.rows[0].template_id);
      const items = await client.query('SELECT kind,item_slug FROM installed_package_items WHERE package_slug=$1 ORDER BY installed_at DESC', [slug]);
      const removed: { kind: InstallableKind; slug: string }[] = [];
      for (const item of items.rows) {
        if (await removePackageItem(client, item.kind as InstallableKind, item.item_slug, templateId, slug)) {
          removed.push({ kind: item.kind, slug: item.item_slug });
        }
      }
      await client.query('DELETE FROM installed_packages WHERE slug=$1', [slug]);
      return { ok: true as const, removed, revokedVersions: [] as string[] };
    });

    const removedSkills = new Set(result.removed.filter(item => item.kind === 'skill').map(item => item.slug));
    for (const pack of memoryPackSkills) if (removedSkills.has(String(pack.slug))) await uninstallPack(String(pack.slug));
    for (const version of result.revokedVersions) await setIntegrationGrant(slug, version, [], false);
    await refreshRuntimeCatalogs(result.removed.map(item => item.kind));
    changes.announce(result.removed, 'deleted');
    return { ok: result.ok, removed: result.removed };
  });
}

export async function setPackageActive(slug: string, active: boolean, useCaseChanges: UseCaseChangePublisher = new RedisUseCaseChangePublisherFactory().create()): Promise<{ ok: true; active: boolean; recipes: string[] }> {
  const changes = new MarketplaceSuggestionChanges(useCaseChanges);
  const rows = await postgresClient.query(`SELECT i.kind,i.item_slug
    FROM installed_package_items i JOIN installed_packages p ON p.slug=i.package_slug
    WHERE i.package_slug=$1 ORDER BY i.kind,i.item_slug`, [slug]);
  if (!rows.length) throw new Error(`Package "${ slug }" is not installed`);
  const recipeSlugs = rows.filter((row: any) => row.kind === 'recipe').map((row: any) => String(row.item_slug));
  const started: string[] = [];
  let stopRecipeFn: ((recipeSlug: string) => Promise<unknown>) | null = null;
  try {
    if (recipeSlugs.length > 0) {
      const { startStoredRecipe, stopStoredRecipe } = await import('@pkg/main/sullaRecipeDockerEvents');
      stopRecipeFn = stopStoredRecipe;
      for (const recipeSlug of recipeSlugs) {
        if (active) {
          await startStoredRecipe(recipeSlug);
          started.push(recipeSlug);
        } else {
          await stopStoredRecipe(recipeSlug);
        }
      }
    }
    await postgresClient.transaction(async(client) => {
      // kind === 'files' is intentionally a clean no-op here (Files Apps are governed by FilesAppGrantStore).
      const statements: Partial<Record<InstallableKind, string>> = {
        agent:    `UPDATE agent_definitions SET enabled=$2,updated_at=now() WHERE slug=$1 AND source_kind='marketplace'`,
        skill:    `UPDATE skill_definitions SET enabled=$2,updated_at=now() WHERE slug=$1 AND source_kind='marketplace'`,
        routine:  `UPDATE workflows SET enabled=$2,updated_at=now() WHERE id=$1 AND source_kind='marketplace'`,
        function: `UPDATE function_definitions SET enabled=$2,updated_at=now() WHERE slug=$1 AND source_kind='marketplace'`,
        recipe:   `UPDATE recipe_definitions SET enabled=$2,updated_at=now() WHERE slug=$1 AND source_kind='marketplace'`,
      };
      for (const row of rows) {
        const statement = statements[row.kind as InstallableKind];
        if (statement) await client.query(statement, [row.item_slug, active]);
      }
      await client.query(`UPDATE installed_packages SET manifest=jsonb_set(manifest,'{active}',$2::jsonb,true) WHERE slug=$1`, [slug, JSON.stringify(active)]);
    });
  } catch (error) {
    if (active && stopRecipeFn) await Promise.allSettled(started.map(recipeSlug => stopRecipeFn!(recipeSlug)));
    throw error;
  }
  await refreshRuntimeCatalogs(rows.map((row: any) => row.kind as InstallableKind));
  changes.announce(rows.map((row:any) => ({ kind: row.kind as InstallableKind, slug: String(row.item_slug) })), active ? 'installed' : 'deleted');
  return { ok: true, active, recipes: recipeSlugs };
}

export async function listInstalledArtifacts(): Promise<InstalledArtifactRow[]> {
  const rows = await postgresClient.query(`
    SELECT marketplace_template_id AS template_id, 'function' AS kind, slug, name, COALESCE(version,'1.0.0') AS version, updated_at, 'function_definitions' AS storage FROM function_definitions WHERE source_kind='marketplace'
    UNION ALL SELECT marketplace_template_id, 'integration', slug, name, COALESCE(version,'1.0.0'), updated_at, 'integration_definitions' FROM integration_definitions WHERE source_kind='marketplace'
    UNION ALL SELECT template_id, 'integration', id, name, version, installed_at AS updated_at, 'integration_packages' FROM (
      SELECT DISTINCT ON (id) template_id,id,COALESCE(manifest->>'name',manifest->>'title',id) AS name,version,installed_at
      FROM integration_packages ORDER BY id,installed_at DESC
    ) packages
    UNION ALL SELECT marketplace_template_id, 'recipe', slug, name, COALESCE(version,'1.0.0'), updated_at, 'recipe_definitions' FROM recipe_definitions WHERE source_kind='marketplace'
    UNION ALL SELECT marketplace_template_id, 'routine', id, name, COALESCE(version,'1.0.0'), updated_at, 'workflows' FROM workflows WHERE source_kind='marketplace'
    UNION ALL SELECT marketplace_template_id, 'skill', slug, title, COALESCE(marketplace_version,version,'1.0.0'), updated_at, 'skill_definitions' FROM skill_definitions WHERE source_kind='marketplace' AND deleted_at IS NULL
    UNION ALL SELECT marketplace_template_id, 'agent', slug, name, COALESCE(marketplace_version,version,'1.0.0'), updated_at, 'agent_definitions' FROM agent_definitions WHERE source_kind='marketplace' AND status <> 'archive'
    UNION ALL SELECT template_id, 'files', slug, name, version, updated_at, target_path FROM installed_files_bundles
  `);
  return rows.filter((row: any) => row.template_id).map((row: any) => ({
    templateId:  row.template_id,
    kind:        row.kind,
    slug:        row.slug,
    name:        row.name,
    version:     row.version,
    installedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    path:        row.kind === 'files' ? String(row.storage) : `database:${ row.storage }/${ row.slug }`,
  }));
}
