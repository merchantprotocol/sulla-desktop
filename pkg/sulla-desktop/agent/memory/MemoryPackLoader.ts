// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

import { postgresClient } from '../database/PostgresClient';
import { MemoryPackRegistryRepository, type MemoryPackRegistryRow } from '../database/repositories/MemoryPackRegistryRepository';
import type { MultiDomainObservationTransactionalDatabase } from '../database/repositories/MultiDomainObservationRepository';
import { SeededDomainObservationRepository } from '../database/repositories/SeededDomainObservationRepository';
import { resolveMemorySeedDir } from '../utils/sullaPaths';
import {
  MemoryPackDomainEntryBuilder,
  type MemoryPackDocument,
  type MemoryPackItem,
  type MemoryPackSubject,
  type ParsedMemoryPack,
} from './MemoryPackDomainEntries';

export type { MemoryPackDocument } from './MemoryPackDomainEntries';

export const MEMORY_SEED_WORKER = 'memory-seed';
/** Historical v7 version_ts base for pack rows; kept for compatibility, no longer written. */
export const PACK_VERSION_BASE = 1_000_000_000_000;
export const MEMORY_PACK_MAX_FILE_BYTES = 256 * 1024;
export const MEMORY_PACK_MAX_BYTES = 2 * 1024 * 1024;
export const MEMORY_PACK_MAX_FILES = 500;

export interface MemoryPackFile { name: string; content: string }
export interface MemoryPackValidationError { file: string; line: number; message: string; severity?: 'error' | 'warning' }
export interface MemoryPackResult { slug: string; version: number; hash: string; subjects: number; items: number; skills: number }

/** Parses and validates memory-pack files (manifest, subjects/*.md, skills/*.md). Pure: no database access. */
export class MemoryPackParser {
  normalize(name: string): string {
    return name.replace(/\\/g, '/').replace(/^\.\//, '');
  }

  /** `owner` is MEMORY_SEED_WORKER for the core seed, otherwise 'memory-pack:<slug>'. */
  parse(files: MemoryPackFile[], owner: string): ParsedMemoryPack {
    if (owner !== MEMORY_SEED_WORKER) this.validateEnvelope(files);
    const map = new Map(files.map(file => [this.normalize(file.name), file.content]));
    const manifestName = map.has('manifest.json') ? 'manifest.json' : 'memory/manifest.json';
    let version = 0;
    try {
      version = Number(JSON.parse(map.get(manifestName) || '{}').version) || 0;
    } catch (error) {
      throw new Error(`${ manifestName }:1: ${ error instanceof Error ? error.message : String(error) }`);
    }
    if (!Number.isInteger(version) || version < 1) throw new Error(`${ manifestName }:1: version must be a positive integer`);
    if (owner !== MEMORY_SEED_WORKER && version >= 1_000_000) throw new Error(`${ manifestName }:1: pack version must be at most 999999`);
    const prefix = manifestName.startsWith('memory/') ? 'memory/' : '';
    const subjects = [...map].filter(([name]) => name.startsWith(`${ prefix }subjects/`) && name.endsWith('.md')).sort().map(([name, source]): MemoryPackSubject => {
      const d = this.doc(source, name);
      const slug = String(d.front.slug || '').trim();
      if (!slug) throw new Error(`${ name }:2: subject has no slug`);
      const raw = [...this.bullets(this.section(d.body, 'Facts')), ...this.bullets(this.section(d.body, 'Rules'))];
      return { ...d, slug, overview: this.section(d.body, 'Overview'), items: raw.map(x => this.itemFor(owner, slug, x)) };
    });
    const skills = [...map].filter(([name]) => name.startsWith(`${ prefix }skills/`) && name.endsWith('.md')).sort().map(([name, source]) => {
      const d = this.doc(source, name);
      if (!String(d.front.slug || '').trim()) throw new Error(`${ name }:2: skill has no slug`);
      if (!d.front.label || !d.front.trigger_when) throw new Error(`${ name }:2: skill requires label and trigger_when`);
      return d;
    });
    if (!subjects.length && !skills.length) throw new Error(`${ prefix || '.' }:1: pack has no subjects or skills`);
    const hash = crypto.createHash('sha256').update([...map].sort(([a], [b]) => a.localeCompare(b)).map(([n, c]) => `${ n }\0${ c }`).join('\0')).digest('hex');
    return { version, subjects: this.parentFirst(subjects), skills, hash };
  }

  readDirectory(dir: string): MemoryPackFile[] {
    const out: MemoryPackFile[] = [];
    const walk = (root: string, rel = '') => {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        const r = this.normalize(path.join(rel, ent.name));
        const p = path.join(root, ent.name);
        if (ent.isDirectory()) walk(p, r);
        else if (ent.isFile()) out.push({ name: r, content: fs.readFileSync(p, 'utf8') });
      }
    };
    walk(dir);
    return out;
  }

