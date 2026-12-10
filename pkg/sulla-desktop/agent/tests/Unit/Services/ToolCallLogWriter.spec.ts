// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { expect, it, vi } from 'vitest';

import { ToolCallLogWriter } from '@pkg/agent/services/ToolCallLogWriter';

// risk: agent latency and payload integrity — cache misses must return immediately, then later calls confirm once the association is loaded.
it('returns unconfirmed without waiting for a slow lookup, then confirms with the cached association', async() => {
  let resolveLookup!: (value: { log_file: string | null }) => void;
  const lookup = vi.fn(() => new Promise<{ log_file: string | null }>(resolve => { resolveLookup = resolve }));
  const writer = new ToolCallLogWriter(
    () => true,
    () => '/logs/conv-resumed.jsonl',
    (_name, args) => args,
    lookup,
  );

  await expect(writer.write('resumed', 'read_file', { path: '/repo/file' }, 'large result')).resolves.toBe(false);
  await expect(writer.write('resumed', 'read_file', { path: '/repo/other' }, 'another result')).resolves.toBe(false);
  expect(lookup).toHaveBeenCalledTimes(1);

  resolveLookup({ log_file: '/logs/conv-resumed.jsonl' });
  await new Promise<void>(resolve => setImmediate(resolve));
  await expect(writer.write('resumed', 'read_file', { path: '/repo/third' }, 'final result')).resolves.toBe(true);
  expect(lookup).toHaveBeenCalledTimes(1);
});

// risk: payload integrity — a database failure must not become a cached negative association that prevents retry.
it('does not cache a failed association lookup and retries on a later tool call', async() => {
  const lookup = vi.fn()
    .mockRejectedValueOnce(new Error('synthetic history lookup failure'))
    .mockResolvedValue({ log_file: '/logs/conv-resumed.jsonl' });
  const writer = new ToolCallLogWriter(
    () => true,
    () => '/logs/conv-resumed.jsonl',
    (_name, args) => args,
    lookup,
  );

  await expect(writer.write('resumed', 'read_file', {}, 'first')).resolves.toBe(false);
  expect(lookup).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  await Promise.resolve();

  await expect(writer.write('resumed', 'read_file', {}, 'second')).resolves.toBe(false);
  expect(lookup).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  await expect(writer.write('resumed', 'read_file', {}, 'third')).resolves.toBe(true);
  expect(lookup).toHaveBeenCalledTimes(2);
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
