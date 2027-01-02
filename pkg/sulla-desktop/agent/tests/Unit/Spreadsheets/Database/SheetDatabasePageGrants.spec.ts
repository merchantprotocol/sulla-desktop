// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app:           { on: vi.fn(), getPath: vi.fn(() => '/tmp') },
  BrowserWindow: { getAllWindows: vi.fn(() => []), fromWebContents: vi.fn(() => null) },
  webContents:   { fromId: vi.fn(() => null) },
}));
// The trusted-host check needs a live Electron window; the bridge's grant logic is what these specs exercise.
const trust = vi.hoisted(() => vi.fn((_sender: unknown, _channel: string) => true));
vi.mock('@pkg/window/agentWindowTrust', () => ({ isAgentWindowSenderForChannel: trust }));

import { BrightlineJobsWorkbook } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { FilesPreviewTokenRegistry } from '../../../../../main/FilesPreviewTokenRegistry';
import { SheetDbPageBridgeService } from '../../../../../main/sheetdb/SheetDbPageBridgeService';

import { SHEET_DB_ROW_ID_HEADER } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

import type { SheetDbPageGrant, SheetDbRow } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));
const COLLECTION = 'col-brightline';
const PAGE_FILE = 'file-book-a-job';
const WORKBOOK_FILE = 'file-jobs';

type Handler = (event: unknown, input: unknown) => Promise<any>;

/**
 * Drives the real SheetDbPageBridgeService through its IPC handlers. Only the network edge (Files upload),
 * Electron and the grant lookup are replaced; the grant lookup hands back the real database core and document.
 */
class ConnectedPageHarness {
  readonly uploads: string[] = [];
  readonly handlers = new Map<string, Handler>();
  private readonly frame = { url: 'app://./index.html' };
  private readonly sender = { id: 7, mainFrame: this.frame, once: vi.fn() };
  private readonly event = { sender: this.sender, senderFrame: this.frame };
  private readonly tokens = new FilesPreviewTokenRegistry();
  private bridgeToken = '';

  constructor(readonly workbook: BrightlineJobsWorkbook, readonly grant: SheetDbPageGrant) {
    const api = {
      client: {
        request: async(url: string) => {
          this.uploads.push(url);

          return new Response(JSON.stringify({ current_version_id: `v${ this.uploads.length + 1 }` }), { status: 200 });
        },
      },
    };
    const grants = {
      resolve: async() => ({
        pageFileId: PAGE_FILE, collectionId: COLLECTION, workbookFileId: WORKBOOK_FILE, workbookPath: 'Brightline/Jobs.xlsx',
        workbookVersionId: 'v1', workbookMime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        database: workbook.db, document: workbook.document, grant: this.savedGrant(),
      }),
    };

    new SheetDbPageBridgeService(api as any, this.tokens, grants as any).register({ handle: (channel, listener) => this.handlers.set(channel, listener as Handler) });
  }

  async open(): Promise<void> {
    const previewToken = this.tokens.issue(COLLECTION, 'Brightline', 'book-a-job.html', false, { rootFileId: PAGE_FILE, rootCacheEpoch: 1 });

    this.bridgeToken = (await this.handlers.get('sheetdb:page:open')!(this.event, { previewToken })).bridgeToken;
  }

  request(operation: string, payload: Record<string, unknown> = {}): Promise<any> {
    return this.handlers.get('sheetdb:page:request')!(this.event, { bridgeToken: this.bridgeToken, operation, payload });
  }

  /** The grant the core stored, so the bridge enforces what the database saved rather than what the test wrote. */
  private savedGrant(): SheetDbPageGrant {
    const saved = this.workbook.db.schema().pages.find(page => page.pageFileId === PAGE_FILE);

    if (!saved) throw new Error('The core did not store the page grant.');

    return saved;
  }
}

