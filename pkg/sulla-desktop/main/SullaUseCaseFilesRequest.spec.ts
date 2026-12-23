// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { SullaUseCaseFilesRequest } from './SullaUseCaseFilesRequest';
import { SullaUseCaseFiles } from './sullaUseCaseFiles';

const { db } = vi.hoisted(() => ({ db:{ query:vi.fn(), queryOne:vi.fn(), transaction:vi.fn() } }));

vi.mock('electron', () => ({ Notification:{ isSupported:() => false } }));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient:db }));
vi.mock('@pkg/agent/database/repositories/UseCaseRemovalRepository', () => ({ UseCaseRemovalRepository:class { listRemoved = vi.fn().mockResolvedValue([]) } }));
vi.mock('@pkg/agent/services/SkillDefinitionService', () => ({ hashSkillContent:vi.fn(), parseSkillMarkdown:vi.fn() }));
vi.mock('@pkg/agent/memory/MemoryPackLoader', () => ({ installMemoryPackForSkill:vi.fn(), listPacks:vi.fn().mockResolvedValue([]), uninstallPack:vi.fn() }));
vi.mock('@pkg/agent/database/registry/SkillsRegistry', () => ({ skillsRegistry:{ invalidate:vi.fn() } }));
vi.mock('@pkg/main/marketplace/databaseInstaller', () => ({ bundleToArtifact:() => ({ kind:'agent', manifest:{}, files:{} }) }));
vi.mock('@pkg/main/marketplace/databaseArtifacts', () => ({ readDatabaseArtifact:vi.fn() }));
vi.mock('@pkg/utils/logging', () => ({ default:{ background:{ warn:vi.fn() } } }));

describe('SullaUseCaseFilesRequest', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    db.queryOne.mockResolvedValue({ initial_export_completed_at:'already-exported' });
    db.query.mockResolvedValue([]);
  });

  it('retries local system-area access through the service credential path when credentials become available', async() => {
    // risk: published Use Cases never activate if /v1/local/* is sent without Files service authority
    let serviceCredential:string | undefined;
    const ordinary = vi.fn(async() => new Response('wrong auth path', { status: 401 }));
    const local = vi.fn(async() => serviceCredential
      ? new Response(JSON.stringify([{ id:'home', systemArea:'' }]), { status:200, headers:{ 'content-type':'application/json' } })
      : new Response('unauthorized local request', { status:401 }));
    const request = new SullaUseCaseFilesRequest(ordinary, local);

    expect((await request.send('/v1/local/system-areas')).status).toBe(401);
    serviceCredential = 'available-after-vault-unlock';
    const areas = await request.send('/v1/local/system-areas');

    expect(areas.status).toBe(200);
    expect(await areas.json()).toEqual([{ id:'home', systemArea:'' }]);
    expect(local).toHaveBeenCalledTimes(2);
    expect(ordinary).not.toHaveBeenCalled();
    expect((await request.send('/v1/files?collectionId=home&path=Use%20Cases')).status).toBe(401);
    expect(ordinary).toHaveBeenCalledTimes(1);
  });

  it('gives scan requests an extended timeout and identifies the endpoint when transport fails', async() => {
    // risk: published Use Cases never activate when large listings/previews exceed the generic Files timeout
    const request = vi.fn(async(_endpoint:string, init?:RequestInit) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      throw new DOMException('aborted', 'TimeoutError');
    });
    const scanner = new SullaUseCaseFiles(request);

    await expect((scanner as any).areas()).rejects.toThrow('Files request /v1/local/system-areas failed: aborted');
    expect(request).toHaveBeenCalledTimes(1);
    scanner.stop();
  });

  // Story: Startup reconciliation retries a Files 401, then stops full-scanning after recovery
  // Asked: 2026-12-23 · Source: PR #4411 A12 scenario 2
  // Catches: one boot-time Files outage permanently preventing activation or leaving a periodic full scan behind
  it('retries startup reconciliation after local Files credentials become available and stops after success', async() => {
    vi.useFakeTimers();
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // risk: published Use Cases never activate because one boot-time 401 permanently prevents indexing
    let serviceCredential:string | undefined;
    const ordinary = vi.fn(async(endpoint:string) => {
      if (endpoint.includes('/journal?') && endpoint.includes('head=true')) return new Response(JSON.stringify({ seq:'0', paths:[], fileIds:[], more:false }), { status:200 });
      if (endpoint.includes('/journal?')) return new Promise<Response>(() => undefined);
      if (endpoint.startsWith('/v1/files?')) return new Response(JSON.stringify([{ id:'agent-manifest', path:'Use Cases/agents/old-agent/agent.json', published_version_id:'v1' }]), { status:200 });
      if (endpoint.includes('/preview?')) return new Response('{}', { status:200 });
      throw new Error(`Unexpected ordinary Files request: ${ endpoint }`);
    });
    const local = vi.fn(async() => serviceCredential
      ? new Response(JSON.stringify([{ id:'home', systemArea:'' }]), { status:200 })
      : new Response('unauthorized local request', { status:401 }));
    const transport = new SullaUseCaseFilesRequest(ordinary, local);
    const scanner = new SullaUseCaseFiles((endpoint, init) => transport.send(endpoint, init));

    try {
      scanner.start();
      await vi.waitFor(() => expect(local).toHaveBeenCalledTimes(1));
      serviceCredential = 'available-after-vault-unlock';
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(db.query.mock.calls.some(([sql]) => String(sql).includes('SET last_scan_at=NOW(),last_error=NULL'))).toBe(true));
      const successfulScans = db.query.mock.calls.filter(([sql]) => String(sql).includes('SET last_scan_at=NOW(),last_error=NULL')).length;
      await vi.advanceTimersByTimeAsync(60_000);
      expect(db.query.mock.calls.filter(([sql]) => String(sql).includes('SET last_scan_at=NOW(),last_error=NULL'))).toHaveLength(successfulScans);
    } finally {
      scanner.stop();
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });
});
