// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { PoolClient } from 'pg';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  app: { getPath: () => '/tmp', isPackaged: false },
}));

vi.mock('@pkg/main/browserTabs/browserSession', () => ({
  getBrowserSession: () => ({ fetch: vi.fn(async() => new Response(null, { status: 404 })) }),
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn(async() => []),
    on:     vi.fn(),
    once:   vi.fn(),
    send:   vi.fn(),
  },
}));

import { up as createBrowserBookmarksTable } from '../../../database/migrations/0099_create_browser_bookmarks';
import { up as addPinnedBrowserBookmarks } from '../../../database/migrations/0205_add_pinned_browser_bookmarks';
import { postgresClient } from '../../../database/PostgresClient';
import { BookmarksAddWorker } from '../../../tools/bookmarks/add';
import { BookmarksListWorker } from '../../../tools/bookmarks/list';
import { bookmarkToolManifests } from '../../../tools/bookmarks/manifests';
import { BookmarksSearchWorker } from '../../../tools/bookmarks/search';
import { BookmarksUpdateWorker } from '../../../tools/bookmarks/update';
import { toolDecisionPort, type ToolDecisionPort } from '../../../tools/toolDecisionPort';

import { BookmarksStore, bookmarkUrlKey, useBookmarks } from '@pkg/composables/useBookmarks';
import { bookmarkService } from '@pkg/main/bookmarks/bookmarkService';
import { InternalRendererBroadcaster } from '@pkg/main/InternalRendererBroadcaster';
import { SullaPromptBookmarkLink } from '@pkg/shared/sullaPromptBookmark';

class EmbeddedTransactionClient {
  constructor(private readonly transaction: Transaction) {}

  query(sql: string, params: unknown[] = []) {
    return this.transaction.query(sql, params);
  }
}

class NoApprovalPort implements ToolDecisionPort {
  async requiresApproval(): Promise<boolean> { return false }
  async request(): Promise<never> { throw new Error('approval not expected') }
}

let sharedDb: PGlite | null = null;
let previousDecisionPort: ToolDecisionPort | null = null;

beforeAll(async() => {
  sharedDb = new PGlite();
  await sharedDb.exec(createBrowserBookmarksTable);
  await sharedDb.transaction(async(tx) => {
    await addPinnedBrowserBookmarks(new EmbeddedTransactionClient(tx) as unknown as PoolClient);
  });
});

afterAll(async() => {
  await sharedDb?.close();
  sharedDb = null;
});

async function setupBookmarksDb() {
  const db = sharedDb!;
  await db.exec('TRUNCATE TABLE browser_bookmarks');

  vi.spyOn(postgresClient, 'query').mockImplementation(async<T = any>(sql: string, params?: unknown[]) => {
    const result = await db.query<T>(sql, params ?? []);

    return result.rows;
  });
  vi.spyOn(postgresClient, 'queryOne').mockImplementation(async<T = any>(sql: string, params?: unknown[]) => {
    const result = await db.query<T>(sql, params ?? []);

    return result.rows[0] ?? null;
  });
  vi.spyOn(postgresClient, 'transaction').mockImplementation(async<T>(fn: (client: PoolClient) => Promise<T>) => {
    return db.transaction(async(tx) => fn(new EmbeddedTransactionClient(tx) as unknown as PoolClient));
  });

  const broadcastSend = vi.spyOn(InternalRendererBroadcaster.prototype, 'send').mockReturnValue(1);
  previousDecisionPort = toolDecisionPort.resolve();
  toolDecisionPort.register(new NoApprovalPort());

  return { db, broadcastSend };
}

function configureTool<T extends { name: string; description: string; schemaDef: any }>(tool: T, manifestName: string): T {
  const manifest = bookmarkToolManifests.find(m => m.name === manifestName);
  if (!manifest) throw new Error(`Missing manifest ${ manifestName }`);
  tool.name = manifest.name;
  tool.description = manifest.description;
  tool.schemaDef = manifest.schemaDef;

  return tool;
}

