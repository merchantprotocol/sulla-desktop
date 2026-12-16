// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ChatViewOnScreenProbe, ChatViewPixelAnalyzer, ChildViewInspector } from './ChatViewOnScreenProbe';

type Rgb = readonly [number, number, number];
const SENTINEL: Rgb = [0x0a, 0x0e, 0x14]; // CHAT_VIEW_NATIVE_BACKGROUND: no theme paints it
const PROTOCOL_DARK: Rgb = [0x0d, 0x11, 0x17]; // protocol-dark page background
const TEXT: Rgb = [0xc9, 0xd1, 0xd9];
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];

/**
 * A NativeImage stand-in. `pixel(i, count)` gives the colour of the i-th pixel of the
 * downscaled frame; bitmaps are BGRA like Electron's toBitmap().
 */
const frame = (pixel: (index: number, count: number) => Rgb, size = { width: 1280, height: 800 }, byteOrder: 'bgra' | 'rgba' = 'bgra') => ({
  isEmpty: () => false,
  resize: ({ width }: { width: number }) => {
    const height = Math.max(1, Math.round(size.height * width / size.width));
    const count = width * height;
    const bitmap = Buffer.alloc(count * 4);
    for (let i = 0; i < count; i++) {
      const [r, g, b] = pixel(i, count);
      bitmap.set(byteOrder === 'bgra' ? [b, g, r, 255] : [r, g, b, 255], i * 4);
    }
    return { getSize: () => ({ width, height }), toBitmap: () => bitmap };
  },
});
const uniform = (rgb: Rgb) => frame(() => rgb);
/** `fraction` of the pixels are `rgb`, the rest `rest`, interleaved like sparse text. */
const mix = (rgb: Rgb, fraction: number, rest: Rgb) => frame((i, count) => (i < Math.round(count * fraction) ? rgb : rest));

describe('ChatViewPixelAnalyzer', () => {
  const analyzer = new ChatViewPixelAnalyzer();

  // Story S5: a black/never-presented chat view is detected by its pixels
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: the bare native view background not being judged black
  it('judges a uniform native-background (#0a0e14) or pure black frame as all-black', () => {
    // risk: data accuracy — telemetry says complete while the user sees black
    expect(analyzer.analyze(uniform(SENTINEL) as any)).toEqual({
      status: 'captured', width: 64, height: 40, blackFraction: 1, avgColor: '#0a0e14', allBlack: true,
    });
    expect(analyzer.analyze(uniform(BLACK) as any)).toMatchObject({ blackFraction: 1, avgColor: '#000000', allBlack: true });
  });

  // Story S5 (#3980): the protocol-dark theme paints #0d1117, which must never read as black
  // Catches: a correctly painted dark chat logged as a black failure (and needlessly "recovered")
  it('does not judge a protocol-dark (#0d1117) chat with sparse text as black', () => {
    // risk: data accuracy — false black verdicts on a dark theme
    const sparseText = frame(i => (i % 37 === 0 ? TEXT : PROTOCOL_DARK));
    expect(analyzer.analyze(sparseText as any)).toMatchObject({ status: 'captured', blackFraction: 0, allBlack: false });
    expect(analyzer.analyze(uniform(PROTOCOL_DARK) as any)).toMatchObject({ blackFraction: 0, allBlack: false });
  });

  // Catches: the tolerance window drifting (too wide swallows themes, too narrow misses the sentinel)
  it('matches the sentinel within a tolerance of 2 per channel only', () => {
    // risk: data accuracy — colour matching bounds
    expect(analyzer.analyze(uniform([0x0c, 0x10, 0x16]) as any)).toMatchObject({ blackFraction: 1, allBlack: true });
    expect(analyzer.analyze(uniform([0x0d, 0x0e, 0x14]) as any)).toMatchObject({ blackFraction: 0, allBlack: false });
  });

  // Catches: the 98 % threshold or fraction rounding being off by one step
  it('calls a frame black at >= 98 % dark pixels and reports the fraction to three places', () => {
    // risk: data accuracy — threshold boundary
    // 64x40 = 2560 pixels.
    const at98 = analyzer.analyze(mix(SENTINEL, 0.98, WHITE) as any);
    expect(at98).toMatchObject({ blackFraction: 0.98, allBlack: true });
    const at97 = analyzer.analyze(mix(SENTINEL, 0.97, WHITE) as any);
    expect(at97).toMatchObject({ blackFraction: 0.97, allBlack: false });
    expect(analyzer.analyze(mix(BLACK, 1 / 3, WHITE) as any)).toMatchObject({ blackFraction: 0.333, allBlack: false });
  });

  // Catches: wrong channel order or averaging in the reported avg colour
  it('reports the average colour of the frame as #rrggbb', () => {
    // risk: data accuracy — avg colour shown in [TabOpen] logs
    expect(analyzer.analyze(mix(BLACK, 0.5, WHITE) as any)).toMatchObject({ blackFraction: 0.5, avgColor: '#808080' });
    expect(analyzer.analyze(uniform([0x20, 0x40, 0x80]) as any)).toMatchObject({ avgColor: '#204080', blackFraction: 0 });
  });

  // Catches: a platform byte-order difference hiding a black frame
  it('still detects the sentinel when the bitmap arrives as RGBA instead of BGRA', () => {
    // risk: data accuracy — platform byte order
    expect(analyzer.analyze(frame(() => SENTINEL, undefined, 'rgba') as any)).toMatchObject({ allBlack: true });
  });

  it('reports an empty capture as unavailable rather than passing it', () => {
    // risk: data accuracy — an empty frame must never count as on screen
    expect(analyzer.analyze({ isEmpty: () => true } as any)).toEqual({ status: 'unavailable', reason: 'empty-image' });
  });
});

