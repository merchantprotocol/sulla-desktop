// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import { isMap, isSeq, parseDocument, visit } from 'yaml';

import { FilesListingPager } from '../agent/files/FilesListingPager';
import type { SullaFilesClient } from './sullaFilesClient';

const WRITER = 'sulla-desktop-teams';
const ROOTS = ['agent.json', 'agent.yaml', 'agent.yml'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type ModelPin = { provider:string; model:string };
type Changes = { enabled?:boolean; canCall?:readonly string[]; model?:ModelPin };
export interface TeamsAgentDraftInput {
  /** Main-process indexed Files source, never an arbitrary renderer file reference. */
  source:{ slug:string; fileId:string; publishedVersionId:string };
  /** Exact Files head observed by the editor, which may itself be a draft. */
  expectedVersionId:string;
  /** Stable for retries of this one edit. */
  idempotencyKey:string;
  changes:Changes;
}
export type TeamsAgentDraftResult = { status:'draft'; fileId:string; versionId:string } | { status:'unchanged' };
type Failure = 'invalid-intent' | 'inactive-source' | 'stale-source' | 'version-conflict' | 'invalid-manifest' | 'files-unavailable';
export class TeamsAgentDraftError extends Error {
  constructor(readonly code:Failure, message:string) { super(message); this.name = 'TeamsAgentDraftError' }
}

type FileRow = {
  id:string; path:string; collection_id:string; mime:string; deleted_at?:string|null;
  current_version_id:string; published_version_id?:string|null; draft_version_id?:string|null;
  version?:{ id:string; parent_version_id:string; message:string; created_by_id:string; created_by_type:string; publication_status:string };
};
type Anchor = { collectionId:string; path:string; detail:FileRow };

class AgentManifestDraft {
  patch(anchor:string, slug:string, content:string, changes:Changes):string {
    const json = anchor.endsWith('.json');
    const doc = parseDocument(content, { ...(json ? { schema:'json' } : {}), intAsBigInt:true });
    if (doc.errors.length || !isMap(doc.contents)) this.fail();
    if (json) {
      try { JSON.parse(content) } catch { this.fail() }
    }
    const modern = json || doc.has('apiVersion');
    const spec = modern ? ['spec'] : [];
    const roster = modern ? ['spec', 'directory'] : [];
    const sourceSlug = modern ? doc.getIn(['metadata', 'slug']) : doc.get('slug');
    if (sourceSlug !== slug || (modern && (doc.get('kind') !== 'Agent' || !isMap(doc.get('spec', true))))) this.fail();
    if (typeof doc.getIn(modern ? ['spec', 'prompt'] : ['systemPrompt']) !== 'string') this.fail();

    let changed = false;
    if (changes.enabled !== undefined) {
      const key = [...spec, 'enabled'];
      // An omitted enabled flag means enabled for a Files-backed agent.
      if ((doc.hasIn(key) ? doc.getIn(key) : true) !== changes.enabled) {
        doc.setIn(key, changes.enabled);
        changed = true;
      }
    }
    if (changes.canCall !== undefined) {
      if (modern && doc.hasIn(roster) && !isMap(doc.getIn(roster, true))) this.fail();
      const key = [...roster, 'canCall'];
      const current = doc.getIn(key, true);
      const same = isSeq(current)
        ? current.items.length === changes.canCall.length && changes.canCall.every((value, i) => current.get(i) === value)
        : !doc.hasIn(key) && changes.canCall.length === 0;
      if (!same) {
        doc.setIn(key, [...changes.canCall]);
        changed = true;
      }
    }
    if (changes.model !== undefined) {
      const key = [...spec, 'modelChoice'];
      const model = changes.model;
      const competing = ['provider', 'model', 'models'];
      if (doc.getIn([...key, 'mode']) !== 'pin' || doc.getIn([...key, 'provider']) !== model.provider ||
          doc.getIn([...key, 'model']) !== model.model || competing.some(field => doc.hasIn([...spec, field]))) {
        const existing = doc.getIn(key, true);
        if (isMap(existing) && doc.getIn([...key, 'mode']) === 'pin') {
          doc.setIn([...key, 'provider'], model.provider);
          doc.setIn([...key, 'model'], model.model);
          doc.deleteIn([...key, 'effort']);
        } else {
          doc.setIn(key, { mode:'pin', provider:model.provider, model:model.model });
        }
        for (const field of competing) doc.deleteIn([...spec, field]);
        changed = true;
      }
    }
    if (!changed) return content;
    if (!json) {
      // A changed YAML anchor could silently affect a prompt or an extension
      // that references it. Reject that representation rather than rewrite it.
      visit(doc, { Alias:() => this.fail() });
      return doc.toString();
    }
    // Retain the original token for every untouched JSON number, including
    // integers or exponents outside JavaScript's representable range.
    const raw = (JSON as JSON & { rawJSON(text:string):unknown }).rawJSON;
    visit(doc, { Scalar:(_key, node) => {
      if (node.source && (typeof node.value === 'bigint' || typeof node.value === 'number')) node.value = raw(node.source);
    } });
    return JSON.stringify(doc.toJS(), null, 2) + '\n';
  }

  private fail():never {
    throw new TeamsAgentDraftError('invalid-manifest', 'Files does not contain the expected Teams agent manifest.');
  }
}

/** Writes only a draft through the authenticated Files API; never publishes or indexes. */
export class TeamsAgentDraftWriter {
  private readonly manifest = new AgentManifestDraft();

  constructor(
    private readonly files:Pick<SullaFilesClient, 'request'>,
    /** The existing watcher requestNativeFiles path, which also asserts the desktop-local credential. */
    private readonly requestLocal:(endpoint:string) => Promise<Response>,
  ) {}

  async write(input:TeamsAgentDraftInput):Promise<TeamsAgentDraftResult> {
    this.validate(input);
    const { source, expectedVersionId, changes } = input;
    const anchor = await this.resolve(input);
    const base = await this.preview(source.fileId, expectedVersionId);
    const content = this.manifest.patch(anchor.path, source.slug, base, changes);
    // Include the edit and base in the deterministic identity; never bind an existing
    // receipt to new bytes, even if a caller accidentally reuses a request key.
    const hash = createHash('sha256').update(JSON.stringify([
      input.idempotencyKey, anchor.collectionId, source.fileId, source.publishedVersionId, expectedVersionId, content,
    ])).digest('hex');
    const idempotencyKey = `teams:${ hash }`;
    const message = `Teams agent draft ${ hash }`;
    if (anchor.detail.current_version_id !== expectedVersionId) {
      return this.recover(anchor.detail, input, message, base, content);
    }
    if (base === content) return { status:'unchanged' };

    let receipt:Partial<{ fileId:string; versionId:string; collectionId:string; path:string }> | undefined;
    let response:Response | undefined;
    try {
      response = await this.request('/v1/agent-files', {
        method:'POST',
        body:JSON.stringify({ collectionId:anchor.collectionId, path:anchor.path, mime:anchor.detail.mime,
          fileId:source.fileId, expectedVersionId, idempotencyKey, message, content }),
        headers:{ 'content-type':'application/json' },
      }, true);
      if (response.ok) receipt = await response.json();
    } catch {
      // A lost response can follow a successful commit. Verify before claiming
      // failure or asking the caller to repeat the operation.
    }
    if (response && !response.ok && response.status !== 409 && response.status < 500) {
      throw new TeamsAgentDraftError('files-unavailable', `Files refused the Teams draft (${ response.status }).`);
    }
    const latest = await this.resolve(input);
    if (latest.detail.current_version_id === expectedVersionId && !receipt && response?.status !== 409) {
      throw new TeamsAgentDraftError('files-unavailable', 'Files did not confirm the draft. Retry the same edit.');
    }
    const verified = await this.recover(latest.detail, input, message, base, content);
    if (receipt && (receipt.fileId !== verified.fileId || receipt.versionId !== verified.versionId ||
        receipt.collectionId !== latest.collectionId || receipt.path !== latest.path)) {
      throw new TeamsAgentDraftError('files-unavailable', 'Files returned an inconsistent draft receipt.');
    }
    return verified;
  }

  private validate({ source, expectedVersionId, idempotencyKey, changes }:TeamsAgentDraftInput):void {
    const validSlug = (slug:string) => typeof slug === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/.test(slug);
    const validLabel = (value:string) => typeof value === 'string' && value.length <= 256 && value.trim() === value && value.length > 0;
    if (!source || !validSlug(source.slug) || !UUID.test(source.fileId) || !UUID.test(source.publishedVersionId) ||
        !UUID.test(expectedVersionId) || !validLabel(idempotencyKey) || !changes ||
        Object.keys(changes).some(key => !['enabled', 'canCall', 'model'].includes(key)) ||
        (changes.enabled !== undefined && typeof changes.enabled !== 'boolean') ||
        (changes.canCall !== undefined && (!Array.isArray(changes.canCall) ||
          (changes.canCall.includes('*') && changes.canCall.length !== 1) ||
          new Set(changes.canCall).size !== changes.canCall.length ||
          changes.canCall.some(slug => slug !== '*' && (!validSlug(slug) || slug === source.slug)))) ||
        (changes.model !== undefined && (!changes.model || !validLabel(changes.model.provider) || !validLabel(changes.model.model)))) {
      throw new TeamsAgentDraftError('invalid-intent', 'Invalid Teams draft edit.');
    }
  }

  private async resolve({ source }:TeamsAgentDraftInput):Promise<Anchor> {
    const areas = await (await this.read('/v1/local/system-areas')).json() as { id:string; systemArea:string }[];
    const collectionId = areas.find(area => area.systemArea === 'sulla')?.id;
    if (!collectionId) throw new TeamsAgentDraftError('inactive-source', 'The owner Files collection is unavailable.');
    const parent = `Use Cases/agents/${ source.slug }`;
    const published = new Map<string, FileRow>();
    for await (const page of FilesListingPager.pages<FileRow>(url => this.read(url), '/v1/files', { collectionId, path:parent })) {
      for (const row of page) {
        if (!row.deleted_at && row.published_version_id && ROOTS.some(name => row.path === `${ parent }/${ name }`)) {
          published.set(row.path, row);
        }
      }
    }
    const selected = ROOTS.map(name => published.get(`${ parent }/${ name }`)).find(Boolean);
    if (!selected) throw new TeamsAgentDraftError('inactive-source', 'The agent has no active Files manifest.');
    if (selected.id !== source.fileId) throw new TeamsAgentDraftError('stale-source', 'The published Files anchor has changed.');
    const endpoint = `/v1/files/${ encodeURIComponent(source.fileId) }`;
    const detail = await (await this.read(endpoint)).json() as FileRow;
    if (detail.id !== source.fileId || detail.collection_id !== collectionId || detail.path !== selected.path ||
        detail.deleted_at || !detail.published_version_id || !UUID.test(detail.current_version_id)) {
      throw new TeamsAgentDraftError('inactive-source', 'The indexed agent Files anchor is no longer active.');
    }
    if (detail.published_version_id !== source.publishedVersionId || selected.published_version_id !== source.publishedVersionId) {
      throw new TeamsAgentDraftError('stale-source', 'The agent publication changed. Reload Teams before editing.');
    }
    return { collectionId, path:detail.path, detail };
  }

  private async recover(detail:FileRow, input:TeamsAgentDraftInput, message:string, base:string, content:string):Promise<Extract<TeamsAgentDraftResult, { status:'draft' }>> {
    const v = detail.version;
    const versionId = detail.current_version_id;
    if (base !== content && detail.draft_version_id === versionId && v?.id === versionId &&
        v.publication_status === 'draft' && v.parent_version_id === input.expectedVersionId &&
        v.created_by_id === WRITER && v.created_by_type === 'agent' && v.message === message &&
        await this.preview(input.source.fileId, versionId) === content) {
      return { status:'draft', fileId:input.source.fileId, versionId };
    }
    throw new TeamsAgentDraftError('version-conflict', 'The Files draft changed. Reload before applying this edit.');
  }

  private async preview(fileId:string, versionId:string):Promise<string> {
    return (await this.read(`/v1/files/${ encodeURIComponent(fileId) }/preview?versionId=${ encodeURIComponent(versionId) }`, 'version-conflict')).text();
  }

  private async read(endpoint:string, missing:Failure = 'inactive-source'):Promise<Response> {
    const response = await this.request(endpoint);
    if (!response.ok) {
      throw new TeamsAgentDraftError(response.status === 404 ? missing : 'files-unavailable', `Files could not read the Teams draft source (${ response.status }).`);
    }
    return response;
  }

  private async request(endpoint:string, init:RequestInit = {}, write = false):Promise<Response> {
    try {
      if (endpoint === '/v1/local/system-areas') return await this.requestLocal(endpoint);
      return await this.files.request(endpoint, init, write ? { authority:{ kind:'agent', agentId:WRITER } } : undefined);
    } catch {
      throw new TeamsAgentDraftError('files-unavailable', 'Files could not confirm the Teams draft operation.');
    }
  }
}
