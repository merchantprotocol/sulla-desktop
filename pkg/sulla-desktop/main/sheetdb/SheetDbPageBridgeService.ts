// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import { FilesChangeFeed, type FilesChangeFeedSummary } from '../sullaFilesChangeFeed';
import { FilesPreviewTokenRegistry } from '../FilesPreviewTokenRegistry';
import { isAgentWindowSenderForChannel } from '@pkg/window/agentWindowTrust';
import { SheetDbPageSdkSource } from '../../pages/files/sheet-pages/SheetDbPageSdkSource';
import { SheetDbPageGrantResolver, type ResolvedSheetDbPageGrant } from './SheetDbPageGrantResolver';
import { SheetDbValueCodec } from '../../shared/spreadsheet/database/SheetDbValueCodec';

import type { IpcMainInvokeEvent, Protocol, WebContents } from 'electron';
import type { SullaFilesIpcApi, SullaFilesIpcRegistrar } from '../SullaFilesIpcSupport';
import type { SheetDbActor, SheetDbFilter, SheetDbOperation, SheetDbPageGrant, SheetDbRow } from '../../shared/spreadsheet/database/SheetDatabaseContracts';

interface PageBridgeOpenInput { previewToken?:unknown }
interface PageBridgeRequestInput { bridgeToken?:unknown; operation?:unknown; payload?:unknown }
interface PageBridgeCloseInput { bridgeToken?:unknown }
interface PageBridgeSession {
  bridgeToken:string;
  previewToken:string;
  sender:WebContents;
  senderId:number;
  collectionId:string;
  pageFileId:string;
  subscriptions:Set<string>;
}
interface PageSubscription {
  id:string;
  bridgeToken:string;
  sender:WebContents;
  collectionId:string;
  pageFileId:string;
  workbookFileId:string;
  workbookPath:string;
  filters:SheetDbFilter[];
  columnIds:string[];
}
interface WorkbookFeed { collectionId:string; filePath:string; feed:FilesChangeFeed; subscriptionIds:Set<string> }
interface RequestWindow { startedAt:number; count:number; writes:number }

/** Main-process grant authority and workbook-backed operations for one sandboxed HTML page. */
export class SheetDbPageBridgeService {
  static readonly MAX_REQUEST_BYTES = 64 * 1024;
  static readonly MAX_ROWS = 1_000;
  static readonly REQUESTS_PER_MINUTE = 120;
  static readonly WRITES_PER_MINUTE = 30;

  private readonly sessions = new Map<string, PageBridgeSession>();
  private readonly currentSessionBySenderPreview = new Map<string, string>();
  private readonly subscriptions = new Map<string, PageSubscription>();
  private readonly workbookFeeds = new Map<string, WorkbookFeed>();
  private readonly requestWindows = new Map<string, RequestWindow>();
  private readonly watchedSenders = new Set<number>();
  private readonly sdk = new SheetDbPageSdkSource();
  private readonly valueCodec = new SheetDbValueCodec();

  constructor(
    private readonly api:SullaFilesIpcApi,
    private readonly previewTokens:FilesPreviewTokenRegistry,
    private readonly grants:SheetDbPageGrantResolver,
    private readonly now:() => number = () => Date.now(),
  ) {}

  register(ipc:SullaFilesIpcRegistrar):void {
    ipc.handle('sheetdb:page:open', (event, input:PageBridgeOpenInput) => this.open(event, input));
    ipc.handle('sheetdb:page:request', (event, input:PageBridgeRequestInput) => this.request(event, input));
    ipc.handle('sheetdb:page:close', (event, input:PageBridgeCloseInput) => this.close(event, input));
  }

  initialize(protocol:Protocol):void {
    if (protocol.isProtocolHandled('sulla-sheet')) return;
    protocol.handle('sulla-sheet', request => {
      let url:URL;
      try { url = new URL(request.url) }
      catch { return new Response(null, { status:404 }) }
      if (request.method !== 'GET' || url.hostname !== 'sdk.js' || (url.pathname !== '/' && url.pathname !== '/sdk.js')) {
        return new Response(null, { status:404, headers:{ 'cache-control':'no-store', 'x-content-type-options':'nosniff' } });
      }
      return new Response(this.sdk.source(), { status:200, headers:{
        'content-type':'text/javascript; charset=utf-8',
        'cache-control':'no-store',
        'x-content-type-options':'nosniff',
        'content-security-policy':"default-src 'none'; script-src 'none'; object-src 'none'; base-uri 'none'",
      } });
    });
  }

