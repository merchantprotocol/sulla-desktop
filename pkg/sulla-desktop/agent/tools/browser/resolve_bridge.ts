// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// resolve_bridge.ts — Find a tab by assetId (exact or fuzzy) and return a
// GuestBridge for it. Same shape as before; just reads from the main-process
// TabRegistry instead of going through an IPC proxy.

import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';

import type { GuestBridge } from '@pkg/main/browserTabs/GuestBridge';
import type { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import type { TabRecord } from '@pkg/main/browserTabs/TabRegistry';
import type { ToolResponse } from '../base';

export interface BridgeResolution {
  bridge:  GuestBridge;
  assetId: string;
}

function matchScore(query: string, tab: TabRecord): number {
  const q = query.toLowerCase();
  const id = (tab.assetId || '').toLowerCase();
  const title = (tab.title || '').toLowerCase();
  const url = (tab.url || '').toLowerCase();

  if (id === q) return 100;
  if (id.includes(q)) return 80;
  if (q.includes(id)) return 70;
  if (url.includes(q)) return 60;
  if (title.includes(q)) return 50;

  const qTokens = q.split(/[-_\s./]+/).filter(Boolean);
  const targetTokens = [
    ...id.split(/[-_\s./]+/).filter(Boolean),
    ...title.split(/[-_\s./]+/).filter(Boolean),
  ];
  let hits = 0;
  for (const qt of qTokens) {
    if (targetTokens.some(t => t === qt || (qt.length >= 3 && t.includes(qt)) || (t.length >= 3 && qt.includes(t)))) hits++;
  }
  if (hits > 0 && qTokens.length > 0) {
    return 20 + Math.round((hits / qTokens.length) * 20);
  }
  return 0;
}

function formatTabLine(t: TabRecord): string {
  return `  - \`${ t.assetId }\` "${ t.title }" (${ t.url })`;
}

export async function resolveBridge(assetId: string | undefined, caller: TabCaller): Promise<BridgeResolution | ToolResponse> {
  const all = tabRegistry.list(caller);

  if (all.length === 0) {
    return {
      successBoolean: false,
      responseString: 'No browser tabs are available to this caller. Open one with browser_tab(action: "upsert", assetType: "browser", url: "...").',
    };
  }

  const requireBridge = (assetId: string): BridgeResolution | ToolResponse => {
    let bridge: GuestBridge | null;
    try {
      bridge = tabRegistry.bridge(assetId, caller);
    } catch {
      return { successBoolean: false, responseString: 'Browser tab is not available to this caller.' };
    }
    if (!bridge) {
      return { successBoolean: false, responseString: 'Browser tab is unavailable. Reopen it if needed.' };
    }
    return { bridge, assetId };
  };

  // No assetId provided — use the caller's own tab, else the active or only
  // open tab when it isn't another agent's (the registry decides).
  if (!assetId?.trim()) {
    const defaultId = tabRegistry.defaultTabFor(caller);
    if (defaultId) return requireBridge(defaultId);

    const list = all.map(formatTabLine).join('\n');
    return {
      successBoolean: false,
      responseString: `Multiple tabs are open. Specify which one with the assetId parameter:\n${ list }`,
    };
  }

  const query = assetId.trim();

  // Exact match.
  const exact = all.find(t => t.assetId === query);
  if (exact) return requireBridge(exact.assetId);

  // Fuzzy match.
  const scored = all
    .map(t => ({ tab: t, score: matchScore(query, t) }))
    .filter(s => s.score > 0)
    .sort((a, b) => b.score - a.score);

  if ((scored.length === 1 && scored[0].score >= 40) ||
      (scored.length > 1 && scored[0].score >= 60 && scored[0].score > scored[1].score + 20)) {
    return requireBridge(scored[0].tab.assetId);
  }

  if (scored.length > 1) {
    const list = scored.slice(0, 5).map(s => `${ formatTabLine(s.tab) } (match: ${ s.score }%)`).join('\n');
    return {
      successBoolean: false,
      responseString: `Multiple close matches found. Specify an available assetId:\n${ list }`,
    };
  }

  const available = all.map(formatTabLine).join('\n');
  return {
    successBoolean: false,
    responseString: `Asset not found.\n\nAvailable tabs:\n${ available }`,
  };
}

export function isBridgeResolved(result: BridgeResolution | ToolResponse): result is BridgeResolution {
  return 'bridge' in result;
}
