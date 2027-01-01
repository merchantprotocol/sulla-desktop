// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AGENT, BrightlineJobsWorkbook } from '../../../Support/Spreadsheets/Database/BrightlineJobsWorkbook';
import { SheetDatabaseLocator } from '../../../Support/Spreadsheets/Database/SheetDatabaseLocator';
import { VersionedFilesServer } from '../../../Support/Spreadsheets/Database/VersionedFilesServer';
import { SpreadsheetCodecRegistry } from '../../../../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { OoxmlSpreadsheetCodec } from '../../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { filesToolManifests } from '../../../../tools/files/manifests';
import { SpreadsheetA1RangeParser } from '../../../../tools/files/spreadsheet/SpreadsheetA1RangeParser';
import { SpreadsheetAgentService } from '../../../../tools/files/spreadsheet/SpreadsheetAgentService';
import { SheetDatabaseOpenerRegistry } from '../../../../tools/files/spreadsheet/database/SheetDatabaseOpenerRegistry';
import { UniverSpreadsheetFormulaEvaluator } from '../../../../tools/files/spreadsheet/UniverSpreadsheetFormulaEvaluator';
import { toolDecisionPort, type ToolDecisionPort } from '../../../../tools/toolDecisionPort';

import { SHEET_DB_ROW_ID_HEADER, SHEET_DB_SCHEMA_SHEET } from '../../../../../shared/spreadsheet/database/SheetDatabaseContracts';

import type { ToolManifest } from '../../../../tools/registry';

// @ts-ignore -- import.meta.glob is provided by Vitest
const core = new SheetDatabaseLocator(import.meta.glob('../../../../../shared/spreadsheet/database/**/!(*.spec|*.d|SheetDatabaseContracts).ts', { eager: true }));
const FILE = 'file-jobs';
const PATH = 'Brightline/Jobs.xlsx';
const sheetDbTools = filesToolManifests.filter(manifest => manifest.name.startsWith('files_sheetdb_'));
const service = (server: VersionedFilesServer) => new (SpreadsheetAgentService as any)(
  server, new SpreadsheetCodecRegistry([new OoxmlSpreadsheetCodec()]), new SpreadsheetA1RangeParser(), new UniverSpreadsheetFormulaEvaluator(), new SheetDatabaseOpenerRegistry(core.opener()),
);
const hasDatabaseService = typeof (SpreadsheetAgentService.prototype as any).applyDatabaseOperations === 'function';

/** Builds a tool worker the way ToolRegistry does, with only the Files network edge replaced. */
async function worker(manifest: ToolManifest, server: VersionedFilesServer, wireCore = true): Promise<{ call(input: unknown): Promise<any> }> {
  const module = await manifest.loader();
  const type = Object.values(module as object).find((value: any) => typeof value === 'function' && typeof value.prototype?._validatedCall === 'function') as any;
  const instance = new type();

  Object.assign(instance, { schemaDef: manifest.schemaDef, name: manifest.name, description: manifest.description });
  instance.metadata.category = manifest.category;
  instance.metadata.operationTypes = [...(manifest.operationTypes ?? [])];
  instance.containerRequest = (requestPath: string, _input: unknown, init?: RequestInit) => server.request(requestPath, init);
  if (wireCore) instance.sheetDatabaseOpenerRegistry = () => new SheetDatabaseOpenerRegistry(core.opener());

  return instance;
}
const outcome = async(call: Promise<any>) => call.then(result => result, (error: Error) => ({ success: false, error: error.message }));

// Unit runtimes get the refuse-everything approval port; Desktop main registers the real one. These specs
// exercise the tools themselves, so they run with a port that gates nothing (as SessionAnalystExplicitOnly does).
let previousDecisionPort: ToolDecisionPort;

beforeEach(() => {
  previousDecisionPort = toolDecisionPort.resolve();
  toolDecisionPort.register({
    requiresApproval: async() => false,
    request:          async() => {
      throw new Error('Unexpected approval request in unit test');
    },
  });
});
afterEach(() => toolDecisionPort.register(previousDecisionPort));