  dispose():void {
    for (const source of this.workbookFeeds.values()) source.feed.stop();
    this.workbookFeeds.clear();
    this.subscriptions.clear();
    this.sessions.clear();
    this.currentSessionBySenderPreview.clear();
    this.requestWindows.clear();
  }

  private async open(event:IpcMainInvokeEvent, input:PageBridgeOpenInput):Promise<{bridgeToken:string}> {
    this.requireTrustedHost(event, 'sheetdb:page:open');
    const previewToken = this.requiredToken(input?.previewToken, 'preview token');
    const binding = this.previewTokens.resolve(previewToken);
    if (!binding?.rootFileId) throw new Error('The Files preview token is no longer valid. Reload the page.');
    await this.grants.resolve(binding.collectionId, binding.rootFileId);

    const key = `${ event.sender.id }:${ previewToken }`;
    const oldToken = this.currentSessionBySenderPreview.get(key);
    if (oldToken) this.removeSession(oldToken);
    const bridgeToken = randomUUID();
    const session:PageBridgeSession = {
      bridgeToken,
      previewToken,
      sender:event.sender,
      senderId:event.sender.id,
      collectionId:binding.collectionId,
      pageFileId:binding.rootFileId,
      subscriptions:new Set(),
    };
    this.sessions.set(bridgeToken, session);
    this.currentSessionBySenderPreview.set(key, bridgeToken);
    if (!this.watchedSenders.has(event.sender.id)) {
      this.watchedSenders.add(event.sender.id);
      event.sender.once('destroyed', () => this.removeSender(event.sender.id));
    }
    return { bridgeToken };
  }

  private async request(event:IpcMainInvokeEvent, input:PageBridgeRequestInput):Promise<unknown> {
    this.requireTrustedHost(event, 'sheetdb:page:request');
    const bridgeToken = this.requiredToken(input?.bridgeToken, 'bridge token');
    const session = this.requireSession(event.sender, bridgeToken);
    const operation = this.operation(input.operation);
    const payload = this.plainRecord(input.payload ?? {}, 'request payload');
    this.enforceRequestSize(payload);
    this.consumeRate(bridgeToken, operation === 'addRow' || operation === 'updateRow');
    this.requirePreviewToken(session);
    const resolved = await this.grants.resolve(session.collectionId, session.pageFileId);
    if (!resolved.grant.pageFileId || resolved.grant.pageFileId !== session.pageFileId) throw new Error('This page grant is no longer valid.');
    if (!resolved.database.isTable(resolved.grant.sheetId)) throw new Error('The granted sheet is no longer a database table.');

    if (operation === 'rows') return this.rows(resolved, payload);
    if (operation === 'row') return this.row(resolved, payload);
    if (operation === 'subscribe') return this.subscribe(session, resolved);
    if (operation === 'unsubscribe') return this.unsubscribe(session, payload);
    if (operation === 'addRow') return this.addRow(resolved, payload);
    if (operation === 'updateRow') return this.updateRow(resolved, payload);
    throw new Error('Unsupported sheet page operation.');
  }

  private close(event:IpcMainInvokeEvent, input:PageBridgeCloseInput):{closed:boolean} {
    this.requireTrustedHost(event, 'sheetdb:page:close');
    const token = this.requiredToken(input?.bridgeToken, 'bridge token');
    const session = this.sessions.get(token);
    if (!session || session.senderId !== event.sender.id) return { closed:false };
    this.removeSession(token);
    return { closed:true };
  }

