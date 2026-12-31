// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Records the link's own overhead over an in-memory pair. Live Tailscale numbers are measured separately. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

import { describe, expect, it } from 'vitest';

import { LinkJournal } from '@pkg/main/macLink/link/LinkJournal';
import { RealMacLink } from '@pkg/main/macLink/link/RealMacLink';

import { ManualClock, MemoryPeerDirectory, MemoryRoute, fakeAuthenticator, peerRecord, until } from './MacLinkTestKit';

const percentile = (samples: number[], p: number): number => [...samples].sort((a, b) => a - b)[Math.ceil(p * samples.length) - 1];

describe('Mac-to-Mac link latency harness', () => {
  // Story 6: Jonathon gets delivery and streaming numbers so lag stays within 500 ms and 300 ms p95
  // Asked: 2026-12-30 · Source: FEATURE-mac-to-mac.md brief, AC3
  // Catches: the link itself (journal, ordering) adding enough delay to break the budget
  it('reports p50/p95 for 20 sends and for stream deltas', async() => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'maclink-lag-'));
    const route = MemoryRoute.pair('direct', 'mac', 'imac');
    const boot = async(side: 'mac' | 'imac', other: string, end: 0 | 1) => {
      const journal = new LinkJournal(path.join(root, side, 'link.journal'));
      await journal.initialize();
      return new RealMacLink(new MemoryPeerDirectory([peerRecord(other)]), fakeAuthenticator, () => side, journal, new ManualClock(), [route[end]]);
    };
    const mac = await boot('mac', 'imac', 0);
    const imac = await boot('imac', 'mac', 1);
    let arrived = 0;
    imac.handle('chat', () => { arrived = performance.now() });
    imac.onEphemeral('chat', () => { arrived = performance.now() });
    MemoryRoute.up(...route);

    const measure = async(send: () => unknown): Promise<number> => {
      arrived = 0;
      const start = performance.now();
      await send();
      await until(() => arrived > 0);
      return arrived - start;
    };
    const delivery: number[] = [];
    const stream: number[] = [];
    for (let i = 1; i <= 20; i++) {
      delivery.push(await measure(() => mac.send('imac', 'chat', 'm', { n: i })));
      stream.push(await measure(() => mac.sendEphemeral('imac', 'chat', 'd', { streamId: 's', offset: i })));
    }

    const report = [['delivery', delivery], ['stream delta', stream]] as const;
    for (const [name, samples] of report) {
      console.log(`[maclink-latency] ${ name }: p50=${ percentile([...samples], 0.5).toFixed(1) }ms p95=${ percentile([...samples], 0.95).toFixed(1) }ms (n=20)`);
    }
    expect(percentile(delivery, 0.95)).toBeLessThan(500);
    expect(percentile(stream, 0.95)).toBeLessThan(300);

    MemoryRoute.down(...route);
    await mac.close();
    await imac.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
});
