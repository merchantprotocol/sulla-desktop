// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { ToolCallLogWriter } from '@pkg/agent/services/ToolCallLogWriter';

// risk: payload integrity — resumed/re-entered threads still confirm payload persistence after the one-time association lookup.
it('loads and caches a resumed conversation file association after a cache miss', async() => {
  const lookup = vi.fn(async() => ({ log_file: '/logs/conv-resumed.jsonl' }));
  const writer = new ToolCallLogWriter(
    () => true,
    () => '/logs/conv-resumed.jsonl',
    (_name, args) => args,
    lookup,
  );

  await expect(writer.write('resumed', 'read_file', { path: '/repo/file' }, 'large result')).resolves.toBe(true);
  await expect(writer.write('resumed', 'read_file', { path: '/repo/other' }, 'another result')).resolves.toBe(true);
  expect(lookup).toHaveBeenCalledTimes(1);
});

// risk: payload integrity — concurrent tool results on a resumed thread should share one database lookup.
it('coalesces concurrent cache-miss association reads', async() => {
  let resolveLookup!: (value: { log_file: string | null }) => void;
  const lookup = vi.fn(() => new Promise<{ log_file: string | null }>(resolve => { resolveLookup = resolve }));
  const writer = new ToolCallLogWriter(
    () => true,
    () => '/logs/conv-resumed.jsonl',
    (_name, args) => args,
    lookup,
  );

  const first = writer.write('resumed', 'read_file', {}, 'one');
  const second = writer.write('resumed', 'read_file', {}, 'two');
  resolveLookup({ log_file: '/logs/conv-resumed.jsonl' });
  await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
  expect(lookup).toHaveBeenCalledTimes(1);
});

// risk: payload integrity — primed start associations keep the synchronous logger hot path free of history reads.
it('uses the in-memory start association without querying history', async() => {
  const lookup = vi.fn(async() => ({ log_file: null }));
  const writer = new ToolCallLogWriter(
    () => true,
    () => '/logs/conv-live.jsonl',
    (_name, args) => args,
    lookup,
  );
  writer.associate('live', '/logs/conv-live.jsonl');

  await expect(writer.write('live', 'read_file', {}, 'result')).resolves.toBe(true);
  expect(lookup).not.toHaveBeenCalled();
});