describe.skipIf(!core.built || !hasDatabaseService)('Sheet database agent tools save through versioned Files (C12, C4)', () => {
  let server: VersionedFilesServer;
  let fixture: BrightlineJobsWorkbook;
  let job: string;
  let v1: string;

  beforeEach(() => {
    let workbook = BrightlineJobsWorkbook.typed(core);

    job = workbook.addRow('Jobs', { Job: 'Water heater swap', Status: 'Scheduled' });
    fixture = workbook = workbook.reopen();
    server = new VersionedFilesServer();
    v1 = server.seed(FILE, PATH, workbook.bytes);
  });

  const statusTo = (label: string) => [{ op: 'update-row', sheetId: fixture.sheetId('Jobs'), rowId: job, values: fixture.values('Jobs', { Status: label }) }];

  // Story: an agent changes a job's status and it is saved as a new Files version
  // Asked: 2026-12-30 · Source: Feature Brief C (C4, C12)
  // Catches: agent database writes that bypass the versioned upload or forget the base version
  // risk: data accuracy / irreversible side effects
  it('uploads one new version from the base version and returns its id with the activity', async() => {
    const result = await service(server).applyDatabaseOperations(FILE, {}, v1, statusTo('Done'), AGENT);

    expect(result).toMatchObject({ status: 'saved', base_version_id: v1, version_id: server.current(FILE).id });
    expect(server.uploads).toHaveLength(1);
    expect(server.uploads[0].path).toContain(`baseVersionId=${ v1 }`);
    // Readable before/after text is guarded once, by the C6 feed spec in SheetDatabaseChanges.spec.ts.
    expect(result.activity).toEqual([expect.objectContaining({ actor: AGENT, action: 'update', versionId: result.version_id })]);
    expect(result.activity[0].after).toContain('Done');
    const saved = BrightlineJobsWorkbook.open(core, server.current(FILE).bytes);

    expect(saved.value('Jobs', job, 'Status')).toMatchObject({ type: 'status', label: 'Done' });
    expect(server.history(FILE)).toHaveLength(2);
  });

  // Story: a person renames the job while an agent, still on the old version, marks it Done; both edits survive
  // Catches: a stale agent write that overwrites the person's newer version, or that uploads against the old base
  // risk: data accuracy -- stale bases conflict, reopen the newest version and replay (Opus plan review rule)
  it('replays a stale-base edit onto the newer version and keeps the person\'s newer edit', async() => {
    const person = fixture.reopen();

    person.applyOk([{ op: 'update-row', sheetId: person.sheetId('Jobs'), rowId: job, values: person.values('Jobs', { Job: 'Water heater swap (renamed)' }) }]);
    const newer = server.writeBehindTheAgentsBack(FILE, person.save());
    const result = await service(server).applyDatabaseOperations(FILE, {}, v1, statusTo('Done'), AGENT);
    const saved = BrightlineJobsWorkbook.open(core, server.current(FILE).bytes);

    expect(result).toMatchObject({ status: 'saved', base_version_id: v1, replayed_from_version_id: newer, version_id: server.current(FILE).id });
    expect(server.uploads).toHaveLength(1);
    expect(server.uploads[0].path).toContain(`baseVersionId=${ newer }`);
    expect(saved.value('Jobs', job, 'Status')).toMatchObject({ type: 'status', label: 'Done' });
    expect(BrightlineJobsWorkbook.text(saved.cell('Jobs', job, 'Job'))).toBe('Water heater swap (renamed)');
  });

  it('returns VERSION_CONFLICT and keeps the person\'s version when every replay loses the upload race', async() => {
    const files = service(server);
    const original = server.request.bind(server);

    // A person saves between the agent's read and its upload.
    server.request = async(requestPath: string, init?: RequestInit) => {
      if (requestPath.startsWith('/v1/files/upload')) server.writeBehindTheAgentsBack(FILE, fixture.bytes);

      return original(requestPath, init);
    };
    const result = await files.applyDatabaseOperations(FILE, {}, v1, statusTo('Done'), AGENT);

    expect(result).toMatchObject({ status: 'conflict', code: 'VERSION_CONFLICT' });
    expect(BrightlineJobsWorkbook.open(core, server.current(FILE).bytes).value('Jobs', job, 'Status')).toMatchObject({ label: 'Scheduled' });
  });

  // risk: data accuracy -- invalid input is rejected before anything is written
  it('rejects an invalid value and uploads nothing', async() => {
    const result = await service(server).applyDatabaseOperations(FILE, {}, v1, statusTo('Cancelled'), AGENT);

    expect(result.status).toBe('rejected');
    expect(server.uploads).toHaveLength(0);
    expect(server.history(FILE)).toHaveLength(1);
  });

  // risk: permissions -- the agent read honours a column projection
  it('lists rows through the tool service with only the requested columns', async() => {
    const jobColumn = fixture.columnId('Jobs', 'Job');
    const listed = await service(server).listDatabaseRows(FILE, {}, fixture.sheetId('Jobs'), { columnIds: [jobColumn] });

    expect(listed.rows).toHaveLength(1);
    expect(Object.keys(listed.rows[0].values)).toEqual([jobColumn]);
    expect(listed.base_version_id).toBe(v1);
  });

  // risk: data accuracy -- plain range writes must not corrupt the database internals
  it.each([
    ['the hidden row id column', 'id'],
    ['the very-hidden schema sheet', 'schema'],
    ['an ordinary typed data cell', 'data'],
  ])('blocks files_sheet_write_range into %s', async(_label, target) => {
    const sheet = target === 'schema' ? SHEET_DB_SCHEMA_SHEET : 'Jobs';
    const col = target === 'schema' ? 0 : fixture.headerCol('Jobs', target === 'data' ? 'Job' : SHEET_DB_ROW_ID_HEADER);
    const cell = `${ String.fromCharCode(65 + col) }2`;
    const write = service(server).writeRange(FILE, {}, v1, sheet, cell, [['hijack']]);

    await expect(write).rejects.toThrow(/files_sheetdb_/);
    expect(server.uploads).toHaveLength(0);
  });
});