afterEach(() => {
  if (previousDecisionPort) {
    toolDecisionPort.register(previousDecisionPort);
    previousDecisionPort = null;
  }
  (BookmarksStore as any).instance = null;
  vi.restoreAllMocks();
});

describe('bookmarkService · Live sync broadcasts and folder-pin hardening', () => {
  // Story: Pinning, unpinning, reordering, renaming, and deleting bookmarks broadcasts bookmarks:changed live to open start pages
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A2, A6, A7, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: missed bookmarks:changed broadcasts leaving open start pages stale, or bookmarkService allowing folders to be pinned
  it('broadcasts bookmarks:changed on pin, unpin, reorder, rename, and delete, and rejects pinning folders', async() => {
    const { broadcastSend } = await setupBookmarksDb();

    const dash = await bookmarkService.create({
      kind:   'bookmark',
      title:  'KPI Dashboard',
      url:    'sulla-file://file_kpi?path=Dashboards%2Fkpi.html&name=kpi.html',
      pinned: true,
    });
    const prompt = await bookmarkService.create({
      kind:   'bookmark',
      title:  'Daily Brief',
      url:    SullaPromptBookmarkLink.encode('Give me my daily briefing'),
      pinned: true,
    });
    const folder = await bookmarkService.create({ kind: 'folder', title: 'Dashboards' });

    expect(broadcastSend).toHaveBeenCalledTimes(3);
    expect(broadcastSend).toHaveBeenCalledWith('bookmarks:changed');
    broadcastSend.mockClear();

    await bookmarkService.reorderPinned([prompt.id, dash.id]);
    expect(broadcastSend).toHaveBeenCalledExactlyOnceWith('bookmarks:changed');
    broadcastSend.mockClear();

    await bookmarkService.update(dash.id, { title: 'Revenue Dashboard' });
    expect(broadcastSend).toHaveBeenCalledExactlyOnceWith('bookmarks:changed');
    broadcastSend.mockClear();

    await bookmarkService.update(dash.id, { pinned: false });
    expect(broadcastSend).toHaveBeenCalledExactlyOnceWith('bookmarks:changed');
    broadcastSend.mockClear();

    await bookmarkService.remove(prompt.id, { recursive: true });
    expect(broadcastSend).toHaveBeenCalledExactlyOnceWith('bookmarks:changed');
    broadcastSend.mockClear();

    // Folder pinning is rejected before touching DB or broadcasting.
    await expect(bookmarkService.create({ kind: 'folder', title: 'Pinned', pinned: true })).rejects.toThrow('Folders cannot be pinned');
    await expect(bookmarkService.update(folder.id, { pinned: true })).rejects.toThrow('Folders cannot be pinned');
    expect(broadcastSend).not.toHaveBeenCalled();
  });

  // Story: Updating a legacy bookmark row whose existing URL predates current URL normalization completes cleanly without crashing (NIT-2)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A2, B1; remediation b5f2df88 NIT-2)
  // Catches: bookmarkService.update throwing on a legacy stored URL that fails normalizeBookmarkUrl()
  it('updates a legacy bookmark row whose stored URL fails normalizeBookmarkUrl without crashing', async() => {
    const { db, broadcastSend } = await setupBookmarksDb();

    await db.query(
      `INSERT INTO browser_bookmarks (id, parent_id, kind, title, url, favicon, position, pinned, pinned_position)
       VALUES ($1, NULL, 'bookmark', $2, $3, $4, 1, FALSE, NULL)`,
      ['legacy-1', 'Legacy Row', 'not a valid url', 'data:image/png;base64,old'],
    );
    await db.query(
      `INSERT INTO browser_bookmarks (id, parent_id, kind, title, url, favicon, position, pinned, pinned_position)
       VALUES ($1, NULL, 'bookmark', $2, $3, $4, 2, FALSE, NULL)`,
      ['legacy-2', 'Legacy Bad Scheme', 'ftp://legacy.example/archive', 'data:image/png;base64,old2'],
    );

    const renamed = await bookmarkService.update('legacy-1', { title: 'Legacy Renamed', pinned: true });
    expect(renamed).toMatchObject({ id: 'legacy-1', title: 'Legacy Renamed', url: 'not a valid url', pinned: true });

    const migrated = await bookmarkService.update('legacy-2', { url: 'https://migrated.example/docs', title: 'Migrated' });
    expect(migrated).toMatchObject({ id: 'legacy-2', title: 'Migrated', url: 'https://migrated.example/docs' });
    expect(broadcastSend).toHaveBeenCalledWith('bookmarks:changed');

    // Origin changed from legacy unnormalizable URL to https://migrated.example -> stale favicon cleared.
    const rowAfter = await db.query<{ favicon: string | null }>('SELECT favicon FROM browser_bookmarks WHERE id = $1', ['legacy-2']);
    expect(rowAfter.rows[0]?.favicon).toBeNull();
  });
});