describe.skipIf(!core.built)('Connected page grants on the real database core (C7/C8, Opus review: grants)', () => {
  let workbook: BrightlineJobsWorkbook;
  let page: ConnectedPageHarness;
  let scheduled: string;
  let done: string;
  let granted: string[];

  const harness = async(access: SheetDbPageGrant['access']) => {
    const jobs = workbook.sheetId('Jobs');

    granted = ['Job', 'Status', 'Start'].map(name => workbook.columnId('Jobs', name));
    workbook.applyOk([{
      op: 'save-page-grant', grant: {
        id: 'grant-book', pageFileId: PAGE_FILE, pagePath: 'Brightline/book-a-job.html', sheetId: jobs, access, columnIds: granted,
        filters: [{ columnId: workbook.columnId('Jobs', 'Status'), op: 'is', value: 'Scheduled' }],
      },
    }]);
    page = new ConnectedPageHarness(workbook, { id: 'grant-book' } as SheetDbPageGrant);
    await page.open();
  };
  const hiddenColumns = () => ['Price', 'Phone', 'Notes', 'Hours', 'Customer'].map(name => workbook.columnId('Jobs', name));
  const keysOf = (rows: SheetDbRow[]) => [...new Set(rows.flatMap(row => Object.keys(row.values)))];

  beforeEach(() => {
    workbook = BrightlineJobsWorkbook.typed(core);
    scheduled = workbook.addRow('Jobs', { Job: 'Gutter clean', Status: 'Scheduled', Price: 180, Phone: '5551234567', Notes: 'Gate code 4417' });
    done = workbook.addRow('Jobs', { Job: 'Fence repair', Status: 'Done', Price: 950, Notes: 'Paid cash' });
  });

  // Story: a public "Book a job" page shows only Job, Status and Start, never the price, phone or private notes
  // Asked: 2026-12-31 · Source: Feature Brief C (C8) + break-it "a public page probed for hidden columns"
  // Catches: a bridge that returns the whole row, the hidden row-id column, or ignores the grant's row filter
  // risk: permissions / data accuracy
  it('reads only granted columns and only rows inside the grant filter', async() => {
    await harness('read');
    const rows: SheetDbRow[] = await page.request('rows');

    expect(rows.map(row => row.rowId)).toEqual([scheduled]);
    expect(keysOf(rows).sort()).toEqual([...granted].sort());
    expect(JSON.stringify(rows)).not.toContain('Gate code 4417');
    expect(JSON.stringify(rows)).not.toContain(SHEET_DB_ROW_ID_HEADER);
  });

  // risk: permissions -- a page asking for a hidden column by id gets nothing, not a partial answer
  it('refuses a request for a column outside the grant', async() => {
    await harness('read');

    for (const column of hiddenColumns()) {
      await expect(page.request('rows', { columns: [granted[0], column] })).rejects.toThrow(/outside its grant/);
    }
  });

  // Catches: probing a hidden column one value at a time through filters (e.g. Price after 500)
  // risk: permissions
  it('refuses a filter on a column outside the grant', async() => {
    await harness('read');

    await expect(page.request('rows', { filters: [{ columnId: workbook.columnId('Jobs', 'Price'), op: 'after', value: 500 }] })).rejects.toThrow(/outside its granted columns/);
    await expect(page.request('rows', { filters: [{ columnId: workbook.columnId('Jobs', 'Notes'), op: 'contains', value: 'Gate' }] })).rejects.toThrow(/outside its granted columns/);
  });

  // Catches: a page-supplied filter that widens the grant instead of narrowing it
  // risk: permissions
  it('keeps the grant filter when the page adds its own, and hides out-of-grant rows by id', async() => {
    await harness('read');
    const widened: SheetDbRow[] = await page.request('rows', { filters: [{ columnId: workbook.columnId('Jobs', 'Status'), op: 'is', value: 'Done' }] });

    expect(widened).toEqual([]);
    expect(await page.request('row', { rowId: done })).toBeNull();
    expect((await page.request('row', { rowId: scheduled }))?.rowId).toBe(scheduled);
  });

  // risk: permissions / irreversible side effects -- a read-only page never writes
  it('refuses writes from a read-only page and uploads nothing', async() => {
    await harness('read');

    await expect(page.request('addRow', { requestId: 'booking-1', values: { [granted[0]]: 'Roof check' } })).rejects.toThrow(/read-only/);
    await expect(page.request('updateRow', { rowId: scheduled, values: { [granted[0]]: 'Renamed' } })).rejects.toThrow(/cannot update/);
    expect(page.uploads).toEqual([]);
  });

  // Catches: a booking page that can set the price or overwrite private notes on the row it creates
  // risk: permissions / money
  it('refuses to write a column outside the grant and uploads nothing', async() => {
    await harness('read-add');

    await expect(page.request('addRow', { requestId: 'booking-1', values: { [granted[0]]: 'Roof check', [workbook.columnId('Jobs', 'Price')]: 0 } })).rejects.toThrow(/outside its grant/);
    expect(page.uploads).toEqual([]);
    expect(workbook.db.countRows(workbook.sheetId('Jobs'))).toBe(2);
  });

  // Story: a customer double-clicks Submit on the booking page; exactly one job is added (C7)
  // Catches: a bridge that drops the requestId, or a hostile "=HYPERLINK" job name stored as a formula
  // risk: data accuracy / irreversible side effects
  it('adds exactly one row per requestId, saved through the versioned upload, with formula-looking text kept literal', async() => {
    await harness('read-add');
    const values = { [granted[0]]: '=HYPERLINK("http://evil.example","Roof check")', [granted[1]]: 'Scheduled' };
    const first = await page.request('addRow', { requestId: 'booking-1', values });
    const second = await page.request('addRow', { requestId: 'booking-1', values });

    expect(second.rowId).toBe(first.rowId);
    expect(workbook.db.countRows(workbook.sheetId('Jobs'))).toBe(3);
    expect(page.uploads[0]).toContain('baseVersionId=v1');
    const reopened = workbook.reopen();

    expect(reopened.cell('Jobs', first.rowId, 'Job').formula).toBeUndefined();
    expect(reopened.value('Jobs', first.rowId, 'Job')).toEqual({ type: 'text', text: '=HYPERLINK("http://evil.example","Roof check")' });
  });

  // Catches: a page adding a row it then cannot see (outside its own filter), leaking writes past the grant
  // risk: permissions
  it('refuses to add a row that falls outside the grant filter', async() => {
    await harness('read-add');

    await expect(page.request('addRow', { requestId: 'booking-2', values: { [granted[0]]: 'Sneaky', [granted[1]]: 'Done' } })).rejects.toThrow(/does not match this page grant/);
    expect(page.uploads).toEqual([]);
  });
});