describe.skipIf(!core.built || sheetDbTools.length === 0)('files_sheetdb_* tools validate input (C12)', () => {
  // Story: an agent can do everything a person can, and every change is a version that can be undone
  // Asked: 2026-12-30 · Source: Feature Brief C (C12)
  // Catches: a write tool that saves without a base version, or silently accepts a malformed call
  const writeTools = () => sheetDbTools.filter(manifest => 'base_version_id' in (manifest.schemaDef ?? {}));

  it('has a base_version_id on every write tool', () => {
    const writes = sheetDbTools.filter(manifest => (manifest.operationTypes ?? []).some(type => type !== 'read') && manifest.name !== 'files_sheetdb_undo');

    expect(writes.length).toBeGreaterThan(0);
    for (const manifest of writes) expect(Object.keys(manifest.schemaDef ?? {}), manifest.name).toContain('base_version_id');
  });

  // risk: data accuracy -- no write without the version it started from
  it.each(writeTools().map(manifest => [manifest.name, manifest]))('%s refuses a call without base_version_id and writes nothing', async(_name, manifest) => {
    const server = new VersionedFilesServer();
    const workbook = BrightlineJobsWorkbook.typed(core);

    server.seed(FILE, PATH, workbook.bytes);
    const tool = await worker(manifest as ToolManifest, server);
    const result = await outcome(tool.call({ file_id: FILE, sheet_id: workbook.sheetId('Jobs') }));

    expect(result.success).toBe(false);
    expect(server.uploads).toHaveLength(0);
    expect(server.textFiles.size).toBe(0);
  });

  // Catches: a request_id replayed from a stale base (an agent retry) adding a duplicate row
  // risk: data accuracy -- the same requestId across saves or after a replay yields exactly one row (C7)
  it('adds a row end to end through files_sheetdb_add_row and is idempotent on request_id, even replayed from a stale base', async() => {
    const manifest = sheetDbTools.find(candidate => candidate.name === 'files_sheetdb_add_row');

    expect(manifest).toBeDefined();
    const server = new VersionedFilesServer();
    const workbook = BrightlineJobsWorkbook.typed(core);
    const v1 = server.seed(FILE, PATH, workbook.bytes);
    const tool = await worker(manifest!, server);
    const input = (base: string) => ({ file_id: FILE, base_version_id: base, sheet_id: workbook.sheetId('Jobs'), values: workbook.values('Jobs', { Job: 'Quote: patio' }), request_id: 'quote-patio-1' });
    const first = await outcome(tool.call(input(v1)));

    expect(first.success, first.error).toBe(true);
    const v2 = server.current(FILE).id;
    const second = await outcome(tool.call(input(v2)));
    const stale = await outcome(tool.call(input(v1)));
    const saved = BrightlineJobsWorkbook.open(core, server.current(FILE).bytes);

    expect(second.success).toBe(true);
    expect(stale.success, stale.error).toBe(true);
    expect(saved.db.countRows(saved.sheetId('Jobs'))).toBe(1);
  });

  // Catches: tools that pass every spec with an injected core but say "not wired" in the real app
  it('ships files_sheetdb_describe wired to the database core', async() => {
    const manifest = sheetDbTools.find(candidate => candidate.name === 'files_sheetdb_describe');
    const server = new VersionedFilesServer();
    const workbook = BrightlineJobsWorkbook.typed(core);

    server.seed(FILE, PATH, workbook.bytes);
    const result = await outcome((await worker(manifest!, server, false)).call({ file_id: FILE }));

    expect(result.success, result.error).toBe(true);
    expect(JSON.stringify(result.result)).toContain(workbook.sheetId('Jobs'));
  });

  // Story (C12): every agent change can be undone with Files restore
  it('undoes to the previous version through files_sheetdb_undo', async() => {
    const manifest = sheetDbTools.find(candidate => candidate.name === 'files_sheetdb_undo');

    expect(manifest).toBeDefined();
    const server = new VersionedFilesServer();
    const workbook = BrightlineJobsWorkbook.typed(core);
    const v1 = server.seed(FILE, PATH, workbook.bytes);
    const changed = workbook.reopen();

    changed.addRow('Jobs', { Job: 'Mistake' }, AGENT);
    const v2 = server.writeBehindTheAgentsBack(FILE, changed.save());
    const result = await outcome((await worker(manifest!, server)).call({ file_id: FILE, expected_version_id: v2 }));

    expect(result.success, result.error).toBe(true);
    expect(server.current(FILE).bytes.equals(server.history(FILE).find(entry => entry.id === v1)!.bytes)).toBe(true);
    expect(server.current(FILE).id).not.toBe(v1);
  });
});
