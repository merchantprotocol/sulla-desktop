// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  default:       { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false } },
  app:           { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  BrowserWindow: { getAllWindows: () => [] },
  webContents:   { getAllWebContents: () => [] },
  safeStorage:   {},
}));

import type { PoolClient } from 'pg';
import type { MarketplaceTemplateDetail } from '@pkg/main/marketplace/client';

import { installPackageManifest, installStandaloneArtifact } from '../../../../main/marketplace/databaseInstaller';

class MarketplaceDatabaseStub {
  readonly queries: string[] = [];
  constructor(private readonly existing: Record<string, unknown> | null = null) {}

  async transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = {
      query: async (query: string) => {
        this.queries.push(query);
        if (query.includes('AS content_edited')) return { rows: this.existing ? [this.existing] : [], rowCount: this.existing ? 1 : 0 };
        return { rows: [], rowCount: 0 };
      },
    } as unknown as PoolClient;
    return callback(client);
  }
}

const retiredManagers = ['coding-manager-sol', 'coding-manager-grok', 'coding-manager-gpt'];
const publisher = { announce: vi.fn() };

function agentManifest(slug: string): Record<string, unknown> {
  return { metadata: { slug, title: `Agent ${ slug }` }, spec: { prompt: 'A test agent.' } };
}

function templateDetail(slug: string): MarketplaceTemplateDetail {
  return { id: `template-${ slug }`, kind: 'agent', slug, version: '1.0.0' } as unknown as MarketplaceTemplateDetail;
}

afterEach(() => vi.restoreAllMocks());

describe('marketplace retirement of long-tail Coding Managers', () => {
  // Story: Jonathon cannot install retired Coding Manager identities from Marketplace.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md review fix R4
  // Catches: a retired manager being written into the active agent catalog.
  it.each(retiredManagers)('skips standalone installs of %s before database writes', async(slug) => {
    // risk: agent custody — a marketplace package must not re-enable an archived manager.
    const database = new MarketplaceDatabaseStub();
    const log = vi.spyOn(console, 'info').mockImplementation(() => undefined);

    const result = await installStandaloneArtifact(
      templateDetail(slug),
      { manifest: agentManifest(slug), files: {} },
      false,
      database,
      publisher,
    );

    expect(result).toEqual({ installed: false, reason: 'retired Coding Manager agents are not installable' });
    expect(database.queries).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.stringContaining(`Skipping marketplace agent "${ slug }"`));
  });


  // Story: Jonathon's locally edited or built-in database artifact remains protected when Files has no copy.
  // Asked: 2026-12-10 · Source: MARKETPLACE-INSTALL-IS-APPROVAL-BRIEF.md review fix R3
  // Catches: overwrite replacing a user-authored or built-in row before it has Files history.
  it.each([
    ['locally edited', { source_kind: 'marketplace', content_edited: true, system_owned: false }],
    ['built-in', { source_kind: 'builtin', content_edited: false, system_owned: true }],
  ])('protects a %s DB-only agent even when overwrite is requested', async(_label, existing) => {
    const database = new MarketplaceDatabaseStub(existing);
    const result = await installStandaloneArtifact(
      templateDetail('protected-agent'),
      { manifest: agentManifest('protected-agent'), files: {} },
      true,
      database,
      publisher,
    );

    expect(result).toEqual({ installed: false, reason: 'existing item was created or edited by the user' });
    expect(database.queries.some(query => query.includes('INSERT INTO agent_definitions'))).toBe(false);
  });

  it('skips retired package entries and continues installing allowed agents', async() => {
    // risk: agent custody — do not import retired agents or abort unrelated package contents.
    const database = new MarketplaceDatabaseStub();
    const result = await installPackageManifest('package-template', {
      apiVersion: 'sulla/v1',
      kind: 'package',
      slug: 'agent-bundle',
      name: 'Agent bundle',
      title: 'Agent bundle',
      version: '1.0.0',
      contents: [
        ...retiredManagers.map(slug => ({ kind: 'agent', slug, manifest: agentManifest(slug) })),
        { kind: 'agent', slug: 'allowed-agent', manifest: agentManifest('allowed-agent') },
      ],
    }, undefined, database, publisher);

    expect(result.ok).toBe(true);
    expect(result.installed).toEqual([{ kind: 'agent', slug: 'allowed-agent' }]);
    expect(result.skipped).toEqual(retiredManagers.map(slug => ({
      kind: 'agent',
      slug,
      reason: 'retired Coding Manager agents are not installable',
    })));
    expect(database.queries.some(query => query.includes('INSERT INTO agent_definitions'))).toBe(true);
  });
});