describe('bookmarks/* agent tools · Pinning, querying, and exact tool-name preservation', () => {
  // Story: Agents can pin and manage start-page pills through existing bookmarks/* tools without adding new tool names
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A8, B1; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: unexpected new bookmark tool names, pinned/pinnedPosition ignored by bookmarks_add or bookmarks_update, or pinnedOnly returning unpinned items/folders
  it('preserves the exact 7 bookmark tool names and persists/queries pins across add, update, list, and search', async() => {
    const { broadcastSend } = await setupBookmarksDb();

    expect(bookmarkToolManifests.map(m => m.name)).toEqual([
      'bookmarks_list',
      'bookmarks_search',
      'bookmarks_add',
      'bookmarks_create_folder',
      'bookmarks_update',
      'bookmarks_move',
      'bookmarks_remove',
    ]);

    const addTool = configureTool(new BookmarksAddWorker(), 'bookmarks_add');
    const updateTool = configureTool(new BookmarksUpdateWorker(), 'bookmarks_update');
    const listTool = configureTool(new BookmarksListWorker(), 'bookmarks_list');
    const searchTool = configureTool(new BookmarksSearchWorker(), 'bookmarks_search');

    // Add pinned dashboard in nested folderPath and pinned prompt pill with explicit pinnedPosition.
    const addDashRes = await addTool.invoke({
      url:            'sulla-file://file_101?path=Ops%2Fhealth.html&name=health.html',
      title:          'Ops Health',
      folderPath:     'Sulla/Dashboards',
      pinned:         true,
      pinnedPosition: 2,
    });
    expect(addDashRes.success).toBe(true);
    const addedDash = JSON.parse(String(addDashRes.result));
    expect(addedDash.created).toBe(true);
    expect(addedDash.bookmark).toMatchObject({ title: 'Ops Health', pinned: true, pinnedPosition: 2 });

    const addPromptRes = await addTool.invoke({
      url:            SullaPromptBookmarkLink.encode('Summarize ops alerts'),
      title:          'Ops Summary',
      folderPath:     'Sulla',
      pinned:         true,
      pinnedPosition: 1,
    });
    expect(addPromptRes.success).toBe(true);
    const addedPrompt = JSON.parse(String(addPromptRes.result));
    expect(addedPrompt.created).toBe(true);
    expect(addedPrompt.bookmark).toMatchObject({ title: 'Ops Summary', pinned: true, pinnedPosition: 1 });

    // Re-adding an existing bookmark in the same folder with updated pinnedPosition updates it in place (no duplicate).
    const dedupeAddRes = await addTool.invoke({
      url:            'sulla-file://file_101?path=Ops%2Fhealth.html&name=health.html',
      folderPath:     'Sulla/Dashboards',
      pinned:         true,
      pinnedPosition: 0.5,
    });
    expect(dedupeAddRes.success).toBe(true);
    const dedupeDash = JSON.parse(String(dedupeAddRes.result));
    expect(dedupeDash.created).toBe(false);
    expect(dedupeDash.bookmark.id).toBe(addedDash.bookmark.id);
    expect(dedupeDash.bookmark.pinnedPosition).toBe(0.5);

    // Add an unpinned bookmark and then pin/unpin it through bookmarks_update.
    const addWebRes = await addTool.invoke({ url: 'https://status.example', title: 'Ops Status', folderPath: 'Sulla' });
    expect(addWebRes.success).toBe(true);
    const web = JSON.parse(String(addWebRes.result)).bookmark;
    expect(web.pinned).toBe(false);

    const pinnedWebRes = await updateTool.invoke({ id: web.id, pinned: true, pinnedPosition: 3 });
    expect(pinnedWebRes.success).toBe(true);
    expect(JSON.parse(String(pinnedWebRes.result))).toMatchObject({ id: web.id, pinned: true, pinnedPosition: 3 });

    // bookmarks_list(pinnedOnly: true) returns flat pinned non-folder bookmarks ordered by pinnedPosition.
    const listAllPinned = JSON.parse(String((await listTool.invoke({ pinnedOnly: true })).result));
    expect(listAllPinned.map((b: any) => b.id)).toEqual([addedDash.bookmark.id, addedPrompt.bookmark.id, web.id]);

    // Scoped folderId + pinnedOnly includes descendant folders' pinned bookmarks.
    const rootTree = JSON.parse(String((await listTool.invoke({})).result));
    const sullaFolder = rootTree.find((node: any) => node.kind === 'folder' && node.title === 'Sulla');
    const listScopedPinned = JSON.parse(String((await listTool.invoke({ folderId: sullaFolder.id, pinnedOnly: true })).result));
    expect(listScopedPinned.map((b: any) => b.id)).toEqual([addedDash.bookmark.id, addedPrompt.bookmark.id, web.id]);

    // bookmarks_search(pinnedOnly: true) returns only matching pinned bookmarks sorted by pinnedPosition.
    await updateTool.invoke({ id: web.id, pinned: false });
    const searchPinned = JSON.parse(String((await searchTool.invoke({ query: 'ops', pinnedOnly: true })).result));
    expect(searchPinned.map((b: any) => b.id)).toEqual([addedDash.bookmark.id, addedPrompt.bookmark.id]);

    // Reject pinning a folder and unsafe URLs via tools.
    const pinFolderRes = await updateTool.invoke({ id: sullaFolder.id, pinned: true });
    expect(pinFolderRes.success).toBe(false);
    expect(pinFolderRes.error).toContain('Folders cannot be pinned');

    const badUrlRes = await addTool.invoke({ url: 'javascript:alert(1)', title: 'Bad', pinned: true });
    expect(badUrlRes.success).toBe(false);

    expect(broadcastSend).toHaveBeenCalledWith('bookmarks:changed');
  });

  // Story: bookmarks_add validates URL and pinnedPosition preconditions before creating destination folders so failed calls never leave orphan folders (SF-5)
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A7, B1; remediation b5f2df88 SF-5)
  // Catches: invalid URL or pinnedPosition without pinned: true creating nested folderPath records before failing validation
  it('rejects invalid URLs and pinnedPosition without pinned: true before resolveDestination creates any folders', async() => {
    const { broadcastSend } = await setupBookmarksDb();
    const addTool = configureTool(new BookmarksAddWorker(), 'bookmarks_add');

    const badUrlRes = await addTool.invoke({
      url:        'javascript:alert(1)',
      title:      'Injected',
      folderPath: 'OrphanParentA/OrphanChildA',
      pinned:     true,
    });
    expect(badUrlRes.success).toBe(false);

    const posWithoutPinRes = await addTool.invoke({
      url:            'https://valid.example/page',
      title:          'Missing Pin Flag',
      folderPath:     'OrphanParentB/OrphanChildB',
      pinnedPosition: 1,
    });
    expect(posWithoutPinRes.success).toBe(false);
    expect(posWithoutPinRes.error).toContain('pinnedPosition requires pinned to be true');

    const posWithFalsePinRes = await addTool.invoke({
      url:            'https://valid.example/page-2',
      title:          'False Pin Flag',
      folderPath:     'OrphanParentC/OrphanChildC',
      pinned:         false,
      pinnedPosition: 2,
    });
    expect(posWithFalsePinRes.success).toBe(false);
    expect(posWithFalsePinRes.error).toContain('pinnedPosition requires pinned to be true');

    // Zero orphan folders or bookmarks were created and zero broadcasts fired.
    const allRows = await bookmarkService.list();
    expect(allRows).toEqual([]);
    expect(broadcastSend).not.toHaveBeenCalled();
  });
});

