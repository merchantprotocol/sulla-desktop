// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { openCaptureStudio } = vi.hoisted(() => ({ openCaptureStudio: vi.fn() }));

vi.mock('electron', () => ({
  BrowserWindow: { getAllWindows: () => [] },
  desktopCapturer: { getSources: vi.fn() },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  screen: { getPrimaryDisplay: () => ({ size: { width: 640, height: 480 } }) },
}));
vi.mock('@pkg/window', () => ({ openCaptureStudio }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

describe('Capture Studio agent RPC surfaces', () => {
  beforeEach(() => {
    vi.resetModules();
    openCaptureStudio.mockReset();
  });

  it('refuses an agent RPC when Studio is closed without opening UI', async() => {
    // risk: camera listing or another capture tool activates Studio over the human's current window
    const { callCaptureStudio } = await import('./captureStudioRpc');

    await expect(callCaptureStudio('camera.list')).rejects.toThrow('Ask the human to open Capture Studio');
    expect(openCaptureStudio).not.toHaveBeenCalled();
  });

  it('preserves the explicit UI caller open-on-demand path', async() => {
    // risk: a human UI action that starts capture loses the existing open-on-demand behavior
    const { callCaptureStudio } = await import('./captureStudioRpc');

    await expect(callCaptureStudio('recorder.start', {}, { openIfMissing: true, openWaitMs: 0 }))
      .rejects.toThrow('CaptureStudio did not register');
    expect(openCaptureStudio).toHaveBeenCalledOnce();
  });
});
