// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { CollectionSyncRoutes } from '../src/routes/CollectionSyncRoutes.js';

function routeFixture(changes:unknown[][], notified:boolean) {
  let handler:Function = () => undefined;
  const app = { get:vi.fn((path:string, value:Function) => { if (path.endsWith('/journal')) handler = value }) };
  const changedPaths = vi.fn(async() => changes.shift() ?? []);
  const cancel = vi.fn();
  const wait = vi.fn(async() => ({ completion:Promise.resolve(notified), cancel }));
  const access = {
    identity:vi.fn(), requireCollection:vi.fn(async() => undefined), requireFile:vi.fn(), visibleVersion:vi.fn(),
  };
  const routes = new CollectionSyncRoutes({} as never, access as never, {
    changedPaths, journalHead:vi.fn(), journalEntries:vi.fn(), purgeTombstones:vi.fn(),
  } as never, { wait } as never);
  routes.register(app as never);
  return { handler, changedPaths, wait, cancel };
}

function response() {
  const value = { destroyed:false, once:vi.fn(), json:vi.fn() };
  return value;
}

// Story: Files caps journal waits at 25 seconds and performs no database query during an idle parked wait
// Asked: 2026-12-23 · Source: PR #4411 A12 scenario 6
// Catches: the old one-second query loop returning or an unbounded client wait pinning a request
it('caps waitMs and returns the same cursor after timeout without a second journal query', async() => {
  const fixture = routeFixture([[]], false);
  const reply = response();
  await fixture.handler({ params:{ id:'home' }, query:{ after:'41', changesOnly:'true', waitMs:'999999' } }, reply, vi.fn());

  expect(fixture.wait).toHaveBeenCalledWith('home', 25_000);
  expect(fixture.changedPaths).toHaveBeenCalledTimes(1);
  expect(reply.json).toHaveBeenCalledWith({ seq:'41', paths:[], fileIds:[], more:false });
  expect(fixture.cancel).toHaveBeenCalled();
});

// Story: A journal notification wakes the parked request and returns only safe path and file-ID summaries
// Asked: 2026-12-23 · Source: PR #4411 A12 scenario 6
// Catches: notifications not rechecking the journal or serialized/protected journal data leaking to subscribers
it('rechecks once after notification and returns safe change summaries', async() => {
  const fixture = routeFixture([[], [
    { seq:'42', path:'Use Cases/agents/alpha/agent.json', file_id:'file-1' },
    { seq:'43', path:'.sulla/private.json', file_id:'secret' },
  ]], true);
  const reply = response();
  await fixture.handler({ params:{ id:'home' }, query:{ after:'41', changesOnly:'true', waitMs:'25000' } }, reply, vi.fn());

  expect(fixture.changedPaths).toHaveBeenCalledTimes(2);
  expect(reply.json).toHaveBeenCalledWith({
    seq:'43', paths:['Use Cases/agents/alpha/agent.json'], fileIds:['file-1'], more:false,
  });
});
