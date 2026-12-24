// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

const desktopMountMocks = vi.hoisted(() => ({
  rolloutRequested: vi.fn<() => boolean>(),
  guestMountAvailable: vi.fn<() => boolean>(),
  status: vi.fn<() => { ready: boolean }>(),
}));

vi.mock('@pkg/main/sullaFilesMountManager', () => ({
  getSullaFilesMountManager: () => ({
    guestMountAvailable: desktopMountMocks.guestMountAvailable,
    status: desktopMountMocks.status,
  }),
}));

vi.mock('@pkg/utils/sullaFilesNativeSource', () => ({
  sullaFilesNativeSourceRolloutRequested: () => desktopMountMocks.rolloutRequested(),
}));

import { ScheduledWorkflowFilesDependencyClassifier } from '../../../../../../packages/workflow-engine/src/ScheduledWorkflowFilesDependencyClassifier.js';
import {
  ScheduledDispatchReadiness,
  ScheduledDispatchReadinessError,
} from '../../../../../../packages/workflow-engine/src/ScheduledDispatchReadiness.js';
import { FilesGuestMountReadinessProbe } from '../../../../../../services/sulla-workflows/src/FilesGuestMountReadinessProbe.js';
import { DesktopFilesMountReadinessProbe } from '@pkg/agent/services/DesktopFilesMountReadinessProbe';
import { WorkflowManagerClient } from '@pkg/agent/services/WorkflowManagerClient';

function workflowWithNodeConfig(config: Record<string, unknown>) {
  return {
    nodes: [
      { id: 'trigger-1', data: { category: 'trigger', subtype: 'schedule', config: { frequency: 'hourly' } } },
      { id: 'exec-1', data: { category: 'action', subtype: 'tool', config } },
    ],
    edges: [],
  };
}

describe('ScheduledWorkflowFilesDependencyClassifier', () => {
  const classifier = new ScheduledWorkflowFilesDependencyClassifier();

  // Story: Jonathon's scheduled workflows that touch the Files mount are identified reliably so only Files-dependent runs wait on mount readiness
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: Files-dependent VM exec steps missing readiness gating (false negative) or unrelated/substring commands being blocked unnecessarily (false positive)
  it.each([
    ['meta/exec default target with /mnt/sulla-files subpath', { toolName: 'meta/exec', defaults: { command: 'ls /mnt/sulla-files/Projects' } }],
    ['exec with explicit vm target and /mnt/sulla/files', { toolName: 'exec', target: 'vm', defaults: { command: 'cat "/mnt/sulla/files/report.md"' } }],
    ['defaults.target=vm with cmd field and assignment boundary', { toolName: 'meta/exec', defaults: { target: 'vm', cmd: 'DIR=/mnt/sulla-files; ls "$DIR"' } }],
    ['defaults.cwd referencing /mnt/sulla-files', { toolName: 'meta/exec', defaults: { cwd: '/mnt/sulla-files/Projects', command: 'ls' } }],
    ['defaults.target=null treated as legacy VM exec', { toolName: 'meta/exec', defaults: { target: null, command: 'cat /mnt/sulla-files/notes.md' } }],
    ['config target=null treated as legacy VM exec', { toolName: 'meta/exec', target: null, defaults: { command: 'ls /mnt/sulla/files' } }],
    ['command array form referencing bare mount root', { toolName: 'meta/exec', defaults: { command: ['ls', '-la', '/mnt/sulla-files'] } }],
    ['glob suffix after mount root', { toolName: 'meta/exec', defaults: { command: 'ls /mnt/sulla-files*' } }],
    ['input redirection boundary <', { toolName: 'meta/exec', defaults: { command: 'cat</mnt/sulla-files/in.txt' } }],
    ['semicolon separator boundary ;', { toolName: 'meta/exec', defaults: { command: 'echo ok;/mnt/sulla-files/run.sh' } }],
    ['pipe boundary |', { toolName: 'meta/exec', defaults: { command: 'echo ok|/mnt/sulla-files/filter.sh' } }],
    ['ampersand boundary &', { toolName: 'meta/exec', defaults: { command: 'true&&/mnt/sulla-files/run.sh' } }],
  ])('detects Files dependency for %s', (_label, config) => {
    expect(classifier.requiresFilesMount(workflowWithNodeConfig(config))).toBe(true);
  });

  // Story: Jonathon's non-Files scheduled workflows keep running without blocking on Files mount readiness
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: non-VM targets, unrelated tools, or substring collisions falsely gating independent workflows
  it.each([
    ['non-VM host target', { toolName: 'meta/exec', defaults: { target: 'host', command: 'ls /mnt/sulla-files' } }],
    ['non-VM container target', { toolName: 'meta/exec', target: 'container', defaults: { command: 'ls /mnt/sulla-files' } }],
    ['non-string target', { toolName: 'meta/exec', defaults: { target: 42, command: 'ls /mnt/sulla-files' } }],
    ['unrelated tool name', { toolName: 'files/list', defaults: { command: 'ls /mnt/sulla-files' } }],
    ['trailing substring collision', { toolName: 'meta/exec', defaults: { command: 'ls /mnt/sulla-files-backup/data' } }],
    ['leading path prefix collision', { toolName: 'meta/exec', defaults: { command: 'ls /tmp/mnt/sulla-files/data' } }],
    ['numeric suffix collision on /mnt/sulla/files2', { toolName: 'meta/exec', defaults: { command: 'ls /mnt/sulla/files2/out' } }],
  ])('ignores %s', (_label, config) => {
    expect(classifier.requiresFilesMount(workflowWithNodeConfig(config))).toBe(false);
  });
});

