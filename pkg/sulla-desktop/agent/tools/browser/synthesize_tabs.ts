// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { inlineBrowserSessionService, HUMAN_CLOSED_BROWSER_MESSAGE } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { TabCaller } from '@pkg/main/browserTabs/TabCaller';

import { BaseTool, ToolResponse } from '../base';
import { extractReadableContent } from './readability-extract';
import { isBridgeResolved, resolveBridge } from './resolve_bridge';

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
      const caller = TabCaller.fromToolState(this.state);
      const allSessions = await inlineBrowserSessionService.listForCaller(caller);
      const sessions = allSessions.filter(session => session.snapshot.status !== 'closed');
      if (sessions.length === 0) {
        return { successBoolean: false, responseString: 'No inline browser sessions are available to this caller.' };
      }

      const targetSessions = requestedIds.length > 0
        ? sessions.filter(session => requestedIds.includes(session.assetId) || requestedIds.includes(session.snapshot.sessionId))
        : sessions.filter(session => session.snapshot.status !== 'loading');

      if (targetSessions.length === 0) {
        const available = sessions.map(session => `  - ${ session.assetId } (${ session.snapshot.sessionId })`).join('\n');
        return { successBoolean: false, responseString: `No matching browser sessions found. Available:\n${ available }` };
      }

      const results = await Promise.all(targetSessions.map(async(session) => {
        const bridgeResult = await resolveBridge(session.assetId, caller, 'Read page content');
        if (!isBridgeResolved(bridgeResult)) return { assetId: session.assetId, title: '[unavailable]', url: '[omitted]', content: '' };
        const bridge = bridgeResult.bridge;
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

        return { assetId: session.assetId, title, url, content };
      }));

      // Build combined response
      const sections = results.map((r, i) => {
        const header = `## Source ${ i + 1 }: ${ r.title }\n**Asset**: \`${ r.assetId }\`\n**URL**: ${ r.url }`;
        if (!r.content.trim()) {
          return `${ header }\n\n*No readable content extracted.*`;
        }
        return `${ header }\n\n${ r.content }`;
      });

      const tabCount = results.length;
      const withContent = results.filter(r => r.content.trim()).length;

      return {
        successBoolean: true,
        responseString: `# Browser Session Synthesis (${ tabCount } sessions, ${ withContent } with content)\n\n${ sections.join('\n\n---\n\n') }`,
      };
    } catch (error) {
      const message = (error as Error).message;
      return {
        successBoolean: false,
        responseString: message === HUMAN_CLOSED_BROWSER_MESSAGE ? message : `Error synthesizing tabs: ${ message }`,
      };
    }
  }
}