  private rows(resolved:ResolvedSheetDbPageGrant, input:Record<string, unknown>):SheetDbRow[] {
    const options = this.readOptions(resolved.grant, input);
    const result = resolved.database.listRows(resolved.grant.sheetId, {
      columnIds:options.columnIds,
      filters:options.filters,
      limit:SheetDbPageBridgeService.MAX_ROWS,
    });
    // The database projects in schema order. Keep the bridge's public row shape in
    // the page's requested order so generated table cells stay under their headers.
    // Project again here as defense in depth: only these keys may leave the bridge.
    const rows = result.map(row => ({
      ...row,
      values:Object.fromEntries(options.columnIds
        .filter(columnId => Object.hasOwn(row.values, columnId))
        .map(columnId => [columnId, row.values[columnId]])),
    }));
    this.enforceRowPayloads(rows);
    return rows;
  }

  private row(resolved:ResolvedSheetDbPageGrant, input:Record<string, unknown>):SheetDbRow | null {
    const rowId = typeof input.rowId === 'string' ? input.rowId.trim() : '';
    if (!rowId || rowId.length > 200) throw new Error('rowId is invalid.');
    return this.grantedRow(resolved, rowId);
  }

  private async subscribe(session:PageBridgeSession, resolved:ResolvedSheetDbPageGrant):Promise<{subscriptionId:string;rows:SheetDbRow[]}> {
    if (session.subscriptions.size >= 10) throw new Error('This page already has the maximum number of live subscriptions.');
    const id = randomUUID();
    const subscription:PageSubscription = {
      id,
      bridgeToken:session.bridgeToken,
      sender:session.sender,
      collectionId:session.collectionId,
      pageFileId:session.pageFileId,
      workbookFileId:resolved.workbookFileId,
      workbookPath:resolved.workbookPath,
      filters:[...(resolved.grant.filters ?? [])],
      columnIds:[...resolved.grant.columnIds],
    };
    this.subscriptions.set(id, subscription);
    session.subscriptions.add(id);
    this.ensureFeed(subscription);
    const rows = this.rows(resolved, {});
    return { subscriptionId:id, rows };
  }

  private unsubscribe(session:PageBridgeSession, input:Record<string, unknown>):{unsubscribed:boolean} {
    const id = typeof input.subscriptionId === 'string' ? input.subscriptionId : '';
    const subscription = this.subscriptions.get(id);
    if (!subscription || subscription.bridgeToken !== session.bridgeToken) return { unsubscribed:false };
    this.removeSubscription(id);
    return { unsubscribed:true };
  }

