// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { MarketplaceListingPresenter } from '@pkg/composables/MarketplaceListingPresenter';
import { PackageRowMapper } from '@pkg/composables/PackageRowMapper';
import {
  marketplaceKindInfo,
  marketplaceKindLabel,
  normalizeMarketplaceKind,
} from '@pkg/composables/marketplaceKinds';
import { MarketplaceClient, getMarketplaceClient } from '@pkg/agent/tools/marketplace/MarketplaceClient';
import { MarketplaceSearchWorker, formatListingLine } from '@pkg/agent/tools/marketplace/search';
import { normalizeKind } from '@pkg/agent/tools/marketplace/types';
import type { MarketplaceBrowseRow } from '@pkg/typings/electron-ipc';

afterEach(() => vi.restoreAllMocks());

describe('Story D-1 · Marketplace files kind normalization, search, and UI mappers', () => {
  // Story: Jonathon can filter and address Marketplace Files bundles with kind "files" without plural stripping mangling the kind.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-1)
  // Catches: trailing-"s" stripping turning "files" into "file" or null, breaking Files search and routing.
  it('normalizes "files" and its aliases without stripping the trailing "s"', () => {
    expect(normalizeMarketplaceKind('files')).toBe('files');
    expect(normalizeMarketplaceKind('FILES')).toBe('files');
    expect(normalizeMarketplaceKind('file')).toBe('files');
    expect(normalizeMarketplaceKind('files-app')).toBe('files');
    expect(normalizeMarketplaceKind('package')).toBe('package');
    expect(normalizeMarketplaceKind('packages')).toBe('package');
    expect(normalizeMarketplaceKind('workflows')).toBe('routine');
    expect(normalizeMarketplaceKind('skills')).toBe('skill');
    expect(normalizeMarketplaceKind('unknown-kind')).toBeNull();

    expect(normalizeKind('files')).toBe('files');
    expect(normalizeKind('package')).toBe('package');
    expect(normalizeKind('routine')).toBe('workflow');

    expect(marketplaceKindInfo('files')?.desktopOnly).toBe(true);
    expect(marketplaceKindLabel('files')).toBe('Files');
  });

  // Story: Agents and users can search Marketplace for both "package" and "files" kinds through marketplace/search.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-1)
  // Catches: marketplace/search rejecting "package" or "files" as invalid kinds or dropping Files App metadata from output.
  it('accepts "package" and "files" in marketplace/search and surfaces Files App targetPath', async () => {
    const client = getMarketplaceClient();
    const searchSpy = vi.spyOn(MarketplaceClient.prototype, 'search').mockResolvedValue({
      total:    2,
      listings: [
        {
          id:           'tpl-files-1',
          kind:         'files',
          slug:         'daily-journal',
          name:         'Daily Journal',
          version:      '1.0.0',
          description:  'Interactive journal app',
          tags:         ['journal'],
          memoryPack:   false,
          author:       'Sulla',
          downloads:    42,
          filesSummary: {
            targetRoot:     'Dashboards',
            targetSlug:     'daily-journal',
            targetPath:     'Dashboards/daily-journal',
            fileCount:      3,
            totalBytes:     2048,
            seedOnly:       ['journal.json'],
            hasAppManifest: true,
            app:            {
              name:  'Daily Journal',
              entry: 'index.html',
              pages: [],
              files: { enabled: true, read: ['.json'], write: ['.json'] },
              chat:  { enabled: false, agentId: null },
            },
          },
        },
        {
          id:          'tpl-pkg-1',
          kind:        'package',
          slug:        'journal-kit',
          name:        'Journal Kit',
          version:     '1.2.0',
          description: 'Full journal ability',
          tags:        ['journal'],
          memoryPack:  false,
          author:      'Sulla',
          downloads:   19,
        },
      ],
    });
    expect(client).toBeInstanceOf(MarketplaceClient);

    const worker = new MarketplaceSearchWorker();

    const filesRes = await (worker as any)._validatedCall({ kind: 'files', query: 'journal' });
    expect(filesRes.successBoolean).toBe(true);
    expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'files', query: 'journal' }));
    expect(filesRes.responseString).toContain('[Files App]');
    expect(filesRes.responseString).toContain('Dashboards/daily-journal');

    const pkgRes = await (worker as any)._validatedCall({ kind: 'package' });
    expect(pkgRes.successBoolean).toBe(true);
    expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ kind: 'package' }));

    const multiRes = await (worker as any)._validatedCall({ kinds: ['package', 'files'] });
    expect(multiRes.successBoolean).toBe(true);
    expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ kinds: ['package', 'files'] }));

    const formatted = formatListingLine({
      id:           'tpl-1',
      kind:         'files',
      slug:         'notes',
      name:         'Notes',
      version:      '1.0.0',
      tags:         [],
      memoryPack:   false,
      downloads:    5,
      filesSummary: {
        targetRoot:     'Documents',
        targetSlug:     'notes',
        targetPath:     'Documents/notes',
        fileCount:      2,
        totalBytes:     512,
        seedOnly:       [],
        hasAppManifest: false,
      },
    });
    expect(formatted).toContain('Documents/notes');
    expect(formatted).not.toContain('[Files App]');
  });

  // Story: Desktop Marketplace cards and details clearly show where a Files bundle installs, its seedOnly files, and whether it is a Files App.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-1)
  // Catches: MarketplaceListingPresenter dropping targetPath, seedOnly, isFilesApp, fileCount, or appEntry from browse rows or manifests.
  it('extracts targetPath, seedOnly, isFilesApp, fileCount, and appEntry in MarketplaceListingPresenter', () => {
    const presenter = new MarketplaceListingPresenter();
    const row = {
      id:             'tpl-app-1',
      kind:           'files',
      slug:           'daily-journal',
      name:           'Daily Journal',
      version:        '1.0.0',
      author_user_id: 'u1',
      tags:           [],
      bundle_size:    4096,
      download_count: 10,
      created_at:     '',
      updated_at:     '',
      summary:        {
        filesSummary: {
          targetRoot:     'Dashboards',
          targetSlug:     'daily-journal',
          targetPath:     'Dashboards/daily-journal',
          fileCount:      3,
          seedOnly:       ['journal.json'],
          hasAppManifest: true,
          app:            { entry: 'index.html' },
        },
      },
    } as unknown as MarketplaceBrowseRow;

    const presented = presenter.present(row);
    expect(presented.kindLabel).toBe('Files');
    expect(presented.iconName).toBe('files');
    expect(presented.isFilesApp).toBe(true);

    const summary = MarketplaceListingPresenter.extractFilesSummary(row);
    expect(summary).toEqual({
      targetPath: 'Dashboards/daily-journal',
      fileCount:  3,
      seedOnly:   ['journal.json'],
      isFilesApp: true,
      appEntry:   'index.html',
    });

    // Also resolves seedOnly and fileCount from manifest.bundle.files when summary omits them.
    const manifestOnly = MarketplaceListingPresenter.extractFilesSummary(
      { kind: 'files' },
      {
        kind:         'Files',
        filesSummary: { targetRoot: 'Templates', targetSlug: 'weekly-notes' },
        bundle:       {
          files: [
            { path: 'README.md', size: 10, sha256: 'a' },
            { path: 'data.template.json', size: 20, sha256: 'b', seedOnly: true },
          ],
        },
      },
    );
    expect(manifestOnly).toEqual({
      targetPath: 'Templates/weekly-notes',
      fileCount:  2,
      seedOnly:   ['data.template.json'],
      isFilesApp: false,
      appEntry:   '',
    });
  });

  // Story: Package detail views accurately display bundled Files items and mark packages containing Files as desktop-only.
  // Asked: 2026-12-18 · Source: MARKETPLACE-FILES-BRIEF.md & MARKETPLACE-FILES-ACCEPTANCE.md (D-1)
  // Catches: PackageRowMapper losing files item metadata or advertising a Files-bearing package as cloud-installable ("both").
  it('maps package-embedded files metadata and sets where="desktop" in PackageRowMapper', () => {
    const row = PackageRowMapper.toPackageRow(
      {
        id:      'pkg-1',
        slug:    'journal-suite',
        name:    'Journal Suite',
        version: '2.0.0',
      },
      {
        slug:     'journal-suite',
        version:  '2.0.0',
        where:    'both',
        contents: [
          {
            kind:         'files',
            slug:         'daily-journal',
            version:      '2.0.0',
            targetRoot:   'Dashboards',
            targetSlug:   'daily-journal',
            targetPath:   'Dashboards/daily-journal',
            filesSummary: {
              targetRoot:     'Dashboards',
              targetSlug:     'daily-journal',
              targetPath:     'Dashboards/daily-journal',
              fileCount:      4,
              seedOnly:       ['journal.json'],
              hasAppManifest: true,
              app:            {
                name:        'Daily Journal',
                description: 'Personal daily log',
                entry:       'index.html',
              },
            },
            manifest:     {
              apiVersion: 'sulla/v3',
              kind:       'Files',
            },
          },
        ],
      },
    );

    expect(row.where).toBe('desktop');
    expect(row.contents).toHaveLength(1);
    expect(row.contents[0]).toMatchObject({
      kind:        'files',
      slug:        'daily-journal',
      name:        'Daily Journal',
      description: 'Personal daily log',
      targetPath:  'Dashboards/daily-journal',
      seedOnly:    ['journal.json'],
      isFilesApp:  true,
      fileCount:   4,
      appEntry:    'index.html',
    });
  });
});
