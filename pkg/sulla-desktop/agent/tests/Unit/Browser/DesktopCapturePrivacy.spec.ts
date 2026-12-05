// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ScreenshotWorker } from '../../../tools/capture/screenshot';
import { ListScreensWorker } from '../../../tools/capture/list_screens';
import { RecorderStartWorker } from '../../../tools/capture/recorder_start';
import { RecorderStopWorker } from '../../../tools/capture/recorder_stop';
import { RecorderStatusWorker } from '../../../tools/capture/recorder_status';
import { ScreenSetWorker } from '../../../tools/capture/screen_set';
import { CredentialFilledDocumentGuard } from '../../../../main/browserTabs/CredentialFilledDocumentGuard';

const edge = vi.hoisted(() => ({
  contents: [] as { isDestroyed: () => boolean }[],
  getSources: vi.fn(),
  home: '',
  rpc: vi.fn(async() => ({ started: true, stopped: true, sessionDir: '/synthetic/recording' })),
}));
vi.mock('electron', () => ({
  desktopCapturer: { getSources: edge.getSources },
  screen: { getPrimaryDisplay: () => ({ size: { width: 10, height: 10 }, scaleFactor: 1 }) },
  webContents: { getAllWebContents: () => edge.contents },
}));
vi.mock('@pkg/utils/screenRecordingPermission', () => ({ ScreenRecordingPermission: class {
  blockedReason() { return null }
} }));
vi.mock('@pkg/agent/utils/sullaPaths', () => ({ resolveSullaHomeDir: () => edge.home }));
vi.mock('@pkg/main/captureStudioRpc', () => ({ callCaptureStudio: edge.rpc, isCaptureStudioReady: () => true }));

const pixels = Buffer.from('synthetic screenshot');
const source = {
  id: 'window:1:0',
  name: 'synthetic window title',
  thumbnail: { toPNG: () => pixels, getSize: () => ({ width: 10, height: 10 }) },
};

const screenshot = () => new ScreenshotWorker()['_validatedCall']({ sourceId: source.id });
const list = () => new ListScreensWorker()['_validatedCall']({});

function tab() {
  const wc = { isDestroyed: vi.fn(() => false) };
  edge.contents.push(wc);
  return { wc, fill: () => CredentialFilledDocumentGuard.forWebContents(wc as any).markCredentialFilled() };
}

describe('agent desktop capture privacy (R7-01)', () => {
  beforeEach(() => {
    edge.home = mkdtempSync(join(tmpdir(), 'synthetic-capture-'));
    edge.contents = [];
    edge.getSources.mockReset().mockResolvedValue([source]);
    edge.rpc.mockClear();
  });
  afterEach(() => rmSync(edge.home, { recursive: true, force: true }));

  it('does not touch desktop capture while a sticky tab is live, but resumes when it is destroyed', async() => {
    const { wc, fill } = tab();
    fill();
    CredentialFilledDocumentGuard.forWebContents(wc as any).clearForNewDocument();

    expect.soft(await screenshot()).toMatchObject({ successBoolean: false });
    expect.soft(await list()).toMatchObject({ successBoolean: false });
    expect.soft(edge.getSources).not.toHaveBeenCalled();
    expect.soft(readdirSync(edge.home)).toEqual([]);

    wc.isDestroyed.mockReturnValue(true);
    expect(await list()).toMatchObject({ successBoolean: true });
    const result = await screenshot();
    expect(result.successBoolean).toBe(true);
    expect(readFileSync((result as any).screenshot.path)).toEqual(pixels);
  });

  it.each([false, true])('drops in-flight pixels and source names even if destroyed=%s before completion', async(destroyed) => {
    let complete!: (sources: typeof source[]) => void;
    edge.getSources.mockReturnValue(new Promise(resolve => { complete = resolve }));
    const pendingScreenshot = screenshot();
    const pendingList = list();
    const { wc, fill } = tab();
    fill();
    wc.isDestroyed.mockReturnValue(destroyed);
    complete([source]);

    expect.soft(await pendingScreenshot).toMatchObject({ successBoolean: false });
    expect.soft(await pendingList).toMatchObject({ successBoolean: false });
    expect(readdirSync(edge.home)).toEqual([]);
  });

  it('never starts an agent recording that could continue writing after a later fill', async() => {
    const results = await Promise.all([
      new RecorderStartWorker()['_validatedCall']({}),
      new RecorderStopWorker()['_validatedCall']({}),
      new RecorderStatusWorker()['_validatedCall']({}),
      new ScreenSetWorker()['_validatedCall']({ sourceId: source.id }),
    ]);
    expect(results.every(result => !result.successBoolean)).toBe(true);
    expect(edge.rpc).not.toHaveBeenCalled();
  });
});
