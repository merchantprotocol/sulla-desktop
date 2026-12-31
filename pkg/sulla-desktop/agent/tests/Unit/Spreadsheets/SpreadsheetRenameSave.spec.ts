// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it, vi } from 'vitest';
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer:{} }));
import { DesktopSpreadsheetFileIoPort } from '../../../../pages/files/spreadsheet/io/DesktopSpreadsheetFileIoPort';

// Story: Jonathon can save an open spreadsheet after Files moves or renames it
// Asked: 2026-12-30 · Source: Feature Brief B B11/B15; review fixtures 2026-12-31
// Catches: writing a stale path or collection instead of the current fileId location
it('saves exact bytes at the current metadata location and keeps the base version', async() => {
  let uploaded:unknown;
  const ipc = {
    invoke:async(channel:string, request:unknown) => {
      if (channel === 'sulla-files:metadata') {
        expect(request).toEqual({fileId:'synthetic'});
        return {path:'new/name.xlsx',collection_id:'new-collection'};
      }
      if (channel === 'sulla-files:spreadsheet-save-bytes') {
        uploaded = request;
        return {version:'v2'};
      }
      throw new Error('Unexpected IPC channel '+channel);
    },
  };
  const port = new DesktopSpreadsheetFileIoPort(ipc as unknown as ConstructorParameters<typeof DesktopSpreadsheetFileIoPort>[0]);
  const bytes = Uint8Array.from([0,255,80,75]);
  const ref = {fileId:'synthetic',collectionId:'old-collection',path:'old.xlsx'};
  expect(await port.save(ref,bytes,'v1')).toEqual({version:'v2'});
  expect(uploaded).toMatchObject({fileId:'synthetic',collectionId:'new-collection',path:'new/name.xlsx',baseVersionId:'v1',data:bytes});
  expect(ref).toMatchObject({collectionId:'new-collection',path:'new/name.xlsx'});
});
