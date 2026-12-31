// SPDX-License-Identifier: GPL-2.0-or-later
/**
 * Story (Jonathon, 2026-12-30, Feature Brief B, B15): an agent reads and writes the real sheet
 * data, and never silently overwrites a newer version. Only Files HTTP is faked.
 */
import { describe, expect, it, vi } from 'vitest';

import { SpreadsheetA1RangeParser } from '@pkg/agent/tools/files/spreadsheet/SpreadsheetA1RangeParser';
import { SpreadsheetAgentService } from '@pkg/agent/tools/files/spreadsheet/SpreadsheetAgentService';
import { SpreadsheetCodecRegistry } from '@pkg/pages/files/spreadsheet/SpreadsheetCodecRegistry';
import { CsvSpreadsheetCodec } from '@pkg/shared/spreadsheet/csv/CsvSpreadsheetCodec';
import { OoxmlSpreadsheetCodec } from '@pkg/shared/spreadsheet/ooxml/OoxmlSpreadsheetCodec';

vi.mock('@pkg/agent/files/containerClient', () => ({
  FilesHttpError: class extends Error {
    constructor(readonly status: number, message: string, readonly code?: string, readonly currentVersionId?: string) {
      super(message);
    }
  },
}));

const codecs = new SpreadsheetCodecRegistry([new CsvSpreadsheetCodec(), new OoxmlSpreadsheetCodec()]);

/** One stored file; remembers every upload. */
class Files {
  readonly uploads: { url: URL; bytes: Buffer }[] = [];

  constructor(private readonly name: string, private readonly content: Uint8Array) {}

  agentFilesJson = async(): Promise<any> => (
    { collection_id: 'collection-1', current_version_id: 'v2', path: `Budget/${ this.name }`, mime: 'text/plain' });

  agentFilesRequest = async(endpoint: string, _input: unknown, init?: RequestInit): Promise<Response> => {
    if (init?.method !== 'PUT') return new Response(Buffer.from(this.content));
    this.uploads.push({ url: new URL(endpoint, 'https://files.invalid'), bytes: Buffer.from(init.body as Uint8Array) });

    return new Response(JSON.stringify({ current_version_id: 'v3' }), { status: 201 });
  };

  get service() {
    return new SpreadsheetAgentService(this, codecs, new SpreadsheetA1RangeParser());
  }
}

describe.each(['q1.csv', 'q1.xlsx'])('agent sheet tools on %s', (name) => {
  const stored = () => {
    const codec = codecs.forFileName(name);
    const opened = codec.open(codecs.createNewFile(name), name);

    if (!opened.ok) throw new Error(opened.refusal.message);
    const sheetId = opened.document.sheets[0].id;

    opened.document.apply([{ op: 'set-cell', sheetId, address: { row: 0, col: 0 }, input: '00123' }]);
    const saved = opened.document.save();

    if (!saved.ok) throw new Error('fixture could not be saved');

    return new Files(name, saved.bytes);
  };

  it('writes against the version it read and the new bytes read back', async() => {
    const files = stored();

    await expect(files.service.readRange('file-1', {}, undefined, 'A1')).resolves.toMatchObject({
      base_version_id: 'v2', values: [[{ value: { kind: 'text', text: '00123' } }]],
    });
    await expect(files.service.writeRange('file-1', {}, 'v2', undefined, 'B1', [['42']]))
      .resolves.toMatchObject({ status: 'saved', version_id: 'v3' });

    expect(files.uploads).toHaveLength(1);
    expect(files.uploads[0].url.searchParams.get('baseVersionId')).toBe('v2');
    const reread = new Files(name, files.uploads[0].bytes);

    await expect(reread.service.readRange('file-1', {}, undefined, 'A1:B1')).resolves.toMatchObject({
      // CSV holds only text; Excel keeps a typed number as a number.
      values: [[{ value: { text: '00123' } }, { value: name.endsWith('.csv') ? { text: '42' } : { value: 42 } }]],
    });
  });

  it('refuses a write from a stale version and uploads nothing', async() => {
    const files = stored();

    await expect(files.service.writeRange('file-1', {}, 'v1', undefined, 'B1', [['42']]))
      .resolves.toMatchObject({ status: 'conflict', current_version_id: 'v2' });
    expect(files.uploads).toHaveLength(0);
  });
});
