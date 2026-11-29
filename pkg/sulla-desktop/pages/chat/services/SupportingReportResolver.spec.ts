// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { describe, expect, it } from 'vitest';

import { SupportingReportResolver } from './SupportingReportResolver';

interface Row { id: string; path: string; deleted_at?: string; collection_id?: string; }

function resolverFor(rows: Row[]): SupportingReportResolver {
  return new SupportingReportResolver({
    async invoke(channel, input: any = {}) {
      if (channel === 'sulla-files:collections') return [{ id: 'reports' }];
      if (channel === 'sulla-files:list-page') {
        const parent = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
        return { files: rows.filter(row => !row.deleted_at && parent(row.path) === input.path), hasMore: false };
      }
      if (channel === 'sulla-files:metadata') {
        const row = rows.find(candidate => candidate.id === input.fileId);
        if (row) return { ...row, collection_id: 'reports' };
        throw new Error('file not found');
      }
      throw new Error(`Unexpected request: ${ channel }`);
    },
  });
}

describe('SupportingReportResolver.downloadTarget', () => {
  // risk: data accuracy — native save must use the resolved report basename, not a citation folder slug/title.
  it('derives the saved name from the actual report path for folder-origin citations', async() => {
    const resolver = resolverFor([{ id: 'report-id', path: 'Reports/Actual Report.md' }]);

    await expect(resolver.downloadTarget({ num: 1, title: 'Actual Report.md', origin: 'Reports' }))
      .resolves.toEqual({ fileId: 'report-id', name: 'Actual Report.md' });
  });

  // risk: data accuracy — a pinned sulla-file reference must save the viewed version, not latest.
  it('keeps the explicit citation version while trusting the verified Files path for its name', async() => {
    const resolver = resolverFor([{ id: 'report-id', path: 'Reports/Actual Report.md' }]);

    await expect(resolver.downloadTarget({
      num: 1,
      title: 'Misleading title.pdf',
      origin: 'Reports',
      url: 'sulla-file://report-id?version=version-older&path=Reports%2FActual%20Report.md&name=Wrong%20name.pdf',
    })).resolves.toEqual({ fileId: 'report-id', name: 'Actual Report.md', versionId: 'version-older' });
  });
});
