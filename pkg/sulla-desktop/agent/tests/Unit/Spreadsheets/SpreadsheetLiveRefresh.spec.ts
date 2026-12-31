// SPDX-License-Identifier: GPL-2.0-or-later
import { expect, it } from 'vitest';

import { SpreadsheetLiveRefreshController, type SpreadsheetRemoteUpdate } from '../../../../pages/files/spreadsheet/SpreadsheetLiveRefreshController';
import { SpreadsheetFileGateway, type SpreadsheetFileChange, type SpreadsheetFileIoPort } from '../../../../pages/files/spreadsheet/io/SpreadsheetFileGateway';

async function fixture(dirty = false) {
  let notify:(change:SpreadsheetFileChange) => void = () => undefined;
  let version = 'v1';
  let local = dirty ? 'local edits' : '';
  let update:SpreadsheetRemoteUpdate | null = null;
  let location = '';
  const port:SpreadsheetFileIoPort = {
    read:async() => ({ bytes:new Uint8Array(), version, name:'test.csv', size:0, mime:'text/csv' }),
    save:async() => ({ conflict:{ currentVersion:'v2' } }),
    watch:(_ref, _base, listener) => {
      notify = listener;
      return { ready:Promise.resolve(), dispose:() => undefined };
    },
  };
  const gateway = new SpreadsheetFileGateway(port);
  const controller = new SpreadsheetLiveRefreshController(gateway, {
    fileLocationChanged:(path,collection) => { location = collection + '/' + path; },
    currentVersionId:() => version,
    hasUnsavedEdits:() => !!local,
    reloadLatest:async(next, discard) => {
      if (local && !discard) return false;
      version = next;
      local = '';
      return true;
    },
    setRemoteUpdate:next => { update = next },
    setNotice:() => undefined,
  });
  const ref = { fileId:'synthetic', collectionId:'synthetic', path:'test.csv' };
  await gateway.read(ref);
  controller.connect(ref);
  return { controller, notifyLocation:() => notify({currentVersion:'v1',path:'renamed.csv',collectionId:'moved'}), notify:(next:string) => notify({ currentVersion:next }), state:() => ({ version, local, update, location }) };
}

// Story: Jonathon sees agent edits in a clean open spreadsheet
// Asked: 2026-12-30 · Source: Feature Brief B (B15)
// Catches: remote Files versions being ignored instead of reloaded
it('reloads a clean sheet on a new version', async() => {
  const f = await fixture();
  f.notify('v2');
  await Promise.resolve();
  expect(f.state()).toMatchObject({ version:'v2', update:{ refreshed:true, hasLocalEdits:false } });
  f.controller.close();
});

// Story: Jonathon keeps local edits until explicitly choosing the remote version
// Asked: 2026-12-30 · Source: Feature Brief B (B15)
// Catches: a remote update silently discarding local changes or Keep mine clearing conflict protection
it('keeps dirty edits and loads remote only on explicit choice', async() => {
  const f = await fixture(true);
  f.notify('v2');
  expect(f.state()).toMatchObject({ version:'v1', local:'local edits', update:{ hasLocalEdits:true, versionId:'v2' } });
  f.controller.keepMine();
  expect(f.state().local).toBe('local edits');
  expect(f.state().update?.hasLocalEdits).toBe(true);
  await f.controller.reloadRemote();
  expect(f.state()).toMatchObject({ version:'v2', local:'', update:{ refreshed:true } });
  f.controller.close();
});

// Story: Jonathon's own saves don't create a spurious remote-update conflict
// Asked: 2026-12-30 · Source: Feature Brief B (B15)
// Catches: a save notification racing the save result and showing a conflict banner
it('suppresses the own-save notification but retains stale-save conflicts', async() => {
  const f = await fixture(true);
  f.controller.onSaveSnapshot({ status:'saving', label:'Saving…', versionId:'v1' });
  f.notify('v2');
  f.controller.onSaveSnapshot({ status:'saved', label:'Saved', versionId:'v2' });
  expect(f.state().update).toBeNull();
  f.controller.onSaveSnapshot({ status:'conflict', label:'Conflict', versionId:'v1', conflict:{ currentVersion:'v3' } });
  expect(f.state()).toMatchObject({ local:'local edits', version:'v1', update:{ versionId:'v3', hasLocalEdits:true } });
  f.controller.close();
});

// Story: Jonathon can rename an open spreadsheet without losing its location
// Asked: 2026-12-30 · Source: Feature Brief B B11/B15; review fixtures 2026-12-31
// Catches: a same-version location event ignored by the open tab
it('updates the tab location on a same-version move without discarding edits', async() => {
  const f = await fixture(true);
  f.notifyLocation();
  expect(f.state()).toMatchObject({location:'moved/renamed.csv',version:'v1',local:'local edits',update:null});
  f.controller.close();
});