  filesFromRecord(files: Record<string, unknown>): MemoryPackFile[] {
    return Object.entries(files).filter(([name]) => this.normalize(name).startsWith('memory/')).map(([name, value]) => {
      if (typeof value === 'string') return { name, content: value };
      const stored = value as { encoding?: string; content?: unknown };
      if (stored?.encoding !== 'base64' || typeof stored.content !== 'string') throw new Error(`${ name }:1: memory pack file must be UTF-8 text or base64 content`);
      return { name, content: Buffer.from(stored.content, 'base64').toString('utf8') };
    });
  }

  private validateEnvelope(files: MemoryPackFile[]): void {
    if (files.length > MEMORY_PACK_MAX_FILES) throw new Error(`memory:1: pack has ${ files.length } files; maximum is ${ MEMORY_PACK_MAX_FILES }`);
    let total = 0;
    for (const file of files) {
      const name = this.normalize(file.name);
      const segments = name.split('/');
      if (name.startsWith('/') || /^[A-Za-z]:\//.test(name) || segments.includes('..')) throw new Error(`${ file.name }:1: file name must be relative and cannot contain a .. segment`);
      const bytes = Buffer.byteLength(file.content, 'utf8');
      if (bytes > MEMORY_PACK_MAX_FILE_BYTES) throw new Error(`${ file.name }:1: file is ${ bytes } bytes; maximum is ${ MEMORY_PACK_MAX_FILE_BYTES } bytes`);
      total += bytes;
      if (total > MEMORY_PACK_MAX_BYTES) throw new Error(`${ file.name }:1: pack exceeds the ${ MEMORY_PACK_MAX_BYTES } byte total limit`);
    }
  }

  private doc(source: string, file: string): MemoryPackDocument {
    const match = source.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
    if (!match) throw new Error(`${ file }:1: missing YAML frontmatter`);
    try {
      return { front: parseYaml(match[1]) || {}, body: match[2].trim(), file };
    } catch (error) {
      const pos = (error as any)?.linePos?.[0];
      throw new Error(`${ file }:${ pos?.line || 1 }: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  private section(body: string, heading: string): string {
    return body.match(new RegExp(`(?:^|\\n)## ${ heading }\\s*\\n([\\s\\S]*?)(?=\\n## |$)`, 'i'))?.[1].trim() || '';
  }

  private bullets(markdown: string): string[] {
    return markdown.split('\n').map(line => line.match(/^\s*-\s+(.+?)\s*$/)?.[1]).filter((x): x is string => Boolean(x));
  }

  /** Item ids are the historical v7 ids ('seed:<subject>:<hash>', 'pack:<slug>:<subject>:<hash>'); do not change the hash input. */
  private itemFor(owner: string, subject: string, raw: string): MemoryPackItem {
    const tagged = raw.match(/^(DO|DON'T|LESSON|PREFER|DECIDED):\s*(.+)$/i);
    const ptypes: Record<string, string> = { DO: 'do', "DON'T": 'dont', LESSON: 'lesson', PREFER: 'preference', DECIDED: 'direction' };
    const ptype = tagged ? ptypes[tagged[1].toUpperCase()] : null;
    const content = tagged ? tagged[2] : raw;
    const whyAt = content.search(/\s+Why:\s*/i);
    const text = (whyAt < 0 ? content : content.slice(0, whyAt)).trim();
    const why = whyAt < 0 ? null : content.slice(whyAt).replace(/^\s*Why:\s*/i, '').trim();
    const hash = crypto.createHash('sha1').update(`${ ptype || '' }${ text }`).digest('hex').slice(0, 12);
    const prefix = owner === MEMORY_SEED_WORKER ? 'seed' : `pack:${ owner.slice('memory-pack:'.length) }`;
    return { id: `${ prefix }:${ subject }:${ hash }`, subject, kind: ptype ? 'policy' : 'conclusion', ptype, text, why };
  }

  private parentFirst(subjects: MemoryPackSubject[]): MemoryPackSubject[] {
    const pending = new Map(subjects.map(x => [x.slug, x]));
    const output: MemoryPackSubject[] = [];
    while (pending.size) {
      const ready = [...pending.values()].filter(x => !x.front.parent || x.front.parent === 'global' || !pending.has(String(x.front.parent)));
      if (!ready.length) throw new Error(`subjects:1: subject parent cycle: ${ [...pending.keys()].join(', ') }`);
      for (const x of ready) {
        output.push(x);
        pending.delete(x.slug);
      }
    }
    return output;
  }
}

/**
 * Installs the shipped core seed and marketplace memory packs into the eight-domain memory store, where
 * multi-domain recall reads them. subject_memory.packs stays the pack registry; no subject_memory memory rows
 * are written. Re-running an install is idempotent; changed text supersedes, removed items and uninstalled
 * packs are archived (see SeededDomainObservationRepository).
 */
export class MemoryPackLoader {
  constructor(
    private readonly parser: MemoryPackParser = new MemoryPackParser(),
    private readonly entries: MemoryPackDomainEntryBuilder = new MemoryPackDomainEntryBuilder(),
    private readonly domainStore: SeededDomainObservationRepository = new SeededDomainObservationRepository(),
    private readonly registry: MemoryPackRegistryRepository = new MemoryPackRegistryRepository(),
    private readonly database: MultiDomainObservationTransactionalDatabase = postgresClient,
    private readonly seedDir: () => string = resolveMemorySeedDir,
  ) {}

  validate(files: MemoryPackFile[], owner = 'memory-pack:validate'): MemoryPackValidationError[] {
    try {
      const pack = this.parser.parse(files, owner);
      if (owner === MEMORY_SEED_WORKER) return [];
      const core = this.parser.parse(this.parser.readDirectory(this.seedDir()), MEMORY_SEED_WORKER);
      const coreSubjects = new Set(core.subjects.map(subject => subject.slug));
      return pack.subjects.filter(subject => coreSubjects.has(subject.slug)).map(subject => ({
        file: subject.file, line: 2, message: `subject "${ subject.slug }" is part of the core seed's sulla root; pack content can override it while installed`, severity: 'warning' as const,
      }));
    } catch (error) {
      const m = String(error instanceof Error ? error.message : error).match(/^(.*?):(\d+):\s*(.*)$/);
      return [{ file: m?.[1] || 'memory', line: Number(m?.[2] || 1), message: m?.[3] || String(error), severity: 'error' }];
    }
  }

  readDirectory(dir: string): MemoryPackFile[] {
    return this.parser.readDirectory(dir);
  }

  filesFromRecord(files: Record<string, unknown>): MemoryPackFile[] {
    return this.parser.filesFromRecord(files);
  }

  async installForSkill(slug: string, frontmatter: Record<string, unknown> | null | undefined, files: Record<string, unknown>, source?: string): Promise<MemoryPackResult | null> {
    if (frontmatter?.memory_pack !== true) return null;
    return this.installFiles(slug, this.parser.filesFromRecord(files), source);
  }

  async installFiles(slug: string, files: MemoryPackFile[], source = `files:Use Cases/skills/${ slug }`): Promise<MemoryPackResult> {
    if (!this.validSlug(slug)) throw new Error('Invalid pack slug');
    const owner = this.owner(slug);
    const pack = this.parser.parse(files, owner);
    const namespace = this.namespace(slug);
    const entries = this.entries.build(pack, { namespace, label: `memory pack ${ slug } v${ pack.version }` });
    await this.database.transaction(async(client) => {
      await this.registry.lock(client);
      await this.registry.record(client, { slug, version: pack.version, source, hash: pack.hash });
      await this.domainStore.syncWith(client, {
        namespace, writtenBy: owner, entries, archiveReason: `memory pack ${ slug } v${ pack.version } no longer contains this item`,
      });
    });
    const items = pack.subjects.reduce((total, subject) => total + subject.items.length, 0);
    return { slug, version: pack.version, hash: pack.hash, subjects: pack.subjects.length, items, skills: pack.skills.length };
  }

  installDirectory(dir: string, slug = path.basename(path.resolve(dir))): Promise<MemoryPackResult> {
    return this.installFiles(slug, this.parser.readDirectory(dir), `path:${ path.resolve(dir) }`);
  }

  async sync(slug: string, files?: MemoryPackFile[]): Promise<MemoryPackResult> {
    if (files) return this.installFiles(slug, files);
    const source = await this.registry.sourceOf(slug);
    if (!source?.startsWith('path:')) throw new Error(`Pack ${ slug } must be synced from its published Files skill`);
    return this.installDirectory(source.slice(5), slug);
  }

  /** Removes the registry row and archives every domain observation the pack installed. True when it was installed. */
  async uninstall(slug: string): Promise<boolean> {
    if (!this.validSlug(slug)) return false;
    return this.database.transaction(async(client) => {
      await this.registry.lock(client);
      const removed = await this.registry.remove(client, slug);
      await this.domainStore.archiveNamespace(client, this.namespace(slug), this.owner(slug), `memory pack ${ slug } uninstalled`);
      return removed;
    });
  }

  list(): Promise<MemoryPackRegistryRow[]> {
    return this.registry.list();
  }

  /** Loads the built-in seed into the domain store, keeping the historical item ids as identities. */
  async installCoreSeed(dir: string): Promise<{ version: number; counts: Record<string, number> }> {
    const pack = this.parser.parse(this.parser.readDirectory(dir), MEMORY_SEED_WORKER);
    const entries = this.entries.build(pack, { namespace: 'seed:', label: `core memory seed v${ pack.version }` });
    const counts = await this.domainStore.sync({
      namespace: 'seed:', writtenBy: MEMORY_SEED_WORKER, entries, archiveReason: `core memory seed v${ pack.version } no longer contains this item`,
    });
    return { version: pack.version, counts: { entries: entries.length, ...counts } };
  }

  private validSlug(slug: string): boolean {
    return /^[a-z0-9][a-z0-9._-]*$/i.test(slug);
  }

  private owner(slug: string): string {
    return `memory-pack:${ slug }`;
  }

  private namespace(slug: string): string {
    return `pack:${ slug }:`;
  }
}

/** The app's loader. The functions below are the stable entry points main/, the marketplace and the tools import. */
export const memoryPackLoader = new MemoryPackLoader();

export function validateMemoryPackFiles(files: MemoryPackFile[], owner = 'memory-pack:validate'): MemoryPackValidationError[] {
  return memoryPackLoader.validate(files, owner);
}
export function readMemoryPackDirectory(dir: string): MemoryPackFile[] {
  return memoryPackLoader.readDirectory(dir);
}
export function memoryPackFilesFromRecord(files: Record<string, unknown>): MemoryPackFile[] {
  return memoryPackLoader.filesFromRecord(files);
}
export function installMemoryPackForSkill(slug: string, frontmatter: Record<string, unknown> | null | undefined, files: Record<string, unknown>, source?: string): Promise<MemoryPackResult | null> {
  return memoryPackLoader.installForSkill(slug, frontmatter, files, source);
}
export function installPackFiles(slug: string, files: MemoryPackFile[], source?: string): Promise<MemoryPackResult> {
  return memoryPackLoader.installFiles(slug, files, source);
}
export function installPack(dir: string, slug?: string): Promise<MemoryPackResult> {
  return memoryPackLoader.installDirectory(dir, slug);
}
export function syncPack(slug: string, files?: MemoryPackFile[]): Promise<MemoryPackResult> {
  return memoryPackLoader.sync(slug, files);
}
export function uninstallPack(slug: string): Promise<boolean> {
  return memoryPackLoader.uninstall(slug);
}
export function listPacks(): Promise<MemoryPackRegistryRow[]> {
  return memoryPackLoader.list();
}
/** Load the built-in seed through the same parser while preserving all historical ids. */
export function installCoreSeed(dir: string): Promise<{ version: number; counts: Record<string, number> }> {
  return memoryPackLoader.installCoreSeed(dir);
}
