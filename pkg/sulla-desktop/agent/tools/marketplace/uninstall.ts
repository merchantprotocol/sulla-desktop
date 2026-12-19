// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { getMarketplaceClient } from './MarketplaceClient';
import { normalizeKind } from './types';

/**
 * Uninstall an installed marketplace `package` or standalone `files` bundle.
 * Respects `removeData` semantics (preserving `seedOnly` and untracked user
 * files by default) and revokes any Files App trust grant.
 */
export class MarketplaceUninstallWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kind = normalizeKind(input.kind);
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    const removeData = input.removeData === true;

    if (kind !== 'files' && kind !== 'package') {
      return {
        successBoolean: false,
        responseString: `Missing or invalid "kind". Uninstall supports: package, files (got "${ String(input.kind ?? '') }").`,
      };
    }
    if (!slug) {
      return { successBoolean: false, responseString: 'Missing required field: slug.' };
    }

    try {
      const outcome = await getMarketplaceClient().uninstall(kind, slug, { removeData });

      if (outcome.kind === 'files') {
        const { result } = outcome;
        return {
          successBoolean: true,
          responseString: JSON.stringify({
            ok:             true,
            kind:           'files',
            slug:           result.slug,
            targetPath:     result.targetPath,
            removeData,
            removedPaths:   result.removedPaths,
            preservedPaths: result.preservedPaths,
            grantRevoked:   result.grantRevoked,
          }),
        };
      }

      return {
        successBoolean: true,
        responseString: JSON.stringify({
          ok:         outcome.result.ok,
          kind:       'package',
          slug,
          removeData,
          removed:    outcome.result.removed,
        }),
      };
    } catch (err) {
      return { successBoolean: false, responseString: `Marketplace uninstall failed: ${ (err as Error).message }` };
    }
  }
}
