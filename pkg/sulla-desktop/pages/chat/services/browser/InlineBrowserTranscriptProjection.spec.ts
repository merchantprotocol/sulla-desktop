// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import type { InlineBrowserSessionSnapshot } from '@pkg/shared/inlineBrowser';
import type { DetailedTimelineItem } from '../../components/transcript/DetailedTimelineProjection';
import type { TranscriptEntry } from '../../components/transcript/toolGroups';
import { InlineBrowserCardExpansionState, InlineBrowserTranscriptProjection } from './InlineBrowserTranscriptProjection';

const session = (sessionId: string, createdAt: number, overrides: Partial<InlineBrowserSessionSnapshot> = {}): InlineBrowserSessionSnapshot => ({
  sessionId, rootThreadId: 'root-1', executionThreadId: 'root-1', agentId: 'agent-1',
  url: `https://${sessionId}.example.com/`, title: sessionId, lastAction: 'Opened page', lastActionAt: createdAt,
  status: 'acting', placement: 'chat', createdAt, ...overrides,
});
const entry = (id: string, createdAt: number): TranscriptEntry => ({
  id, sourceId: id, createdAt, kind: 'activity', label: 'Status', level: 'debug', text: id,
});

describe('InlineBrowserTranscriptProjection', () => {
  it('places only root-thread browser sessions by creation time, never a worker session in its parent', () => { // risk: thread isolation — sub-agent activity belongs on its worker surface
    const projection = new InlineBrowserTranscriptProjection();
    const expansion = new InlineBrowserCardExpansionState();
    const rows = projection.project(
      [entry('before', 2), entry('after', 8)],
      [session('parent', 5), session('worker', 6, { executionThreadId: 'worker-thread' })],
      'root-1', expansion,
    );

    expect(rows.map(row => row.id)).toEqual(['before', 'inline-browser:parent', 'after']);
  });

  it('collapses older cards when the newest active session changes, while allowing an older row to expand', () => { // risk: usability/performance — keep the newest live browser visible and avoid mounting older native views by default
    const expansion = new InlineBrowserCardExpansionState();
    const projection = new InlineBrowserTranscriptProjection();
    const oldSession = session('old', 1);
    const latest = session('latest', 2);
    expansion.sync([oldSession, latest]);

    let rows = projection.project([], [oldSession, latest], 'root-1', expansion);
    expect(rows.filter(row => row.kind === 'browser' && row.expanded).map(row => row.id)).toEqual(['inline-browser:latest']);

    expansion.toggle('old');
    rows = projection.project([], [oldSession, latest], 'root-1', expansion);
    expect(rows.filter(row => row.kind === 'browser' && row.expanded).map(row => row.id)).toEqual(['inline-browser:old', 'inline-browser:latest']);

    expansion.sync([oldSession, latest, session('newest', 3)]);
    rows = projection.project([], [oldSession, latest, session('newest', 3)], 'root-1', expansion);
    expect(rows.filter(row => row.kind === 'browser' && row.expanded).map(row => row.id)).toEqual(['inline-browser:newest']);
  });

  it('inserts the main agent browser card into the detailed timeline by creation time', () => { // risk: transcript visibility — Detailed view must not hide the main agent's live browser
    const projection = new InlineBrowserTranscriptProjection();
    const expansion = new InlineBrowserCardExpansionState();
    const current = session('main-browser', 5);
    const worker = session('worker-browser', 6, { executionThreadId: 'worker-thread' });
    expansion.sync([current, worker], 'root-1');
    const timeline: DetailedTimelineItem[] = [{
      id: 'header:turn-1', at: 1, kind: 'header', header: { agent: 'Sulla', time: '1:00', metadata: [] },
    }];

    const projected = projection.projectDetailed(timeline, [current, worker], 'root-1', expansion);

    expect(projected.map(item => item.id)).toEqual(['header:turn-1', 'inline-browser:main-browser']);
    expect(projected[1]).toMatchObject({ kind: 'browser', expanded: true, session: current });
  });
});
