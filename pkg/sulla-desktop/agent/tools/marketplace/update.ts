// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { getMarketplaceClient } from './MarketplaceClient';
import { KINDS_HELP, normalizeKind } from './types';

/**
 * Pull the latest version of an installed artifact (including `files` bundles
 * and `package`s) from the marketplace while preserving local edits and
 * `seedOnly` files.
 */
export class MarketplaceUpdateWorker extends BaseTool {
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
      const client = getMarketplaceClient();
      const listing = await client.resolve(kind, slug);
      if (!listing) {
        return { successBoolean: false, responseString: `No approved marketplace listing for ${ input.kind }/${ slug }.` };
      }
      if (!listing.installed) {
        return {
          successBoolean: false,
          responseString: `${ input.kind }/${ slug } isn't installed from the marketplace. Use \`sulla marketplace/download '{"kind":"${ input.kind }","slug":"${ slug }"}'\` instead.`,
        };
      }
      if (!overwrite && listing.installed.templateId === listing.id && listing.installed.version === listing.version) {
        return { successBoolean: true, responseString: `${ listing.name } is already up to date (v${ listing.version }) at ${ listing.installed.path }.` };
      }

      const { result } = await client.install(kind, slug, { overwrite });

      if (result.localEditKept) {
        const warning = result.warnings?.[0] ?? `Local edit kept for ${ listing.name }; the Marketplace update was not applied.`;
        return {
          successBoolean: true,
          responseString: result.overwriteBlocked ? warning : `${ warning } Ask the human to confirm before retrying with overwrite:true.`,
        };
      }

      return {
        successBoolean: true,
        responseString: `Updated ${ listing.name } v${ result.previousVersion ?? listing.installed.version } → v${ result.version } at ${ result.path }` +
          (result.warnings?.length ? `\nWarning: ${ result.warnings.join('\nWarning: ') }` : ''),
      };
    } catch (err) {
      return { successBoolean: false, responseString: `Marketplace update failed: ${ (err as Error).message }` };
    }
  }
}
