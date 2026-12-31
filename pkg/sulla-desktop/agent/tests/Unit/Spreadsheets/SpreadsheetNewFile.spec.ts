// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story (Jonathon, 2026-12-30, Feature Brief B, B1): New -> Spreadsheet gives a CSV or Excel file
 * that opens ready to type in.
 */
import { nextTick } from 'vue';
import { describe, expect, it } from 'vitest';

import { FilesBrowserCreation } from '@pkg/pages/files/browser/FilesBrowserCreation';
import { CsvSpreadsheetCodec } from '@pkg/shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';

describe.each(['xlsx', 'csv'] as const)('New spreadsheet (%s)', (format) => {
  it('creates a file the editor can open', async() => {
    const created: { path: string; bytes?: Uint8Array }[] = [];
    const browser = {
      state: {
        currentPath: { value: '' },
        busy:        { value: false },
        loading:     { value: false },
        section:     { value: 'files' },
        props:       { dataSource: { createFile: async(path: string, bytes?: Uint8Array) => { created.push({ path, bytes }) } } },
      },
      location:  { readOnlyArea: { value: false }, activeFiles: { value: [] } },
      refresher: { runMutation: async(change: () => Promise<void>) => { await change(); return true } },
    };
    const creation = new FilesBrowserCreation(browser as any);
    const done = creation.newSpreadsheet('');
    const prompt = creation.namePrompt.value!;

    await nextTick();
    prompt.format = format;
    prompt.resolve('Budget');
    await done;

    expect(created.map(file => file.path)).toEqual([`Budget.${ format }`]);
    const codec = format === 'csv' ? new CsvSpreadsheetCodec() : new OoxmlSpreadsheetCodec();

    expect(codec.open(created[0].bytes ?? new Uint8Array(0), `Budget.${ format }`)).toMatchObject({ ok: true });
  });
});