describe('ScheduledDispatchReadiness', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Story: Jonathon's scheduled workflows dispatch immediately when Sulla Files is already ready
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: unnecessary polling delay when Files is healthy on first check
  it('resolves immediately without waiting when probe is already ready', async() => {
    const isReady = vi.fn(async() => true);
    const delay = vi.fn(async() => undefined);
    const readiness = new ScheduledDispatchReadiness({ isReady }, { maxWaitMs: 5_000, pollIntervalMs: 500, delay });

    await expect(readiness.waitUntilReady()).resolves.toBeUndefined();
    expect(isReady).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  // Story: Jonathon's scheduled workflow waits through transient Files startup delays and transient probe errors before running
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: a transient probe error aborting readiness early instead of polling until ready
  it('polls across delayed readiness and transient probe errors until ready', async() => {
    let clock = 0;
    const responses: Array<boolean | Error> = [false, new Error('socket warming'), false, true];
    const isReady = vi.fn(async() => {
      const next = responses.shift();
      if (next instanceof Error) throw next;
      return next ?? false;
    });
    const delay = vi.fn(async(ms: number) => { clock += ms });
    const readiness = new ScheduledDispatchReadiness({ isReady }, {
      maxWaitMs: 2_000,
      pollIntervalMs: 400,
      now: () => clock,
      delay,
    });

    await expect(readiness.waitUntilReady()).resolves.toBeUndefined();
    expect(isReady).toHaveBeenCalledTimes(4);
    expect(delay).toHaveBeenCalledTimes(3);
  });

  // Story: Jonathon's scheduled fire fails closed with ScheduledDispatchReadinessError after the bounded wait expires so the fire remains unclaimed
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: waitUntilReady hanging forever or resolving without readiness when Files stays down
  it('throws ScheduledDispatchReadinessError when readiness exceeds the bounded wait', async() => {
    vi.useFakeTimers();
    let clock = 0;
    const isReady = vi.fn(async() => false);
    const delay = vi.fn(async(ms: number) => { clock += ms });
    const readiness = new ScheduledDispatchReadiness({ isReady }, {
      maxWaitMs: 1_000,
      pollIntervalMs: 400,
      now: () => clock,
      delay,
    });

    await expect(readiness.waitUntilReady()).rejects.toBeInstanceOf(ScheduledDispatchReadinessError);
    expect(isReady.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  // Story: Timing out a Files readiness wait never emits an unhandled rejection when an in-flight probe settles afterward
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #4352 MF-5
  // Catches: an expired readiness poll loop throwing after Promise.race settles and crashing the workflow manager with unhandledRejection
  it('emits no unhandled rejection when an in-flight probe settles after timeout', async() => {
    vi.useFakeTimers();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) };
    process.on('unhandledRejection', onUnhandled);
    try {
      let resolveProbe!: (ready: boolean) => void;
      const isReady = vi.fn(() => new Promise<boolean>(resolve => { resolveProbe = resolve }));
      let nowMs = 0;
      const readiness = new ScheduledDispatchReadiness(
        { isReady },
        { maxWaitMs: 1_000, pollIntervalMs: 200, now: () => nowMs },
      );

      const waiting = readiness.waitUntilReady();
      const caught = waiting.catch((error: unknown) => error);
      nowMs = 1_500;
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(caught).resolves.toBeInstanceOf(ScheduledDispatchReadinessError);

      resolveProbe(false);
      vi.useRealTimers();
      await new Promise<void>(resolve => setImmediate(resolve));

      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  // Story: Concurrent scheduled fires share one Files readiness wait instead of storming the probe
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: parallel waitUntilReady calls launching duplicate probe loops
  it('deduplicates concurrent waitUntilReady calls and allows fresh probes afterward', async() => {
    let resolveProbe!: (value: boolean) => void;
    const isReady = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>(resolve => { resolveProbe = resolve }))
      .mockResolvedValueOnce(true);
    const readiness = new ScheduledDispatchReadiness({ isReady }, { maxWaitMs: 5_000, pollIntervalMs: 100 });

    const first = readiness.waitUntilReady();
    const second = readiness.waitUntilReady();
    resolveProbe(true);
    await Promise.all([first, second]);
    expect(isReady).toHaveBeenCalledTimes(1);

    await readiness.waitUntilReady();
    expect(isReady).toHaveBeenCalledTimes(2);
  });

  // Story: Desktop's schedule catch-up HTTP timeout stays larger than the default Files readiness wait bound so catch-up can defer cleanly instead of timing out the HTTP call
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: WorkflowManagerClient.SCHEDULE_CATCH_UP_TIMEOUT_MS dropping below ScheduledDispatchReadiness's default 30s bound
  it('bounds default readiness wait strictly below WorkflowManagerClient.SCHEDULE_CATCH_UP_TIMEOUT_MS', async() => {
    vi.useFakeTimers();
    let nowMs = 0;
    const readiness = new ScheduledDispatchReadiness(
      { isReady: async() => false },
      { now: () => nowMs, delay: async ms => { await new Promise(resolve => setTimeout(resolve, ms)); nowMs += ms } },
    );

    const waiting = readiness.waitUntilReady();
    const caught = waiting.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_000);
    const error = await caught;

    expect(error).toBeInstanceOf(ScheduledDispatchReadinessError);
    if (!(error instanceof ScheduledDispatchReadinessError)) throw new Error('expected ScheduledDispatchReadinessError');
    expect(error.message).toContain('30000ms');
    expect(WorkflowManagerClient.SCHEDULE_CATCH_UP_TIMEOUT_MS).toBeGreaterThan(30_000);
    expect(WorkflowManagerClient.SCHEDULE_CATCH_UP_TIMEOUT_MS).toBe(45_000);
  });
});

describe('FilesGuestMountReadinessProbe', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // Story: Workflow manager only considers guest Files ready when sulla_files_fuse is both Running and healthy
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: treating a starting, unhealthy, stopped, or errored FUSE adapter as ready
  it('returns true only when sulla_files_fuse is Running and healthy', async() => {
    const inspect = vi.fn<(id: string, options?: { signal?: AbortSignal }) => Promise<any>>();
    const probe = new FilesGuestMountReadinessProbe({ inspect });

    inspect.mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'healthy' } } });
    await expect(probe.isReady()).resolves.toBe(true);
    expect(inspect).toHaveBeenCalledWith('sulla_files_fuse', { signal: expect.any(AbortSignal) });

    inspect.mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'starting' } } });
    await expect(probe.isReady()).resolves.toBe(false);

    inspect.mockResolvedValueOnce({ State: { Running: true, Health: { Status: 'unhealthy' } } });
    await expect(probe.isReady()).resolves.toBe(false);

    inspect.mockResolvedValueOnce({ State: { Running: false, Health: { Status: 'healthy' } } });
    await expect(probe.isReady()).resolves.toBe(false);

    inspect.mockRejectedValueOnce(new Error('docker daemon unavailable'));
    await expect(probe.isReady()).resolves.toBe(false);
  });

  // Story: A hung Docker inspect cannot wedge Files readiness checks indefinitely
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844
  // Catches: FilesGuestMountReadinessProbe failing to abort a hung inspect call and resolve false
  it('aborts a hung inspect call and returns false', async() => {
    vi.useFakeTimers();
    let observedSignal: AbortSignal | undefined;
    const inspect = vi.fn((_name: string, options?: { signal?: AbortSignal }) => {
      observedSignal = options?.signal;
      return new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    });
    const probe = new FilesGuestMountReadinessProbe({ inspect });

    const checking = probe.isReady();
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(checking).resolves.toBe(false);
    expect(observedSignal?.aborted).toBe(true);
  });
});

