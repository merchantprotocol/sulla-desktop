// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
/**
 * Story D3 (Jonathon, 2026-12-31, live acceptance A + B): opening or reading an old .xls names the
 * file and says, in plain words, "Old .xls format isn't supported. Save it as .xlsx in Excel or
 * Numbers". It never shows an internal Files id. Nothing is written.
 *
 * Paths under test: the agent sheet tools (SpreadsheetAgentService, where live acceptance saw
 * "Files item 699426b0-… is not a supported …"), the OOXML codec refusal, and the grid's open path
 * (SpreadsheetEditorController) for legacy bytes carrying a workbook name.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { SpreadsheetA1RangeParser } from '../../../tools/files/spreadsheet/SpreadsheetA1RangeParser';
import { SpreadsheetAgentService, type SpreadsheetFilesPort } from '../../../tools/files/spreadsheet/SpreadsheetAgentService';
import { UniverSpreadsheetFormulaEvaluator } from '../../../tools/files/spreadsheet/UniverSpreadsheetFormulaEvaluator';
import { SpreadsheetCodecRegistry } from '../../../../pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { SpreadsheetEditorController, type SpreadsheetEditorSnapshot } from '../../../../pages/files/spreadsheet/SpreadsheetEditorController';
import { SpreadsheetFileGateway, type SpreadsheetFileIoPort } from '../../../../pages/files/spreadsheet/io/SpreadsheetFileGateway';
import { SpreadsheetSaveSchedulerFactory } from '../../../../pages/files/spreadsheet/io/SpreadsheetSaveSchedulerFactory';
import type { SpreadsheetUniverSessionFactory } from '../../../../pages/files/spreadsheet/SpreadsheetUniverSessionFactory';
import { CsvSpreadsheetCodec } from '../../../../shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '../../../../shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';
import { InMemorySpreadsheetFiles } from '../../Support/Spreadsheets/InMemorySpreadsheetFiles';

const legacyBytes = () => new Uint8Array(readFileSync(path.join(__dirname, 'fixtures', 'refuse', 'SampleSS.xls')));
const PLAIN_REASON = /old \.xls format isn't supported\. save it as \.xlsx in excel or numbers/iu;
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

class AgentToolBench {
  readonly files = new InMemorySpreadsheetFiles();
  readonly service = new SpreadsheetAgentService(
    this.files.port as unknown as SpreadsheetFilesPort,
    new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
    new SpreadsheetA1RangeParser(),
    new UniverSpreadsheetFormulaEvaluator(),
  );

  /** Stores the file under an id shaped like the real Files ids, so a leak is detectable. */
  add(filePath: string) {
    return this.files.add(filePath, legacyBytes(), { id: '699426b0-1c2d-4e5f-8a9b-0c1d2e3f4a5b' });
  }

  async refusal(call: () => Promise<unknown>): Promise<string> {
    const outcome = await call().then(() => undefined, (error: unknown) => error);

    expect(outcome, 'the tool must refuse, not succeed').toBeInstanceOf(Error);

    return (outcome as Error).message;
  }
}

