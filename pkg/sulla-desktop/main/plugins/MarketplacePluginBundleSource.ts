// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { downloadBundleToFile, fetchPublicTemplate } from '@pkg/main/marketplace/client';

import type { PluginBundleSource, PluginListing } from './PluginInstaller';

/** Production PluginBundleSource over the existing marketplace client (`/marketplace/templates/:id[/download]`). */
export class MarketplacePluginBundleSource implements PluginBundleSource {
  async fetchListing(templateId: string): Promise<PluginListing> {
    const template = await fetchPublicTemplate(templateId);
    return { kind: String(template.kind), version: template.version, manifest: template.manifest };
  }

  async downloadBundle(templateId: string, destFile: string): Promise<void> {
    await downloadBundleToFile(templateId, destFile);
  }
}