describe('connected Files surface host boundary', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: valid connected pages being blocked or hostile frames reaching grant resolution
  it.each(['app','subframe','https','malformed','untrusted'])('fails closed for %s hosts and allows app main frames', async(kind) => {
    trust.mockReturnValue(kind !== 'untrusted');
    const handlers = new Map<string, any>();
    const tokens = new FilesPreviewTokenRegistry();
    const resolve = vi.fn(async() => ({}));
    const service = new SheetDbPageBridgeService({} as any, tokens, { resolve } as any);
    service.register({ handle: (channel: string, handler: any) => handlers.set(channel, handler) } as any);
    const frame = { url: kind === 'https' ? 'https://example.invalid' : kind === 'malformed' ? 'not a URL' : 'app://./agent.html?tabHost=1' };
    const sender = { id: 700, mainFrame: frame, once: vi.fn() };
    const event = { sender, senderFrame: kind === 'subframe' ? { ...frame } : frame };
    const previewToken = tokens.issue('synthetic-collection', 'QA', 'page.html', false, { rootFileId: 'synthetic-page', rootCacheEpoch: 1 });
    try {
      if (kind === 'app') {
        const { bridgeToken } = await handlers.get('sheetdb:page:open')(event, { previewToken });
        expect(bridgeToken).toEqual(expect.any(String));
        expect(resolve).toHaveBeenCalled();
        expect(handlers.get('sheetdb:page:close')(event, { bridgeToken })).toEqual({ closed: true });
        expect(trust.mock.calls.map(call => call[1])).toContain('sheetdb:page:close');
      } else {
        for (const channel of ['sheetdb:page:open','sheetdb:page:request','sheetdb:page:close']) {
          await expect(Promise.resolve().then(() => handlers.get(channel)(event, { previewToken, bridgeToken: 'synthetic' }))).rejects.toThrow(/Untrusted sheet page host/);
        }
        expect(resolve).not.toHaveBeenCalled();
      }
    } finally { trust.mockReturnValue(true); service.dispose(); }
  });
});
