// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import { BaseTool, ToolResponse } from '../base';
import { extractReadableContent } from './readability-extract';

/**
 * Synthesize Tabs Tool — extracts reader-mode content from multiple open
 * browser tabs and returns them in a single response with source attribution.
 *
 * Useful for cross-page research: comparing information across sites,
 * aggregating data from multiple sources, or building a summary from
 * several references.
 */
export class SynthesizeTabsWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const requestedIds: string[] = Array.isArray(input.assetIds)
      ? input.assetIds
      : typeof input.assetIds === 'string'
        ? input.assetIds.split(',').map((s: string) => s.trim()).filter(Boolean)
        : [];

    const maxCharsPerTab = typeof input.max_chars === 'number' ? input.max_chars : 4000;

    try {
      const caller = TabCaller.fromToolState(this.state, undefined, this.executionContext);
      const allTabs = tabRegistry.list(caller);
      if (allTabs.length === 0) {
        return { successBoolean: false, responseString: 'No browser tabs are available to this caller.' };
      }

      const targetTabs = requestedIds.length > 0
        ? allTabs.filter(t => requestedIds.includes(t.assetId))
        : allTabs.filter(t => !t.isLoading);

      if (targetTabs.length === 0) {
        const available = allTabs.map(t => `  - ${ t.assetId }`).join('\n');
        return { successBoolean: false, responseString: `No matching tabs found. Available:\n${ available }` };
      }

      const results = await Promise.all(targetTabs.map(async(asset) => {
        const bridge = tabRegistry.bridge(asset.assetId, caller);
        if (!bridge) return { assetId: asset.assetId, bridge, title: '[unavailable]', url: '[omitted]', content: '' };
        if (bridge.getCredentialFilledProjection()) {
          const content = (await bridge.getPageText()).slice(0, maxCharsPerTab);
          return { assetId: asset.assetId, bridge, title: '', url: '', content, reduced: true };
        }
        let content = '';
        let title = await bridge.getPageTitle().catch(() => '[unavailable]');
        const url = await bridge.getPageUrl().catch(() => '[omitted]');

        try {
          // Try Readability first
          const html = await bridge.getPageHtml();
          if (html && html.length > 200) {
            const extracted = await extractReadableContent({
              html,
              url,
              extractMode: 'markdown',
            });
            if (extracted?.text && extracted.text.trim().length > 100) {
              content = extracted.text;
              if (extracted.title) title = extracted.title;
            }
          }
        } catch { /* ignore */ }

        // Fallback to guest-side extraction
        if (!content) {
          try {
            const reader = await bridge.getReaderContent(maxCharsPerTab);
            if (reader?.content) content = reader.content;
          } catch { /* ignore */ }
        }

        // Final fallback: raw text
        if (!content) {
          try {
            content = await bridge.getPageText();
          } catch { /* ignore */ }
        }

        // Truncate per tab
        if (content.length > maxCharsPerTab) {
          content = content.slice(0, maxCharsPerTab) + '\n\n[...truncated]';
        }

        return { assetId: asset.assetId, bridge, title, url, content };
      }));
      // A tab can become sensitive while any of the other reads are pending.
      // Check at publication, including content previously extracted from HTML.
      const projected = results.map(({ bridge, reduced, ...result }) => {
        const page = bridge?.getCredentialFilledProjection();
        return page ? { ...result, ...page, content: reduced ? result.content : '' } : result;
      });

      // Build combined response
      const sections = projected.map((r, i) => {
        const header = `## Source ${ i + 1 }: ${ r.title }\n**Asset**: \`${ r.assetId }\`\n**URL**: ${ r.url }`;
        if (!r.content.trim()) {
          return `${ header }\n\n*No readable content extracted.*`;
        }
        return `${ header }\n\n${ r.content }`;
      });

      const tabCount = results.length;
      const withContent = projected.filter(r => r.content.trim()).length;

      return {
        successBoolean: true,
        responseString: `# Cross-Tab Synthesis (${ tabCount } tabs, ${ withContent } with content)\n\n${ sections.join('\n\n---\n\n') }`,
      };
    } catch (error) {
      return {
        successBoolean: false,
        responseString: `Error synthesizing tabs: ${ (error as Error).message }`,
      };
    }
  }
}
