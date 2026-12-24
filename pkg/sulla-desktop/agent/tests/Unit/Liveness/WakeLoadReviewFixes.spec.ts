// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
// The agent suite installs Electron without its binary; importing the real package throws.
vi.mock('electron', () => {
  const electron = { app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {}, ipcRenderer: { on: vi.fn(), send: vi.fn(), invoke: vi.fn(), removeListener: vi.fn() }, ipcMain: { on: vi.fn(), handle: vi.fn() }, webContents: { getAllWebContents: () => [] }, BrowserWindow: { getAllWindows: () => [] } };
  return { ...electron, default: electron };
});
import { InternalRendererBroadcaster } from '../../../../main/InternalRendererBroadcaster';
import { RecoveryTaskIdSequence } from '../../../../main/RecoveryTaskIdSequence';
import { DirectorySizeSampler } from '../../../../main/diagnostics/DirectorySizeSampler';
import { PreviewMountHysteresis } from '../../../../pages/chat/components/files/PreviewMountHysteresis';
import { WakeGapDetector } from '../../../../services/agentState/WakeGapDetector';

describe('wake-load review fixes', () => {
  // Story: Jonathon receives wake state in shell windows and chat tabs so stale status never replays in either host
  // Asked: 2026-12-10 · Source: wake-load epic review brief, F1 / S6
  // Catches: broadcasts that omit tab hosts, duplicate a shared target, stop after one error, or send to destroyed renderers
  it('broadcasts once to each live internal renderer and isolates a target failure', () => {
    const shared = { send: vi.fn(), isDestroyed: () => false };
    const broken = { send: vi.fn(() => { throw new Error('gone'); }), isDestroyed: () => false };
    const destroyed = { send: vi.fn(), isDestroyed: () => true };
    const shellDestroyed = { send: vi.fn() };
    const broadcaster = new InternalRendererBroadcaster({
      shellWindows: () => [
        { isDestroyed: () => false, webContents: shared },
        { isDestroyed: () => true, webContents: shellDestroyed },
      ],
      tabHosts: () => [{ contents: shared }, { contents: broken }, { contents: destroyed }],
    });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(broadcaster.send('agents:state-changed', { version: 7 })).toBe(1);
    expect(shared.send).toHaveBeenCalledOnce();
    expect(broken.send).toHaveBeenCalledOnce();
    expect(destroyed.send).not.toHaveBeenCalled();
    expect(shellDestroyed.send).not.toHaveBeenCalled();
  });

  // Story: Jonathon sees one wake baseline before replayed snapshots so old pop-ups and avatar blinks do not return
  // Asked: 2026-12-10 · Source: wake-load epic review brief, F1 / S6
  // Catches: a timer gap equal to normal cadence being called wake, or a genuine sleep gap being missed
  it('detects only a gap greater than the heartbeat interval plus slack and resets after resume', () => {
    let now = 1_000;
    const detector = new WakeGapDetector({ now: () => now }, 1_250);
    now += 1_250;
    expect(detector.observe()).toBe(false);
    now += 1_251;
    expect(detector.observe()).toBe(true);
    detector.reset();
    expect(detector.observe()).toBe(false);
  });

  // Story: Jonathon's repeated unlocks each run recovery so chat continuations are never silently de-duplicated
  // Asked: 2026-12-10 · Source: wake-load epic review brief, F1
  // Catches: two unlock batches receiving the same scheduler task id
  it('gives every recovery trigger distinct task ids without mutating callers', () => {
    const source = [{ id: 'chat:resume', run: vi.fn() }];
    const ids = new RecoveryTaskIdSequence('unlock');
    expect(ids.next(source).map(task => task.id)).toEqual(['chat:resume:unlock1']);
    expect(ids.next(source).map(task => task.id)).toEqual(['chat:resume:unlock2']);
    expect(source[0].id).toBe('chat:resume');
  });

  // Story: Jonathon's resource recorder stays capped and does not block the main process while sizing directories
  // Asked: 2026-12-10 · Source: wake-load epic W5 and review brief F2
  // Catches: directory walks exceeding the entry cap or issuing more than two filesystem operations concurrently
  it('caps directory traversal and never exceeds two concurrent filesystem operations', async() => {
    let active = 0;
    let peak = 0;
    const enter = async() => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
    };
    const filesystem = {
      lstat: vi.fn(async(path: string) => {
        await enter();
        return {
          isSymbolicLink: () => false,
          isFile: () => path !== '/root',
          isDirectory: () => path === '/root',
          size: 4,
          blocks: 1,
        } as any;
      }),
      readdir: vi.fn(async() => {
        await enter();
        return Array.from({ length: 20 }, (_, index) => ({ name: `f${ index }`, isSymbolicLink: () => false })) as any;
      }),
    };
    const result = await new DirectorySizeSampler(filesystem as any, 5, 2).measure('/root');
    expect(result.truncated).toBe(true);
    expect(filesystem.lstat.mock.calls.length).toBeLessThanOrEqual(5);
    expect(peak).toBeLessThanOrEqual(2);
  });

  // Story: Jonathon can scroll briefly past a preview without reloading it, while off-screen previews still release resources
  // Asked: 2026-12-10 · Source: wake-load epic W3 and review brief F2
  // Catches: immediate unmount, a grace other than 30 seconds, or a stale timer unmounting after the preview returns
  it('keeps previews mounted for 30 seconds and cancels release when they return', () => {
    vi.useFakeTimers();
    const changes: boolean[] = [];
    const preview = new PreviewMountHysteresis(30_000, {
      setTimeout: (callback, delay) => setTimeout(callback, delay),
      clearTimeout: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    }, mounted => changes.push(mounted));
    preview.update(true);
    preview.update(false);
    vi.advanceTimersByTime(29_999);
    expect(changes).toEqual([true]);
    preview.update(true);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true]);
    preview.update(false);
    vi.advanceTimersByTime(30_000);
    expect(changes).toEqual([true, false]);
    preview.dispose();
    vi.useRealTimers();
  });
});