/** A manual clock so capture timeouts are deterministic. */
class ManualClock {
  private timers: { at: number; callback: () => void; handle: number }[] = [];
  private now = 0;
  private next = 1;
  setTimeout = (callback: () => void, delayMs: number) => {
    const handle = this.next++;
    this.timers.push({ at: this.now + delayMs, callback, handle });
    return handle;
  };

  clearTimeout = (handle: unknown) => { this.timers = this.timers.filter(timer => timer.handle !== handle) };
  advance(ms: number) {
    this.now += ms;
    const due = this.timers.filter(timer => timer.at <= this.now);
    this.timers = this.timers.filter(timer => timer.at > this.now);
    for (const timer of due) timer.callback();
  }
}

const tabView = (label: string, options: { bounds?: any; visible?: boolean; capture?: () => unknown } = {}) => ({
  label,
  getBounds: vi.fn(() => options.bounds ?? { x: 72, y: 40, width: 1000, height: 700 }),
  getVisible: vi.fn(() => options.visible ?? true),
  webContents: {
    id: 1,
    isDestroyed: () => false,
    capturePage: vi.fn(options.capture ?? (() => Promise.resolve(uniform(WHITE)))),
  },
});
const window = (children: any[], options: { visible?: boolean; minimized?: boolean; size?: [number, number] } = {}) => ({
  contentView: { children },
  getContentSize: () => options.size ?? [1200, 800],
  isVisible: () => options.visible ?? true,
  isMinimized: () => options.minimized ?? false,
});
const probeFor = (tabHosts: any[], clock = new ManualClock()) => {
  const inspector = new ChildViewInspector(view => (tabHosts.includes(view)
    ? { label: (view as any).label, tabHost: true }
    : null));
  return { probe: new ChatViewOnScreenProbe(inspector, new ChatViewPixelAnalyzer(), clock), clock };
};
const flush = () => new Promise(resolve => setImmediate(resolve));