describe('useBookmarks / BookmarksStore · Live sync and pinnedBookmarks ordering', () => {
  // Story: Open start pages sort pinned bookmarks by pinnedPosition, exclude folders, and refresh live on bookmarks:changed
  // Asked: 2026-12-17 · Source: START-PAGE-PILLS-BRIEF.md / ACCEPTANCE-start-page-pills.md (A2, A6, A7; decision eeb4a86c-1d71-4e65-9fb1-85dc7a05e7f2)
  // Catches: pinnedBookmarks showing folders or wrong order, or ignoring bookmarks:changed live updates
  it('orders pinnedBookmarks by pinnedPosition, normalizes prompt keys, and refreshes when bookmarks:changed fires', async() => {
    let changedListener: (() => void) | undefined;
    let rows: any[] = [
      { id: 'f1', parent_id: null, kind: 'folder', title: 'Folder', url: null, favicon: null, position: 1, pinned: true, pinnedPosition: 0, created_at: '2026-12-17T00:00:00Z', updated_at: '2026-12-17T00:00:00Z' },
      { id: 'b2', parent_id: null, kind: 'bookmark', title: 'Second', url: 'https://two.example', favicon: null, position: 2, pinned: true, pinnedPosition: 2, created_at: '2026-12-17T00:00:01Z', updated_at: '2026-12-17T00:00:01Z' },
      { id: 'b1', parent_id: null, kind: 'bookmark', title: 'First', url: SullaPromptBookmarkLink.encode('Check calendar'), favicon: null, position: 3, pinned: true, pinnedPosition: 1, created_at: '2026-12-17T00:00:02Z', updated_at: '2026-12-17T00:00:02Z' },
      { id: 'b3', parent_id: null, kind: 'bookmark', title: 'Unpinned', url: 'https://three.example', favicon: null, position: 4, pinned: false, pinnedPosition: null, created_at: '2026-12-17T00:00:03Z', updated_at: '2026-12-17T00:00:03Z' },
    ];
    const fakeIpc = {
      invoke: vi.fn(async() => [...rows]),
      on:     vi.fn((channel: string, cb: () => void) => {
        if (channel === 'bookmarks:changed') changedListener = cb;
      }),
    };
    (BookmarksStore as any).instance = new BookmarksStore(fakeIpc as any);

    const bookmarks = useBookmarks();
    await bookmarks.refresh();

    expect(bookmarks.pinnedBookmarks.value.map(r => r.id)).toEqual(['b1', 'b2']);
    expect(bookmarkUrlKey('SULLA-PROMPT://%20Check%20calendar%20')).toBe('sulla-prompt://Check%20calendar');

    // Simulate live deletion of b1 and reorder broadcast.
    rows = rows.filter(r => r.id !== 'b1');
    changedListener?.();
    await vi.waitFor(() => expect(bookmarks.pinnedBookmarks.value.map(r => r.id)).toEqual(['b2']));
  });
});
