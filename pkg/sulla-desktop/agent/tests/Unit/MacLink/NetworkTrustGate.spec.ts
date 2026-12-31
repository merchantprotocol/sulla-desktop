// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Story 7: LAN-only Mac-to-Mac surfaces run only on a network the person trusted.
 * The real gate and trust store run against a fake clock, network monitor, file system and IPC.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { NetworkTrustGate } from '@pkg/main/macLink/network/NetworkTrustGate';
import { NetworkTrustIpcController } from '@pkg/main/macLink/network/NetworkTrustIpcController';
import { NetworkTrustStore } from '@pkg/main/macLink/network/NetworkTrustStore';
import { NetworkTrustChannels } from '@pkg/shared/macLinkNetworkTrust';

const ipc = vi.hoisted(() => ({ handlers: new Map<string, (event: unknown, input: unknown) => Promise<unknown>>(), window: { current: null as unknown }, windows: [] as unknown[] }));

vi.mock('electron', () => ({
  app:           { on: () => undefined, removeListener: () => undefined },
  ipcMain:       {
    handle:        (channel: string, handler: (event: unknown, input: unknown) => Promise<unknown>) => ipc.handlers.set(channel, handler),
    removeHandler: (channel: string) => ipc.handlers.delete(channel),
  },
  BrowserWindow: { getAllWindows: () => ipc.windows, fromWebContents: () => ipc.window.current },
}));

const identity = (name: string) => ({ key: `${ name }-mac|10.0.0.0/24`, gatewayMac: `${ name }-mac`, subnet: '10.0.0.0/24', displayName: name });
const home = identity('home');
const cafe = identity('cafe');
const DEBOUNCE_MS = 1500;

/** Lets the gate's queued promises (store reads, surface start/stop) finish. */
const settle = () => vi.advanceTimersByTimeAsync(0);
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms);

async function createGate() {
  let listener: (value: ReturnType<typeof identity> | null) => void = () => undefined;
  const monitor = {
    on:    (_event: 'changed', callback: typeof listener) => { listener = callback; return () => undefined },
    start: async() => undefined,
    stop:  () => undefined,
  };
  const files = new Map<string, string>();
  const store = new NetworkTrustStore('/fake/trust.json', {
    readFile: async(path: string) => {
      const value = files.get(path);
      if (value === undefined) throw Object.assign(new Error('missing'), { code: 'ENOENT' });
      return value;
    },
    mkdir:     async() => undefined,
    writeFile: async(path: string, data: string) => { files.set(path, data) },
    rename:    async(from: string, to: string) => { files.set(to, files.get(from)!); files.delete(from) },
    unlink:    async(path: string) => { files.delete(path) },
  });
  const gate = new NetworkTrustGate(monitor as any, store, { setTimeout, clearTimeout } as any);
  const surface = { running: false, start: async() => { surface.running = true }, stop: async() => { surface.running = false } };
  const questions: string[] = [];
  gate.on('trust-question', question => questions.push(question.key));
  gate.registerLanLinkSurface(surface);
  await gate.start();
  const join = (value: ReturnType<typeof identity> | null) => listener(value);
  return { gate, store, surface, questions, join };
}

describe('Story 7: network trust gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    ipc.handlers.clear();
    ipc.windows.length = 0;
  });

  // Story 7: LAN surfaces close the moment the Mac leaves a trusted network
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: the LAN listener or Bonjour staying open on a new or unreadable network
  it.each([['another network', cafe], ['no identifiable network', null]])('stops LAN surfaces at once on a change to %s', async(_label, next) => {
    const { gate, store, surface, join } = await createGate();
    await store.set(home.key, 'trusted', 'home');
    join(home);
    await wait(DEBOUNCE_MS);
    expect(surface.running).toBe(true);

    join(next);
    await settle();

    expect(gate.state).toBe('untrusted');
    expect(surface.running).toBe(false);
  });

  // Story 7: A network the Mac only passes through never opens LAN surfaces
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: a flapping connection enabling or prompting for a network that did not stay
  it('waits for a network to hold still before trusting or asking', async() => {
    const { store, surface, questions, join } = await createGate();
    await store.set(home.key, 'trusted', 'home');

    join(home);
    await wait(DEBOUNCE_MS - 1);
    expect(surface.running).toBe(false);

    join(cafe);
    await wait(DEBOUNCE_MS);

    expect(surface.running).toBe(false);
    expect(questions).toEqual([cafe.key]);
  });

  // Story 7: The person is asked once per visit to an unknown network, and again on a later visit after "not now"
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: a repeated prompt on every probe, or LAN opening without a yes
  it('asks once per visit and keeps LAN off until the answer is yes', async() => {
    const { gate, surface, questions, join } = await createGate();

    join(cafe);
    await wait(DEBOUNCE_MS);
    join(cafe);
    await wait(DEBOUNCE_MS);
    expect(questions).toEqual([cafe.key]);
    expect(surface.running).toBe(false);

    await gate.answer({ key: cafe.key, decision: 'not-now' });
    join(null);
    join(cafe);
    await wait(DEBOUNCE_MS);

    expect(questions).toEqual([cafe.key, cafe.key]);
    expect(surface.running).toBe(false);
  });

  // Story 7: A network marked Public is never asked about again and never opens LAN surfaces
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: a public network being prompted again or treated as trusted
  it('never asks again about a Public network', async() => {
    const { gate, surface, questions, join } = await createGate();
    join(cafe);
    await wait(DEBOUNCE_MS);
    await gate.answer({ key: cafe.key, decision: 'public' });

    join(null);
    join(cafe);
    await wait(DEBOUNCE_MS);

    expect(questions).toEqual([cafe.key]);
    expect(surface.running).toBe(false);
  });

  // Story 7: A late answer about a network the Mac has left changes nothing
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: "Trust" clicked on an old prompt opening LAN surfaces on a different network
  it('rejects an IPC answer carrying a stale network key', async() => {
    const { gate, store, surface, join } = await createGate();
    new NetworkTrustIpcController(gate, store).register();
    const mainFrame = { url: 'app://./index.html' };
    ipc.window.current = {};
    const answer = (key: string) => ipc.handlers.get(NetworkTrustChannels.answer)!(
      { sender: { mainFrame }, senderFrame: mainFrame }, { key, decision: 'trusted' });

    join(home);
    await wait(DEBOUNCE_MS);
    join(cafe);
    await wait(DEBOUNCE_MS);

    expect(await answer(home.key)).toEqual({ ok: false });
    expect(surface.running).toBe(false);
    expect(await store.list()).toEqual([]);

    expect(await answer(cafe.key)).toEqual({ ok: true });
    expect(surface.running).toBe(true);
  });

  // Story 7: The question about an unknown network reaches the open app window
  // Asked: 2026-12-30 · Source: Epic A coding-manager brief, network trust gate (#4917)
  // Catches: the prompt never appearing, so the person can never trust a network
  it('sends the trust question to a loaded app window', async() => {
    const { gate, store, join } = await createGate();
    // Like Electron, the page URL lives on webContents; BrowserWindow has no getURL().
    const send = vi.fn();
    ipc.windows.push({
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, isLoading: () => false, getURL: () => 'app://./index.html', send },
    });
    new NetworkTrustIpcController(gate, store).register();

    join(cafe);
    await wait(DEBOUNCE_MS);

    expect(send).toHaveBeenCalledWith(NetworkTrustChannels.question, expect.objectContaining({ key: cafe.key }));
  });
});