describe('DesktopFilesMountReadinessProbe', () => {
  afterEach(() => {
    vi.clearAllMocks();
  });

  // Story: Desktop's fallback scheduler only treats Files as ready when rollout is disabled or when guest mount is both available and ready
  // Asked: 2026-12-19 · Source: epic PR #3816 / PR #3844 & PR #4352 MF-6
  // Catches: fallback scheduler bypassing readiness when rollout is enabled and guest mount is unavailable or not yet ready
  it.each([
    ['rollout disabled', false, true, false, true],
    ['rollout disabled and guest mount unavailable', false, false, false, true],
    ['rollout enabled, guest mount unavailable', true, false, false, false],
    ['rollout enabled, guest mount unavailable even if status ready', true, false, true, false],
    ['rollout enabled, guest mount available, mount ready', true, true, true, true],
    ['rollout enabled, guest mount available, mount not ready', true, true, false, false],
  ])('returns %s -> ready=%s', async(_label, rollout, guestAvailable, mountReady, expected) => {
    desktopMountMocks.rolloutRequested.mockReturnValue(rollout);
    desktopMountMocks.guestMountAvailable.mockReturnValue(guestAvailable);
    desktopMountMocks.status.mockReturnValue({ ready: mountReady });

    const probe = new DesktopFilesMountReadinessProbe();
    await expect(probe.isReady()).resolves.toBe(expected);
  });
});