describe('ChatViewOnScreenProbe', () => {
  // Story S5: [TabOpen] complete only with a real on-screen check
  // Asked: 2026-12-15 4:11 PM PT · Source: chat (ACCEPTANCE-chat-tabs-never-black.md)
  // Catches: a view on top, sized and painted not being reported as passing
  it('passes a chat view that is in the child list, on top of other tabs, inside the window and painted', async() => {
    // risk: business logic — on-screen verdict
    const other = tabView('tab:other:chat');
    const view = tabView('tab:me:chat');
    const overlay = { label: 'overlay', getBounds: () => ({ x: 0, y: 0, width: 10, height: 10 }) };
    const { probe } = probeFor([other, view]);
    const report = await probe.probe({ owner: window([other, view, overlay]) as any, view: view as any, tabId: 'me' }, 'firstChatPaint', () => true);

    expect(report).toMatchObject({
      phase: 'firstChatPaint', inChildList: true, childIndex: 1, childCount: 3, topOfOrder: true, nonZero: true,
      onWindow: true, visible: true, windowVisible: true, failure: null, pixels: { status: 'captured', allBlack: false },
    });
    expect(report.above).toEqual(['view']);
  });

  // Story S5 (#3980): only the centre half of the view is captured
  it('captures only the centre half of the view', async() => {
    // risk: business logic — capture region (cost and judging the chat body)
    const view = tabView('tab:me:chat', { bounds: { x: 72, y: 40, width: 1001, height: 701 } });
    const { probe } = probeFor([view]);
    await probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    expect(view.webContents.capturePage).toHaveBeenCalledExactlyOnceWith({ x: 250, y: 175, width: 500, height: 350 });
  });

  // Catches: a view painting only its background being reported as on screen
  it('reports black when the captured frame is the native background', async() => {
    // risk: data accuracy — black view must be a failure
    const view = tabView('tab:me:chat', { capture: () => Promise.resolve(uniform(SENTINEL)) });
    const { probe } = probeFor([view]);
    const report = await probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    expect(report.failure).toBe('black');
    expect(report.pixels).toMatchObject({ status: 'captured', blackFraction: 1, avgColor: '#0a0e14' });
  });

  // Catches: detached, covered, zero-size, off-window or hidden views counted as on screen
  it.each([
    ['not in the child list', (view: any, other: any) => ({ children: [other], tabHosts: [view, other] })],
    ['covered by another tab host', (view: any, other: any) => ({ children: [view, other], tabHosts: [view, other] })],
  ])('reports offscreen without capturing when the view is %s', async(_name, layout) => {
    // risk: business logic — offscreen detection
    const view = tabView('tab:me:chat');
    const other = tabView('tab:other:chat');
    const { children, tabHosts } = layout(view, other);
    const { probe } = probeFor(tabHosts);
    const report = await probe.probe({ owner: window(children) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    expect(report.failure).toBe('offscreen');
    expect(report.pixels).toEqual({ status: 'skipped', reason: 'offscreen' });
    expect(view.webContents.capturePage).not.toHaveBeenCalled();
  });

  it.each([
    ['0x0', { bounds: { x: 0, y: 0, width: 0, height: 0 } }, { nonZero: false }],
    ['smaller than 50x50', { bounds: { x: 0, y: 0, width: 49, height: 600 } }, { nonZero: false }],
    ['outside the window', { bounds: { x: 1300, y: 0, width: 400, height: 400 } }, { onWindow: false }],
    ['hidden', { visible: false }, { visible: false }],
  ])('reports offscreen when the view is %s', async(_name, options, fields) => {
    // risk: business logic — offscreen detection
    const view = tabView('tab:me:chat', options);
    const { probe } = probeFor([view]);
    const report = await probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    expect(report).toMatchObject({ ...fields, failure: 'offscreen' });
    expect(view.webContents.capturePage).not.toHaveBeenCalled();
  });

  // Story S5: capture timeout -> unverified
  // Catches: a hung capturePage() holding the record open or being counted as a pass
  it('reports unverified when capturePage() does not answer within the timeout', async() => {
    // risk: business logic — capture timeout
    const view = tabView('tab:me:chat', { capture: () => new Promise(() => undefined) });
    const { probe, clock } = probeFor([view]);
    const pending = probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    await flush();
    clock.advance(ChatViewOnScreenProbe.CAPTURE_TIMEOUT_MS - 1);
    let settled = false;
    void pending.then(() => { settled = true });
    await flush();
    expect(settled).toBe(false);
    clock.advance(1);
    const report = await pending;
    expect(report.failure).toBe('unverified');
    expect(report.pixels).toEqual({ status: 'unavailable', reason: 'capture-timeout-1000ms' });
  });

  it('reports unverified when capturePage() fails or the window is minimized', async() => {
    // risk: business logic — unprovable frames are never complete
    const failing = tabView('tab:me:chat', { capture: () => Promise.reject(new Error('no frame')) });
    const first = probeFor([failing]);
    const failed = await first.probe.probe({ owner: window([failing]) as any, view: failing as any, tabId: 'me' }, 'attached', () => true);
    expect(failed).toMatchObject({ failure: 'unverified', pixels: { status: 'unavailable', reason: 'no frame' } });

    const view = tabView('tab:me:chat');
    const second = probeFor([view]);
    const minimized = await second.probe.probe({ owner: window([view], { minimized: true }) as any, view: view as any, tabId: 'me' }, 'attached', () => true);
    expect(minimized).toMatchObject({ failure: 'unverified', windowVisible: false, pixels: { status: 'skipped', reason: 'window-hidden' } });
    expect(view.webContents.capturePage).not.toHaveBeenCalled();
  });

  // Catches: a tab the user switched away from being captured or blamed as a failure
  it('never captures a hidden tab and reports hidden when it is switched away during capture', async() => {
    // risk: business logic — privacy/cost: no capture of hidden tabs; no false failures
    const view = tabView('tab:me:chat');
    const { probe } = probeFor([view]);
    const before = await probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => false);
    expect(before).toMatchObject({ failure: 'hidden', pixels: { status: 'skipped', reason: 'tab-hidden' } });
    expect(view.webContents.capturePage).not.toHaveBeenCalled();

    let visible = true;
    view.webContents.capturePage.mockImplementation(() => { visible = false; return Promise.resolve(uniform(SENTINEL)) });
    const during = await probe.probe({ owner: window([view]) as any, view: view as any, tabId: 'me' }, 'attached', () => visible);
    expect(during.failure).toBe('hidden');
  });
});
