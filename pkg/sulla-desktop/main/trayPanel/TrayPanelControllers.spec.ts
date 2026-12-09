// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { BookmarksPaneOpener } from '@pkg/pages/BookmarksPaneOpener';
import { TrayMenuController } from './TrayMenuController';
import { TrayDockerContainerService } from './TrayDockerContainerService';

const require = createRequire(import.meta.url);
const { DockerContainerPoller, TrayPanelStatusRefresher } = require('./TrayPanelRendererControllers.cjs') as {
  DockerContainerPoller: new (
    fetchContainers: () => Promise<unknown>, render: (snapshot: unknown) => void,
    options?: { intervalMs?: number; timeoutMs?: number; timers?: typeof globalThis; cancelRequest?: () => void },
  ) => { setContext(visible: boolean, tab: string): void };
  TrayPanelStatusRefresher: new (
    isVisible: () => boolean, refreshFilesStatus: () => Promise<unknown>, refreshDataDiskStatus: () => Promise<unknown>,
  ) => { refreshFilesIfVisible(): boolean; refreshDataDiskIfVisible(): boolean };
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

afterEach(() => vi.useRealTimers());

describe('tray Docker container polling', () => {
  it('polls only while visible on Docker and cancels an in-flight request on hide', async() => {
    // risk: resource behavior — a hidden tray panel must not keep polling the container engine.
    vi.useFakeTimers();
    const pending = deferred<{ state: string; containers: [] }>();
    const fetchContainers = vi.fn(() => pending.promise);
    const cancelRequest = vi.fn();
    const poller = new DockerContainerPoller(fetchContainers, vi.fn(), { intervalMs: 10, cancelRequest });

    poller.setContext(false, 'docker');
    poller.setContext(true, 'files');
    expect(fetchContainers).not.toHaveBeenCalled();

    poller.setContext(true, 'docker');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchContainers).toHaveBeenCalledTimes(1);
    poller.setContext(false, 'docker');
    expect(cancelRequest).toHaveBeenCalledTimes(1);
    pending.resolve({ state: 'running', containers: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchContainers).toHaveBeenCalledTimes(1);
  });

  it('never overlaps requests when the refresh interval fires during a slow response', async() => {
    // risk: resource behavior — slow Docker calls must not accumulate child processes.
    vi.useFakeTimers();
    const pending = deferred<{ state: string; containers: [] }>();
    const fetchContainers = vi.fn(() => pending.promise);
    const poller = new DockerContainerPoller(fetchContainers, vi.fn(), { intervalMs: 10, timeoutMs: 100 });

    poller.setContext(true, 'docker');
    await vi.advanceTimersByTimeAsync(30);
    expect(fetchContainers).toHaveBeenCalledTimes(1);
    pending.resolve({ state: 'running', containers: [] });
    await vi.advanceTimersByTimeAsync(0);
  });

  it('shows a plain timeout state and keeps the unresolved engine request single-flight', async() => {
    // risk: availability — a wedged Docker engine must not leave an endless spinner or spawn overlapping polls.
    vi.useFakeTimers();
    const fetchContainers = vi.fn(() => new Promise<never>(() => undefined));
    const render = vi.fn();
    const poller = new DockerContainerPoller(fetchContainers, render, { intervalMs: 20, timeoutMs: 30 });

    poller.setContext(true, 'docker');
    await vi.advanceTimersByTimeAsync(30);
    expect(render).toHaveBeenLastCalledWith({ state: 'error', containers: [] });
    await vi.advanceTimersByTimeAsync(100);
    expect(fetchContainers).toHaveBeenCalledTimes(1);
  });

  it('reports a stopped Docker backend without trying to execute a container listing', async() => {
    // risk: availability — a stopped backend should render a plain stopped state, not raw CLI errors.
    const runClient = vi.fn();
    const service = new TrayDockerContainerService(() => ({ runClient } as any), () => 'STOPPED');

    await expect(service.list()).resolves.toEqual({ state: 'stopped', containers: [] });
    expect(runClient).not.toHaveBeenCalled();
  });

  it('reports a starting backend without trying to execute a container listing', async() => {
    // risk: availability — Docker startup should be a plain state, not a failed CLI attempt.
    const runClient = vi.fn();
    const service = new TrayDockerContainerService(() => ({ runClient } as any), () => 'STARTING');

    await expect(service.list()).resolves.toEqual({ state: 'starting', containers: [] });
    expect(runClient).not.toHaveBeenCalled();
  });

  it('maps the configured Docker CLI rows to container names, images, running state, and status', async() => {
    // risk: data accuracy — the tray must reflect the same running and stopped rows as Docker.vue.
    const process = new EventEmitter() as any;
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.kill = vi.fn();
    const rows = [
      { Names: 'web', Image: 'nginx:1', State: 'running', Status: 'Up 2 hours' },
      { Names: '/worker', Image: 'busybox:latest', State: 'exited', Status: 'Exited (0) 1 hour ago' },
    ].map(row => JSON.stringify(row)).join('\n');
    const runClient = vi.fn(() => {
      queueMicrotask(() => {
        process.stdout.end(rows);
        process.stderr.end();
        setImmediate(() => process.emit('close', 0, null));
      });
      return process;
    });
    const service = new TrayDockerContainerService(() => ({ runClient } as any), () => 'STARTED');

    await expect(service.list()).resolves.toEqual({
      state: 'running',
      containers: [
        { name: 'web', image: 'nginx:1', state: 'running', status: 'Up 2 hours' },
        { name: 'worker', image: 'busybox:latest', state: 'stopped', status: 'Exited (0) 1 hour ago' },
      ],
    });
    expect(runClient).toHaveBeenCalledWith(['ps', '-a', '--no-trunc', '--format={{json .}}'], 'stream');
  });

  it('shares an in-flight listing instead of returning a false Docker error', async() => {
    // risk: availability — a duplicate refresh must not flash a false Docker error or launch a second CLI process.
    const process = new EventEmitter() as any;
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.kill = vi.fn();
    const runClient = vi.fn(() => process);
    const service = new TrayDockerContainerService(() => ({ runClient } as any), () => 'STARTED');

    const first = service.list();
    const second = service.list();
    await new Promise(resolve => setImmediate(resolve));
    expect(runClient).toHaveBeenCalledTimes(1);

    process.stdout.end(JSON.stringify({ Names: 'web', Image: 'nginx:1', State: 'running', Status: 'Up 10 minutes' }));
    process.stderr.end();
    await new Promise(resolve => setImmediate(() => {
      process.emit('close', 0, null);
      resolve(undefined);
    }));
    const results = await Promise.all([first, second]);
    expect(results).toEqual([
      { state: 'running', containers: [{ name: 'web', image: 'nginx:1', state: 'running', status: 'Up 10 minutes' }] },
      { state: 'running', containers: [{ name: 'web', image: 'nginx:1', state: 'running', status: 'Up 10 minutes' }] },
    ]);
  });

  it('turns Docker CLI failures into a plain error state instead of exposing stderr', async() => {
    // risk: availability/privacy — transient Docker diagnostics should not be rendered as panel content.
    const process = new EventEmitter() as any;
    process.stdout = new PassThrough();
    process.stderr = new PassThrough();
    process.kill = vi.fn();
    const runClient = vi.fn(() => {
      queueMicrotask(() => {
        process.stderr.end('cannot connect to Docker');
        setImmediate(() => process.emit('close', 1, null));
      });
      return process;
    });
    const service = new TrayDockerContainerService(() => ({ runClient } as any), () => 'STARTED');

    await expect(service.list()).resolves.toEqual({ state: 'error', containers: [] });
  });
});

describe('tray Files and data-disk status refresh', () => {
  it('runs the periodic status refreshes only while the panel is visible', async() => {
    // risk: data freshness — hidden timers must not make status updates fail or run off-screen.
    const visibility = { visible: false };
    const refreshFilesStatus = vi.fn(async() => undefined);
    const refreshDataDiskStatus = vi.fn(async() => undefined);
    const refresher = new TrayPanelStatusRefresher(
      () => visibility.visible,
      refreshFilesStatus,
      refreshDataDiskStatus,
    );

    expect(refresher.refreshFilesIfVisible()).toBe(false);
    expect(refresher.refreshDataDiskIfVisible()).toBe(false);
    await Promise.resolve();
    expect(refreshFilesStatus).not.toHaveBeenCalled();
    expect(refreshDataDiskStatus).not.toHaveBeenCalled();

    visibility.visible = true;
    expect(refresher.refreshFilesIfVisible()).toBe(true);
    expect(refresher.refreshDataDiskIfVisible()).toBe(true);
    await Promise.resolve();
    expect(refreshFilesStatus).toHaveBeenCalledTimes(1);
    expect(refreshDataDiskStatus).toHaveBeenCalledTimes(1);

    visibility.visible = false;
    refresher.refreshFilesIfVisible();
    refresher.refreshDataDiskIfVisible();
    await Promise.resolve();
    expect(refreshFilesStatus).toHaveBeenCalledTimes(1);
    expect(refreshDataDiskStatus).toHaveBeenCalledTimes(1);
  });
});

describe('tray section actions', () => {
  it('opens a mode once for a double click and closes the panel only after opening', async() => {
    // risk: user intent — a double click must not create two tabs or leave a duplicate tray window.
    let finish!: () => void;
    const sendAgentCommand = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const closePanel = vi.fn();
    const controller = new TrayMenuController({
      showMainWindow: vi.fn(), sendAgentCommand, closePanel,
    });

    const first = controller.open({ type: 'section', mode: 'chat' });
    await controller.open({ type: 'section', mode: 'chat' });
    expect(sendAgentCommand).toHaveBeenCalledTimes(1);
    expect(closePanel).not.toHaveBeenCalled();
    finish();
    await expect(first).resolves.toBe(true);
    expect(closePanel).toHaveBeenCalledTimes(1);
    await expect(controller.open({ type: 'section', mode: 'chat' })).resolves.toBe(false);
  });

  it('opens Bookmarks without toggling an already-open pane closed', () => {
    // risk: user intent — repeated tray clicks must leave the Bookmarks pane open.
    let open = true;
    const setOpen = vi.fn((value: boolean) => { open = value; });
    const opener = new BookmarksPaneOpener(setOpen);

    opener.open();
    opener.open();
    expect(setOpen).toHaveBeenNthCalledWith(1, true);
    expect(setOpen).toHaveBeenNthCalledWith(2, true);
    expect(open).toBe(true);
  });

  it('routes Capture Studio through the existing AgentRouter open command', async() => {
    // risk: navigation — tray activation should reuse the app's deduped Capture Studio tab.
    const sendAgentCommand = vi.fn(async() => undefined);
    const controller = new TrayMenuController({
      showMainWindow: vi.fn(), sendAgentCommand, closePanel: vi.fn(),
    });

    await expect(controller.open({ type: 'capture-studio' })).resolves.toBe(true);
    expect(sendAgentCommand).toHaveBeenCalledWith({ command: 'open-tab', mode: 'capture-studio' });
  });
});
