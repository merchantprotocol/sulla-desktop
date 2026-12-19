// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';
import { getMarketplaceClient, MarketplaceListing } from './MarketplaceClient';
import { KINDS_HELP, normalizeKind, type SearchableKind } from './types';
import { marketplaceKindLabel } from '@pkg/composables/marketplaceKinds';

export function formatListingLine(r: MarketplaceListing): string {
  const kind = marketplaceKindLabel(r.kind);
  const installed = r.installed
    ? (r.installed.templateId === r.id && r.installed.version === r.version ? ' [installed]' : ` [installed v${ r.installed.version } — update available]`)
    : '';
  const by = r.author ? ` by ${ r.author }` : '';
  const memoryPack = r.memoryPack ? ' [memory pack]' : '';
  const filesAppBadge = r.kind === 'files' && r.filesSummary?.hasAppManifest ? ' [Files App]' : '';
  const targetNote = r.kind === 'files' && r.filesSummary?.targetPath ? ` · ${ r.filesSummary.targetPath }` : '';
  const desc = r.description ? `\n     ${ r.description.slice(0, 200) }${ r.description.length > 200 ? '…' : '' }` : '';

  return `- ${ kind } · ${ r.slug } v${ r.version } — ${ r.name }${ memoryPack }${ filesAppBadge }${ by } · ${ r.downloads } downloads${ targetNote }${ installed }${ desc }`;
}

export class MarketplaceSearchWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kindRaw = typeof input.kind === 'string' ? input.kind.trim() : '';
    const kind: SearchableKind | null = kindRaw ? normalizeKind(kindRaw) : null;
    if (kindRaw && !kind) {
      return { successBoolean: false, responseString: `Invalid kind "${ kindRaw }". Must be one of: ${ KINDS_HELP }.` };
    }

    const kindsRaw: unknown[] = Array.isArray(input.kinds)
      ? input.kinds
      : typeof input.kinds === 'string'
        ? input.kinds.split(',').map((s: string) => s.trim()).filter(Boolean)
        : [];
    const kinds = kindsRaw.map(normalizeKind);
    if (kinds.some(value => value === null)) {
      const invalid = kindsRaw.filter((_value, index) => !kinds[index]);

      return { successBoolean: false, responseString: `Invalid kinds: ${ invalid.join(', ') }. Must be one of: ${ KINDS_HELP }.` };
    }

    try {
      const { listings, total } = await getMarketplaceClient().search({
        query:    typeof input.query === 'string' ? input.query : undefined,
        kind:     kind ?? undefined,
        kinds:    kinds.length > 0 ? kinds as SearchableKind[] : undefined,
        category: typeof input.category === 'string' ? input.category : undefined,
        limit:    typeof input.limit === 'number' ? input.limit : 25,
      });

      if (listings.length === 0) {
        return { successBoolean: true, responseString: 'No marketplace listings matched the query.' };
      }

      const more = total > listings.length ? ` (showing ${ listings.length } of ${ total }; raise "limit" or narrow the query)` : '';

      return {
        successBoolean: true,
        responseString: `Found ${ total } marketplace listing(s)${ more }:\n${ listings.map(formatListingLine).join('\n') }\n\n` +
          'Details: `sulla marketplace/info \'{"kind":"<kind>","slug":"<slug>"}\'` · Install: `sulla marketplace/download \'{"kind":"<kind>","slug":"<slug>"}\'`',
      };
    } catch (err) {
      return { successBoolean: false, responseString: `Marketplace search failed: ${ (err as Error).message }` };
    }
  }
}
