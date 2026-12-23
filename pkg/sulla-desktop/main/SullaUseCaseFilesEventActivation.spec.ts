// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { SullaUseCaseFiles } from './sullaUseCaseFiles';

vi.mock('electron', () => ({ Notification:{ isSupported:() => false } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: {
  queryOne: vi.fn(async() => null),
  query: vi.fn(async() => []),
  getClient: vi.fn(async() => ({ query:vi.fn(async() => ({ rows:[{ locked:true }] })), release:vi.fn() })),
  transaction: vi.fn(async(work:(client:any) => Promise<unknown>) => work({ query:vi.fn(async() => ({ rows:[] })) })),
} }));
vi.mock('@pkg/main/marketplace/databaseInstaller', () => ({
  bundleToArtifact: (_kind:string, files:Record<string, string | { encoding:'base64'; content:string }>) => {
    const routine = files['routine.yaml'];
    return { manifest:JSON.parse(typeof routine === 'string' ? routine : Buffer.from(routine?.content ?? '', 'base64').toString('utf8')) };
  },
  refreshRuntimeCatalogs: vi.fn(async() => undefined),
}));

// Story: Journal moves resolve both the old file mapping and new package path without duplicate projection
// Asked: 2026-12-23 · Source: PR #4411 A12 scenarios 5 and 8
// Catches: move-out leaving the old package active, move-in missing the new identity, or duplicate journal rows projecting twice
it('activates old and new package identities once from safe journal summaries', async() => {
  const service = new SullaUseCaseFiles(async() => new Response('{}'));
  (service as any).migrationRepository = {
    listLinkedPackages:vi.fn(async(fileIds:string[]) => {
      expect(fileIds).toEqual(['file-1']);
      return [{ type:'agents', slug:'old-agent' }];
    }),
  };
  const activate = vi.spyOn(service, 'activatePackageFromFilesChange').mockResolvedValue(undefined);

  await (service as any).activateChangedPackages('home', [
    { seq:'1', fileId:'file-1', path:'Use Cases/agents/new-agent/agent.json' },
    { seq:'2', fileId:'file-1', path:'Use Cases/agents/new-agent/prompt.md' },
  ]);

  expect(activate.mock.calls.map(([, identity]) => identity.key)).toEqual(['agents/old-agent', 'agents/new-agent']);
  service.stop();
});

function routineService(request:any, workflowProjection:any) {
  const migrationRepository = {
    hasIncompleteExport:vi.fn(async() => false),
    isExportedVersion:vi.fn(async() => false),
  };
  const schedule = { archiveWorkflow:vi.fn(async() => undefined), refresh:vi.fn(async() => undefined) };
  return new SullaUseCaseFiles(request, undefined, undefined, undefined, migrationRepository as any, schedule, workflowProjection as any);
}

// risk: disk — unchanged projection retries must not refetch immutable published content.
it('does not reread an unchanged workflow package, but reindexes a newly published version', async() => {
  const rows = [
    { id:'workflow-file', path:'Use Cases/workflows/daily/routine.yaml', published_version_id:'v1' },
    { id:'workflow-readme', path:'Use Cases/workflows/daily/README.md', published_version_id:'v1' },
  ];
  let body = JSON.stringify({ name:'Daily', nodes:[], edges:[] });
  const contentReads:string[] = [];
  const request = vi.fn(async(endpoint:string) => {
    const url = new URL(endpoint, 'http://files.local');
    if (url.pathname !== '/v1/local/system-areas/use-case-content') throw new Error(`Unexpected request ${ endpoint }`);
    contentReads.push(url.searchParams.get('versionId')!);
    return new Response(body);
  });
  let indexedVersion:string | undefined;
  const workflowProjection = {
    isVersionIndexed:vi.fn(async(_slug:string, _fileId:string, versionId:string) => indexedVersion === versionId),
    upsert:vi.fn(async(_client:any, input:{ versionId:string }) => { indexedVersion = input.versionId }),
  };
  const service = routineService(request, workflowProjection);
  const activate = (service as any).activate.bind(service);

  await activate('workflows', 'daily', rows);
  await activate('workflows', 'daily', rows);
  expect(contentReads).toEqual(['v1', 'v1']);
  expect(workflowProjection.upsert).toHaveBeenCalledTimes(1);

  rows[1].published_version_id = 'v2';
  body = JSON.stringify({ name:'Daily', nodes:[{ id:'new-step' }], edges:[] });
  await activate('workflows', 'daily', rows);
  expect(contentReads).toEqual(['v1', 'v1', 'v2']);
  expect(workflowProjection.upsert).toHaveBeenCalledTimes(2);

  rows[0].published_version_id = 'v2';
  await activate('workflows', 'daily', rows);
  expect(contentReads).toEqual(['v1', 'v1', 'v2', 'v2']);
  expect(workflowProjection.upsert).toHaveBeenCalledTimes(3);
});

// risk: disk — unchanged invalid packages must not re-fetch content or duplicate error audits per retry.
it('logs an identical path/version indexing error only once across repeated passes', async() => {
  const rows = [{ id:'workflow-file', path:'Use Cases/workflows/broken/routine.yaml', published_version_id:'v1' }];
  const contentReads:string[] = [];
  const audits = vi.fn(async() => new Response(null, { status:204 }));
  const request = vi.fn(async(endpoint:string) => {
    const url = new URL(endpoint, 'http://files.local');
    if (url.pathname === '/v1/local/system-areas/use-case-content') {
      contentReads.push(url.searchParams.get('versionId')!);
      return new Response(JSON.stringify({ name:'Broken', nodes:'not-an-array' }));
    }
    if (url.pathname === '/v1/local/system-areas/audit') return audits();
    throw new Error(`Unexpected request ${ endpoint }`);
  });
  const workflowProjection = {
    isVersionIndexed:vi.fn(async() => false),
    upsert:vi.fn(async() => undefined),
  };
  const service = routineService(request, workflowProjection);
  const groups = new Map([['workflows/broken', rows]]);

  await (service as any).projectPublishedDefinitions(groups, false);
  await (service as any).projectPublishedDefinitions(groups, false);

  expect(contentReads).toEqual(['v1']);
  expect(audits).toHaveBeenCalledTimes(1);

  rows[0].published_version_id = 'v2';
  await (service as any).projectPublishedDefinitions(groups, false);
  expect(contentReads).toEqual(['v1', 'v2']);
  expect(audits).toHaveBeenCalledTimes(2);
});