  private async addRow(resolved:ResolvedSheetDbPageGrant, input:Record<string, unknown>):Promise<{rowId:string;versionId:string}> {
    const grant = resolved.grant;
    if (grant.access !== 'read-add' && grant.access !== 'read-write') throw new Error('This page is read-only.');
    const requestId = typeof input.requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.requestId) ? input.requestId : '';
    if (!requestId) throw new Error('addRow requires a valid idempotency requestId.');
    const values = this.grantedValues(input.values, grant);
    const operation:SheetDbOperation = { op:'add-row', sheetId:grant.sheetId, values, requestId };
    const actor = this.actor(grant);
    const results = resolved.database.apply([operation], actor);
    const result = results[0];
    if (!result?.ok || !result.rowId) throw new Error(!result?.ok ? result.reason : 'Files could not create the row.');
    if (!this.grantedRow(resolved, result.rowId)) throw new Error('The new row does not match this page grant’s filters.');
    const versionId = await this.save(resolved, actor);
    await this.refreshWorkbook(resolved.workbookFileId);
    return { rowId:result.rowId, versionId };
  }

  private async updateRow(resolved:ResolvedSheetDbPageGrant, input:Record<string, unknown>):Promise<{rowId:string;versionId:string}> {
    const grant = resolved.grant;
    if (grant.access !== 'read-write') throw new Error('This page cannot update rows.');
    const rowId = typeof input.rowId === 'string' ? input.rowId.trim() : '';
    if (!rowId || !this.grantedRow(resolved, rowId)) throw new Error('The row is not available within this page grant.');
    const values = this.grantedValues(input.values, grant);
    const actor = this.actor(grant);
    const results = resolved.database.apply([{ op:'update-row', sheetId:grant.sheetId, rowId, values }], actor);
    const result = results[0];
    if (!result?.ok) throw new Error(!result ? 'Files could not update the row.' : result.reason);
    const versionId = await this.save(resolved, actor);
    await this.refreshWorkbook(resolved.workbookFileId);
    return { rowId, versionId };
  }

  private async save(resolved:ResolvedSheetDbPageGrant, _actor:SheetDbActor):Promise<string> {
    const saved = resolved.document.save();
    if (!saved.ok) throw new Error(`The sheet database refused the page write: ${ saved.blocked.map(issue => issue.reason).join('; ') }`);
    if (saved.unchanged) return resolved.workbookVersionId;
    const query = new URLSearchParams({
      collectionId:resolved.collectionId,
      path:resolved.workbookPath,
      baseVersionId:resolved.workbookVersionId,
      message:'Connected page updated sheet database',
    });
    const response = await this.api.client.request(`/v1/files/upload?${ query }`, {
      method:'PUT',
      headers:{ 'content-type':resolved.workbookMime, 'x-sulla-expected-bytes':String(saved.bytes.byteLength) },
      body:Buffer.from(saved.bytes),
    });
    const result = await response.json().catch(() => ({})) as { current_version_id?:unknown; currentVersionId?:unknown; error?:unknown };
    if (response.status === 409) throw new Error('The sheet changed elsewhere. Reload before submitting again.');
    if (!response.ok) throw new Error(typeof result.error === 'string' ? result.error : `Files save failed (${ response.status }).`);
    const versionId = result.current_version_id ?? result.currentVersionId;
    if (typeof versionId !== 'string' || !versionId) throw new Error('Files did not return a version for the page write.');
    return versionId;
  }

  private readOptions(grant:SheetDbPageGrant, input:Record<string, unknown>):{columnIds:string[];filters:SheetDbFilter[]} {
    const allowed = new Set(grant.columnIds);
    let columnIds = [...grant.columnIds];
    if (input.columns !== undefined) {
      if (!Array.isArray(input.columns) || input.columns.some(column => typeof column !== 'string')) throw new Error('columns must be an array of column ids.');
      columnIds = (input.columns as string[]).map(column => column.trim());
      if (columnIds.some(column => !allowed.has(column))) throw new Error('This page requested a column outside its grant.');
      columnIds = [...new Set(columnIds)];
    }
    const filters = [...(grant.filters ?? [])];
    if (input.filters !== undefined) {
      if (!Array.isArray(input.filters) || input.filters.length > 50) throw new Error('filters must be an array with at most 50 entries.');
      for (const item of input.filters) {
        const filter = this.filter(item);
        if (!allowed.has(filter.columnId)) throw new Error('This page requested a filter outside its granted columns.');
        filters.push(filter);
      }
    }
    return { columnIds, filters };
  }

  /** Checks one row against the exact grant filters without the list/subscribe window cap. */
  private grantedRow(resolved:ResolvedSheetDbPageGrant, rowId:string):SheetDbRow | null {
    const row = resolved.database.getRow(resolved.grant.sheetId, rowId);
    if (!row) return null;
    const table = resolved.database.schema().tables.find(candidate => candidate.sheetId === resolved.grant.sheetId);
    if (!table) return null;
    const visible = (resolved.grant.filters ?? []).every(filter => {
      const column = table.columns.find(candidate => candidate.id === filter.columnId);
      // Missing cells read as empty, matching listRows so "is empty" grants see the same rows.
      const value = row.values[filter.columnId] ?? { type:'empty' as const };
      return Boolean(column && this.valueCodec.matches(column, value, filter.op, filter.value));
    });
    if (!visible) return null;
    const projected:SheetDbRow = {
      ...row,
      values:Object.fromEntries(resolved.grant.columnIds
        .filter(columnId => Object.hasOwn(row.values, columnId))
        .map(columnId => [columnId, row.values[columnId]])),
    };
    this.enforceRequestSize(projected);
    return projected;
  }

  private filter(value:unknown):SheetDbFilter {
    const source = this.plainRecord(value, 'filter');
    const columnId = typeof source.columnId === 'string' ? source.columnId.trim() : '';
    const op = source.op;
    const operations:SheetDbFilter['op'][] = ['is','is-not','contains','empty','not-empty','before','after','between','checked','unchecked'];
    if (!columnId || columnId.length > 200 || typeof op !== 'string' || !operations.includes(op as SheetDbFilter['op'])) throw new Error('A filter has an invalid columnId or op.');
    if (source.value !== undefined && !this.isJsonValue(source.value)) throw new Error('A filter value must be plain JSON data.');
    return { columnId, op:op as SheetDbFilter['op'], ...(source.value !== undefined ? { value:source.value as SheetDbFilter['value'] } : {}) };
  }

  private grantedValues(value:unknown, grant:SheetDbPageGrant):Record<string, unknown> {
    const source = this.plainRecord(value, 'values');
    const allowed = new Set(grant.columnIds);
    for (const [key, item] of Object.entries(source)) {
      if (!allowed.has(key)) throw new Error('This page cannot write a column outside its grant.');
      if (!this.isJsonValue(item)) throw new Error('Row values must be plain JSON data.');
    }
    this.enforceRequestSize(source);
    return source;
  }

  private enforceRowPayloads(rows:SheetDbRow[]):void {
    for (const row of rows) this.enforceRequestSize(row);
  }

  private enforceRequestSize(value:unknown):void {
    let encoded:string;
    try { encoded = JSON.stringify(value) }
    catch { throw new Error('The page request is not serializable.'); }
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > SheetDbPageBridgeService.MAX_REQUEST_BYTES) {
      throw new Error('The page request or row is larger than 64 KB.');
    }
  }

  private isJsonValue(value:unknown):boolean {
    if (value === null || typeof value === 'boolean') return true;
    if (typeof value === 'string') return true;
    if (typeof value === 'number') return Number.isFinite(value);
    if (Array.isArray(value)) return value.every(item => this.isJsonValue(item));
    if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
    return Object.entries(value).every(([key, item]) => !['__proto__','constructor','prototype'].includes(key) && this.isJsonValue(item));
  }

  private plainRecord(value:unknown, label:string):Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype) throw new Error(`${ label } must be a plain object.`);
    return value as Record<string, unknown>;
  }

  private actor(grant:SheetDbPageGrant):SheetDbActor {
    const pagePath = grant.pagePath.trim();
    const pageName = pagePath.split(/[\\/]/).filter(Boolean).at(-1) ?? 'Connected page';
    return { kind:'person', id:`page:${ pagePath }`, name:pageName };
  }

  private operation(value:unknown):'rows' | 'row' | 'subscribe' | 'unsubscribe' | 'addRow' | 'updateRow' {
    if (value === 'rows' || value === 'row' || value === 'subscribe' || value === 'unsubscribe' || value === 'addRow' || value === 'updateRow') return value;
    throw new Error('Unsupported sheet page operation.');
  }

  private requireTrustedHost(event:IpcMainInvokeEvent, channel:string):void {
    const frameUrl = event.senderFrame?.url;
    let protocol:string;
    try {
      if (!frameUrl) throw new Error('Missing frame URL.');
      protocol = new URL(frameUrl).protocol;
    } catch {
      throw new Error('Untrusted sheet page host.');
    }
    if (!isAgentWindowSenderForChannel(event.sender, channel) || event.senderFrame !== event.sender.mainFrame || protocol !== 'app:') {
      throw new Error('Untrusted sheet page host.');
    }
  }

  private requireSession(sender:WebContents, bridgeToken:string):PageBridgeSession {
    const session = this.sessions.get(bridgeToken);
    if (!session || session.sender !== sender || session.senderId !== sender.id) throw new Error('This sheet bridge token is invalid or stale. Reload the page.');
    this.requirePreviewToken(session);
    return session;
  }

  private requirePreviewToken(session:PageBridgeSession):void {
    const binding = this.previewTokens.resolve(session.previewToken);
    if (!binding || binding.rootFileId !== session.pageFileId || binding.collectionId !== session.collectionId) {
      this.removeSession(session.bridgeToken);
      throw new Error('The Files preview capability expired. Reload the page.');
    }
  }

  private consumeRate(token:string, write:boolean):void {
    const current = this.requestWindows.get(token);
    const now = this.now();
    const window = !current || now - current.startedAt >= 60_000 ? { startedAt:now, count:0, writes:0 } : current;
    window.count += 1;
    if (write) window.writes += 1;
    this.requestWindows.set(token, window);
    if (window.count > SheetDbPageBridgeService.REQUESTS_PER_MINUTE || window.writes > SheetDbPageBridgeService.WRITES_PER_MINUTE) throw new Error('The page bridge is rate limited. Try again shortly.');
  }

  private requiredToken(value:unknown, label:string):string {
    if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) throw new Error(`A valid ${ label } is required.`);
    return value;
  }

  private ensureFeed(subscription:PageSubscription):void {
    let source = this.workbookFeeds.get(subscription.workbookFileId);
    if (!source) {
      let created:WorkbookFeed | undefined;
      const feed = new FilesChangeFeed(
        (after, head, signal) => this.readJournal(subscription.collectionId, after, head, signal),
        (_seq, paths, fileIds) => {
          if (created && (fileIds.includes(subscription.workbookFileId) || paths.includes(created.filePath))) {
            return this.refreshWorkbook(subscription.workbookFileId);
          }
        },
      );
      created = { collectionId:subscription.collectionId, filePath:subscription.workbookPath, feed, subscriptionIds:new Set() };
      source = created;
      this.workbookFeeds.set(subscription.workbookFileId, source);
      source.feed.start();
    }
    source.subscriptionIds.add(subscription.id);
  }

  private async readJournal(collectionId:string, after:string, head:boolean, signal?:AbortSignal):Promise<FilesChangeFeedSummary> {
    const query = new URLSearchParams({ after, changesOnly:'true' });
    if (head) query.set('head', 'true');
    else query.set('waitMs', '25000');
    return await this.api.json(`/v1/collections/${ encodeURIComponent(collectionId) }/journal?${ query }`, { signal }) as FilesChangeFeedSummary;
  }

  private async refreshWorkbook(workbookFileId:string):Promise<void> {
    const items = [...this.subscriptions.values()].filter(item => item.workbookFileId === workbookFileId);
    for (const item of items) {
      const session = this.sessions.get(item.bridgeToken);
      if (!session || session.sender.isDestroyed()) { this.removeSubscription(item.id); continue }
      try {
        this.requirePreviewToken(session);
        const resolved = await this.grants.resolve(item.collectionId, item.pageFileId);
        if (resolved.workbookFileId !== workbookFileId || resolved.grant.pageFileId !== item.pageFileId) throw new Error('Page access changed. Reload this page.');
        const rows = this.rows(resolved, {});
        session.sender.send('sheetdb:page:changed', { bridgeToken:item.bridgeToken, subscriptionId:item.id, rows });
      } catch (error) {
        session.sender.send('sheetdb:page:changed', { bridgeToken:item.bridgeToken, subscriptionId:item.id, rows:[], error:this.errorMessage(error) });
        this.removeSubscription(item.id);
      }
    }
  }

  private removeSession(bridgeToken:string):void {
    const session = this.sessions.get(bridgeToken);
    if (!session) return;
    this.sessions.delete(bridgeToken);
    this.requestWindows.delete(bridgeToken);
    const key = `${ session.senderId }:${ session.previewToken }`;
    if (this.currentSessionBySenderPreview.get(key) === bridgeToken) this.currentSessionBySenderPreview.delete(key);
    for (const id of [...session.subscriptions]) this.removeSubscription(id);
  }

  private removeSubscription(id:string):void {
    const subscription = this.subscriptions.get(id);
    if (!subscription) return;
    this.subscriptions.delete(id);
    this.sessions.get(subscription.bridgeToken)?.subscriptions.delete(id);
    const source = this.workbookFeeds.get(subscription.workbookFileId);
    source?.subscriptionIds.delete(id);
    if (source && source.subscriptionIds.size === 0) {
      source.feed.stop();
      this.workbookFeeds.delete(subscription.workbookFileId);
    }
  }

  private removeSender(senderId:number):void {
    this.watchedSenders.delete(senderId);
    for (const [token, session] of this.sessions) if (session.senderId === senderId) this.removeSession(token);
  }

  private errorMessage(error:unknown):string { return error instanceof Error ? error.message : String(error) }
}