// Story: Jonathon's spreadsheet shell receives the current database actor in its reactive snapshot.
// Asked: 2026-12-30 · Source: Feature Brief C (C28) and approved spreadsheet shell behavior
// Catches: the database actor being available only internally, leaving edits with stale or missing identity.
it('publishes the database actor after opening a workbook', async() => {
  const actor = { kind:'agent' as const, id:'sulla-agent', name:'Sulla' };
  const bytes = new OoxmlSpreadsheetCodec().create('xlsx');
  const port: SpreadsheetFileIoPort = {
    read: async() => ({ bytes, version:'v1', name:'Jobs.xlsx', size:bytes.byteLength, mime:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
    save: async() => ({ version:'v2' }),
    watch: () => ({ ready:Promise.resolve(), dispose:() => undefined }),
  };
  const grid = {
    setDarkMode: () => undefined,
    filterSnapshot: () => ({ enabled:false, active:false, visibleRows:0, totalRows:0, selectedColumn:0, selectedColumnLabel:'Column A', selectedColumnNumeric:false, columns:[] }),
    dispose: () => undefined,
  };
  const controller = new SpreadsheetEditorController(
    { fileId:'file-1', collectionId:'collection-1', path:'Jobs.xlsx', name:'Jobs.xlsx' },
    new SpreadsheetFileGateway(port),
    new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
    { create:() => grid } as unknown as SpreadsheetUniverSessionFactory,
    new SpreadsheetSaveSchedulerFactory(),
    () => undefined,
    undefined,
    { current:async() => actor } as never,
  );

  await controller.open(document.createElement('div'));

  expect(controller.snapshot.databaseActor).toEqual(actor);
  controller.dispose();
});

describe('D3 · old .xls refusal names the file and gives a plain reason', () => {
  // risk: data accuracy — an agent reports an opaque id instead of what to do
  it.each([
    ['read_range', (bench: AgentToolBench, id: string) => bench.service.readRange(id, {}, undefined, 'A1')],
    ['list_sheets', (bench: AgentToolBench, id: string) => bench.service.listSheets(id, {})],
  ])('agent %s on SampleSS.xls names the file, explains, and never shows the Files id', async(_tool, call) => {
    const bench = new AgentToolBench();
    const file = bench.add('Old files/SampleSS.xls');
    const message = await bench.refusal(() => call(bench, file.id));

    expect(message).toContain('SampleSS.xls');
    expect(message).toMatch(PLAIN_REASON);
    expect(message).not.toContain(file.id);
    expect(message).not.toMatch(UUID);
  });

  // risk: irreversible side effect — a refused write must not create a version
  it('agent write_range on SampleSS.xls is refused the same way and uploads nothing', async() => {
    const bench = new AgentToolBench();
    const file = bench.add('Old files/SampleSS.xls');
    const message = await bench.refusal(() => bench.service.writeRange(file.id, {}, file.versions[0].id, undefined, 'A1', [['x']]));

    expect(message).toContain('SampleSS.xls');
    expect(message).toMatch(PLAIN_REASON);
    expect(message).not.toMatch(UUID);
    expect(bench.files.requests.filter(request => request.method === 'PUT')).toEqual([]);
    expect(file.versions).toHaveLength(1);
  });

  // risk: data accuracy — legacy bytes behind a modern name are still recognised and explained
  it('legacy bytes saved under an .xlsx name are refused with the file name and the plain reason', async() => {
    const bench = new AgentToolBench();
    const file = bench.add('Old files/SampleSS.xlsx');
    const message = await bench.refusal(() => bench.service.readRange(file.id, {}, undefined, 'A1'));

    expect(message).toContain('SampleSS.xlsx');
    expect(message).toMatch(PLAIN_REASON);
    expect(message).not.toMatch(UUID);
  });

  it('the codec classifies .xls bytes as legacy-xls with the plain reason', () => {
    for (const name of ['SampleSS.xls', 'SampleSS.xlsx', 'SAMPLE.XLS']) {
      const opened = new OoxmlSpreadsheetCodec().open(legacyBytes(), name);

      expect(opened.ok, name).toBe(false);
      if (opened.ok) continue;
      expect(opened.refusal.reason, name).toBe('legacy-xls');
      expect(opened.refusal.message, name).toMatch(PLAIN_REASON);
    }
  });

  // risk: data accuracy — the grid's own refusal must tell the human which file and what to do
  it('the grid open path for legacy bytes shows the file name and the plain reason, and builds no grid', async() => {
    const snapshots: SpreadsheetEditorSnapshot[] = [];
    let gridsCreated = 0;
    const port: SpreadsheetFileIoPort = {
      read:  async() => ({ bytes: legacyBytes(), version: 'v1', name: 'SampleSS.xlsx', size: legacyBytes().byteLength, mime: '' }),
      save:  async() => { throw new Error('a refused file must never be saved'); },
      watch: () => ({ ready: Promise.resolve(), dispose: () => undefined }),
    };
    const grids = { create: () => { gridsCreated++; throw new Error('no grid for a refused file'); } } as unknown as SpreadsheetUniverSessionFactory;
    const documentFile = { fileId: '699426b0-1c2d-4e5f-8a9b-0c1d2e3f4a5b', collectionId: 'collection-1', path: 'Old files/SampleSS.xlsx', name: 'SampleSS.xlsx' };
    const controller = new SpreadsheetEditorController(
      documentFile as never,
      new SpreadsheetFileGateway(port),
      new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]),
      grids,
      new SpreadsheetSaveSchedulerFactory(),
      snapshot => snapshots.push(snapshot),
    );

    await controller.open(document.createElement('div'));
    const shown = controller.snapshot;

    expect(shown.loading).toBe(false);
    expect(shown.error).toMatch(PLAIN_REASON);
    // The human sees which file: in the message, or in the editor title, which SpreadsheetEditorShell.vue
    // renders as `state.fileName || documentFile.path.split('/').at(-1)` beside the error alert.
    const title = shown.fileName || documentFile.path.split('/').at(-1);

    expect(`${ shown.error } ${ title }`).toContain('SampleSS.xlsx');
    expect(shown.error).not.toMatch(UUID);
    expect(gridsCreated).toBe(0);
    controller.dispose();
  });
});
