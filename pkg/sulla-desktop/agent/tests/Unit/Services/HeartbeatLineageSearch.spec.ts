// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';
import { HeartbeatLineage } from '../../../services/HeartbeatLineage';
import { ToolCallSearchRequestParser } from '../../../services/ToolCallSearchRequest';

describe('Heartbeat lineage and search', () => {
  // Story: Main Heartbeat rows and every nested worker are tagged heartbeat, while timer nudges and normal chats are not.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot acceptance A6
  // Catches: lineage being inferred from an agent name, lost across a nested worker, or applied to ordinary chat traffic.
  it('derives tags only from run provenance and propagates a stable nested marker', () => {
    const lineage = new HeartbeatLineage({ query: async() => [] } as any);
    const root = { threadId: 'heartbeat-root', heartbeatRun: { startedAt: '2026-12-22T12:00:00.000Z', ranAsAgentId: 'custom' } };
    const child = { heartbeatLineage: lineage.inheritedMarker(root) };
    const grandchild = { heartbeatLineage: lineage.inheritedMarker(child) };

    expect(lineage.tagsForMetadata(root)).toEqual(['heartbeat']);
    expect(lineage.tagsForMetadata(child)).toEqual(['heartbeat']);
    expect(lineage.tagsForMetadata(grandchild)).toEqual(['heartbeat']);
    expect(lineage.inheritedMarker(grandchild)).toEqual({ rootThreadId: 'heartbeat-root', runStartedAt: '2026-12-22T12:00:00.000Z' });
    expect(lineage.tagsForMetadata({ agentId: 'heartbeat', timerNudge: true })).toEqual([]);
    expect(lineage.tagsForMetadata({ agentId: 'ordinary-chat' })).toEqual([]);
  });

  // Story: Both conversation search tools accept tag-only searches so Heartbeat history stays auditable without a ledger.
  // Asked: 2026-12-22 · Source: Heartbeat Autopilot acceptance A6
  // Catches: an empty-query tag filter being rejected before either search tool reaches storage.
  it('accepts an empty query scoped to the heartbeat tag', () => {
    const parsed = new ToolCallSearchRequestParser().parse({ query: '', tag: 'heartbeat' });
    expect(parsed).toMatchObject({ ok: true, request: { query: '', terms: [], tag: 'heartbeat' } });
  });
});
