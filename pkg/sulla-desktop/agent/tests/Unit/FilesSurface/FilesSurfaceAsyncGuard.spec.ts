// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, it, expect, vi } from 'vitest';
import { FilesSurfaceAsyncGuard } from '@pkg/main/filesSurface/FilesSurfaceAsyncGuard';
describe('Files surface async deadlines', () => {
  // Story: Jonathon can reliably drive hidden Files editors without hangs or leaked state
  // Asked: 2027-01-01 · Source: Files QA-PATH.md / PO Feature Brief, Q1 and nine secondary fixes
  // Catches: hung renderer calls blocking all subsequent surface work
  it.each(['cdp','javascript'])('times out hung %s and clears deadline timers', async(kind) => {
    vi.useFakeTimers();
    try {
      const contents = { debugger: { sendCommand: () => new Promise(() => {}) }, executeJavaScript: () => new Promise(() => {}) } as any;
      const guard = new FilesSurfaceAsyncGuard();
      const operation = guard.enqueue(() => kind === 'cdp' ? FilesSurfaceAsyncGuard.sendCommand(contents, 'Input.insertText') : FilesSurfaceAsyncGuard.executeJavaScript(contents, '1'));
      const rejection = expect(operation).rejects.toThrow(/Timed out/);
      await vi.advanceTimersByTimeAsync(12001);
      await rejection;
      await expect(guard.enqueue(async() => 'next')).resolves.toBe('next');
      expect(vi.getTimerCount()).toBe(0);
    } finally { vi.useRealTimers(); }
  });
});
