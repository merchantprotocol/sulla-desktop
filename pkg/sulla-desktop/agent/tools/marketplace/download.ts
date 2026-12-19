// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ToolResponse } from '../base';
import { FilesTool } from '../files/common';
import { getMarketplaceClient } from './MarketplaceClient';
import { KINDS_HELP, normalizeKind } from './types';

export class MarketplaceDownloadWorker extends FilesTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kind = normalizeKind(input.kind);
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    const overwrite = input.overwrite === true;

    if (!kind) {
      return { successBoolean: false, responseString: `Missing or invalid "kind". Must be one of: ${ KINDS_HELP }.` };
    }
    if (!slug) {
      return { successBoolean: false, responseString: 'Missing required field: slug.' };
    }

    try {
      if (kind === 'package') {
        const { findTemplateBySlug } = await import('@pkg/main/marketplace/client');
        const { installTemplate } = await import('@pkg/main/marketplace/install');
        const listing = await findTemplateBySlug('package', slug);
        if (!listing) return { successBoolean: false, responseString: `Package not found: ${ slug }` };
        const result = await installTemplate(listing.id, { overwrite });
        return {
          successBoolean: true,
          responseString: `Installed package ${ listing.name } v${ result.version } in Postgres.${ result.warnings?.length ? `\n${ result.warnings.join('\n') }` : '' }`,
        };
      }

      const listing = await getMarketplaceClient().resolve(kind, slug);
      if (!listing) return { successBoolean: false, responseString: `No approved Marketplace listing for ${ kind }/${ slug }.` };
      const { installTemplate } = await import('@pkg/main/marketplace/install');
      const installed = await installTemplate(listing.id, { overwrite });

      if (kind === 'files') {
        return {
          successBoolean: true,
          responseString: JSON.stringify({
            status:          installed.updated ? 'updated' : 'installed',
            kind:            'files',
            slug:            installed.slug,
            version:         installed.version,
            path:            installed.path,
            ...(installed.previousVersion ? { previousVersion: installed.previousVersion } : {}),
            ...(installed.warnings?.length ? { warnings: installed.warnings } : {}),
          }),
        };
      }

      if (installed.localEditKept) {
        const warning = installed.warnings?.[0] ?? `Local edit kept for ${ kind } ${ slug }; the Marketplace version was not applied.`;
        return { successBoolean: true, responseString: installed.overwriteBlocked ? warning : `${ warning } Ask the human to confirm before retrying with overwrite:true.` };
      }

      const type = installed.kind === 'routine' ? 'workflows' : `${ installed.kind }s`;
      return {
        successBoolean: true,
        responseString: JSON.stringify({
          status:  installed.alreadyInstalled ? 'already-installed' : 'published',
          type,
          slug:    installed.slug,
          version: installed.version,
          path:    installed.path,
          ...(installed.warnings?.length ? { warnings: installed.warnings } : {}),
        }),
      };
    } catch (err) {
      return { successBoolean: false, responseString: `Marketplace install failed: ${ (err as Error).message }` };
    }
  }
}
