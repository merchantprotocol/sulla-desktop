// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VMExecutor } from '@pkg/backend/backend';
import { SullaFilesMountAdapterService } from './SullaFilesMountAdapterService';
import { SullaFilesMountCredentialService } from './SullaFilesMountCredentialService';
import { SullaFilesMountManager } from './sullaFilesMountManager';

// Logging mkdirs under $HOME at import; keep the spec hermetic.
vi.mock('@pkg/utils/logging', () => {
  const log = { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() };
  return { default: new Proxy({}, { get: () => log }) };
});
vi.mock('@pkg/utils/startupTrace', () => ({
  traceEvent: vi.fn(),
  traceAsync: vi.fn(async(_label:string, work:() => Promise<unknown>) => await work()),
}));


const VALID_TOKEN = 't'.repeat(64);

/** A guest whose secret writes stay open until `finish()` is called. */
class FakeGuestWriter {
  readonly writes:string[] = [];
  readonly commands:string[] = [];
  private pending:(() => void)[] = [];

  readonly executor = {
    spawn: vi.fn((_options:unknown, ...command:string[]) => {
      this.commands.push(command.join(' '));
      const child = new EventEmitter() as EventEmitter & { stdin:{ end:(data:string) => void } };
      child.stdin = { end: (data:string) => { this.writes.push(data); this.pending.push(() => child.emit('exit', 0)) } };
      return child;
    }),
  } as unknown as VMExecutor;

  finish():void {
    this.pending.splice(0).forEach(exit => exit());
  }

  pendingCount():number { return this.pending.length }
}

describe('SullaFilesMountAdapterService agent mount recovery', () => {
  afterEach(() => vi.useRealTimers());

  it('recognizes the shared parent anchor before the child FUSE mount exists', async() => {
    // risk: availability — treating the bare child directory as a missing anchor prevents the adapter from starting.
    const execCommand = vi.fn(async(_options:unknown, ...args:string[]) => args[0] === 'cat'
      ? [
        '1 0 8:1 / / rw - ext4 /dev/vda rw',
        '2 1 8:1 /mnt/sulla /mnt/sulla rw - ext4 /dev/vda rw',
      ].join('\n')
      : '');
    const revokeAnchor = vi.fn();
    const service = new SullaFilesMountAdapterService(async() => undefined, revokeAnchor);

    await expect(service.mountState({ execCommand } as unknown as VMExecutor)).resolves.toBe('anchor');
    expect(revokeAnchor).not.toHaveBeenCalled();
  });

  it('rewrites a missing token after the adapter remains in waiting-token for 30 seconds', async() => {
    // risk: availability — a lost bind-mounted token must not leave the FUSE adapter stuck indefinitely.
    vi.useFakeTimers();
    const startedAt = Date.now();
    let mounted = false;
    const execCommand = vi.fn(async(_options:unknown, ...args:string[]) => {
      if (args[0] === 'cat' && args[1] === '/proc/self/mountinfo') {
        return mounted
          ? '1 0 0:42 / /mnt/sulla/files rw - fuse.sulla-files sulla-files rw'
          : '1 0 8:1 /mnt/sulla/files /mnt/sulla/files rw - ext4 /dev/vda rw';
      }
      if (args[0] === 'docker' && args[1] === 'exec' && args[3] === 'cat') {
        return JSON.stringify({ phase: 'waiting-token', updatedAt: new Date(Date.now()).toISOString() });
      }
      // Token probe inside the adapter container: the token is missing.
      if (args[0] === 'docker' && args[1] === 'exec' && args.includes('sh')) return '';
      return '';
    });
    const repair = vi.fn(async(_generation:number) => { mounted = true });
    const service = new SullaFilesMountAdapterService(repair, () => undefined);

    const waiting = service.waitForAdapter({ execCommand } as unknown as VMExecutor, 1);
    await vi.advanceTimersByTimeAsync(31_000);
    await waiting;

    expect(Date.now() - startedAt).toBeGreaterThanOrEqual(30_000);
    expect(repair).toHaveBeenCalledTimes(1);
    expect(repair).toHaveBeenCalledWith(1);
  });

  it('reattaches stale running agents after a remount and leaves healthy agents alone', async() => {
    // risk: availability — live jobs must recover their Files view without restarting healthy containers
    const calls:string[][] = [];
    const timeouts:string[] = [];
    const execCommand = vi.fn(async(_options:unknown, ...raw:string[]) => {
      // Probes and reattaches run under `timeout N`; record the wrapped command.
      if (raw[0] === 'timeout') timeouts.push(`${ raw[2] }:${ raw[1] }`);
      const args = raw[0] === 'timeout' ? raw.slice(2) : raw;
      calls.push(args);
      if (args[0] === 'docker' && args[1] === 'ps') return 'sulla-agent-healthy\nsulla-agent-stale\nother-container';
      if (args[0] === 'docker' && args[1] === 'inspect') return args.at(-1) === 'sulla-agent-healthy' ? '101' : '202';
      if (args[0] === 'nsenter' && args[2] === '101') return '';
      if (args[0] === 'nsenter') throw new Error('Transport endpoint is not connected');
      return '';
    });
    const service = new SullaFilesMountAdapterService(async() => undefined, () => undefined);

    await service.reattachStaleAgentMounts({ execCommand } as unknown as VMExecutor);

    expect(calls.filter(call => call[0] === 'python3')).toHaveLength(1);
    expect(calls.find(call => call[0] === 'python3')?.slice(-2)).toEqual(['202', '/mnt/sulla/files']);
    expect(calls.filter(call => call[0] === 'nsenter')).toHaveLength(2);
    expect(calls.some(call => call[0] === 'python3' && call[3] === '101')).toBe(false);
    expect(calls.some(call => call[0] === 'docker' && call[1] === 'inspect' && call.at(-1) === 'other-container')).toBe(false);
    expect(timeouts).toEqual(['nsenter:5', 'nsenter:5', 'python3:10']);
  });
});

describe('SullaFilesMountCredentialService token custody', () => {
  it('lets lock wait for an in-flight token write before tearing the guest down', async() => {
    // risk: data integrity — lock must not remove the token file while a write is still landing it.
    const guest = new FakeGuestWriter();
    const service = new SullaFilesMountCredentialService(() => guest.executor, () => async() => ({ token: VALID_TOKEN }), () => 1, '/var/lib/sulla/files-fuse/token');

    const write = service.refresh(1);
    await vi.waitFor(() => expect(guest.writes).toHaveLength(1));
    let settled = false;
    const settling = service.settle().then(() => { settled = true });
    await Promise.resolve();
    expect(settled).toBe(false);

    guest.finish();
    await write;
    await settling;
    expect(settled).toBe(true);
    expect(guest.writes[0]).toBe(`${ VALID_TOKEN }\n`);
    const command = guest.commands[0];
    // risk: security + availability — the token lands atomically (write temp, rename) with a private umask, using only sh/coreutils (no python3 in the guest).
    expect(command).toContain('umask 077');
    expect(command).toContain('mv -f');
    expect(command).toContain('.new');
    expect(command).toContain('sync');
    expect(command).not.toContain('python3');
  });

  it('refuses to write a token into a guest that was torn down while credentials were fetched', async() => {
    // risk: security — a token must never be spawned into a guest the manager has already released.
    const guest = new FakeGuestWriter();
    let current:VMExecutor | undefined = guest.executor;
    const provider = async() => {
      current = undefined;
      return { token: VALID_TOKEN };
    };
    const service = new SullaFilesMountCredentialService(() => current, () => provider, () => 1, '/var/lib/sulla/files-fuse/token');

    await expect(service.refresh(1)).rejects.toThrow('Files mount guest is unavailable');
    expect(guest.executor.spawn).not.toHaveBeenCalled();
  });

  it('rejects a write whose credential generation changed during the fetch', async() => {
    // risk: security — a stale lock/unlock generation must not overwrite the current token.
    const guest = new FakeGuestWriter();
    let generation = 1;
    const provider = async() => {
      generation = 2;
      return { token: VALID_TOKEN };
    };
    const service = new SullaFilesMountCredentialService(() => guest.executor, () => provider, () => generation, '/var/lib/sulla/files-fuse/token');

    await expect(service.refresh(1)).rejects.toThrow('Files mount credential generation changed');
    expect(guest.executor.spawn).not.toHaveBeenCalled();
  });
});

// Story: Agent containers can always read and write /mnt/sulla-files, including after the Mac has slept
// Asked: 2026-12-28 · Source: PO brief to the bug sweep ("agent containers get permission denied on /mnt/sulla-files Memory/"), PR #4714
// Catches: the 5-minute FUSE capability expiring during host sleep because the refresh was judged by paused timer ticks, not wall-clock age
describe('Files mount token freshness survives host sleep', () => {
  afterEach(() => vi.useRealTimers());

  const MAX_AGE = 4 * 60_000;
  const service = (guest:FakeGuestWriter, now:() => number, provider:() => Promise<{ token:string }> = async() => ({ token: VALID_TOKEN })) =>
    new SullaFilesMountCredentialService(() => guest.executor, () => provider, () => 1, '/var/lib/sulla/files-fuse/token', now);
  const writeAndLand = async(svc:SullaFilesMountCredentialService, guest:FakeGuestWriter) => {
    const pending = svc.refresh(1);
    await vi.waitFor(() => expect(guest.pendingCount()).toBeGreaterThan(0));
    guest.finish();
    await pending;
  };

  it('treats a token as stale by wall-clock age, with no timer ticks needed', async() => {
    const guest = new FakeGuestWriter();
    let clock = 1_000_000;
    const svc = service(guest, () => clock);
    expect(svc.isStale(MAX_AGE)).toBe(true); // never written
    await writeAndLand(svc, guest);
    expect(svc.isStale(MAX_AGE)).toBe(false);
    clock += MAX_AGE - 1;
    expect(svc.isStale(MAX_AGE)).toBe(false);
    clock += 10 * 60_000; // host slept: ten minutes pass with no interval ticks
    expect(svc.isStale(MAX_AGE)).toBe(true);
  });

  it('re-mints immediately when stale, and does nothing while the token is fresh', async() => {
    const guest = new FakeGuestWriter();
    let clock = 1_000_000;
    const svc = service(guest, () => clock);
    await writeAndLand(svc, guest);
    expect(await svc.refreshIfStale(1, MAX_AGE)).toBe(false);
    expect(guest.writes).toHaveLength(1);
    clock += 10 * 60_000;
    const refreshed = svc.refreshIfStale(1, MAX_AGE);
    await vi.waitFor(() => expect(guest.writes).toHaveLength(2));
    guest.finish();
    expect(await refreshed).toBe(true);
    expect(svc.isStale(MAX_AGE)).toBe(false);
  });

  it('does not start a second write while one is in flight', async() => {
    const guest = new FakeGuestWriter();
    const svc = service(guest, () => 1_000_000);
    const first = svc.refresh(1);
    await vi.waitFor(() => expect(guest.writes).toHaveLength(1));
    expect(await svc.refreshIfStale(1, MAX_AGE)).toBe(false);
    expect(guest.writes).toHaveLength(1);
    guest.finish();
    await first;
  });

  it('counts a clock that moved backwards as stale', async() => {
    const guest = new FakeGuestWriter();
    let clock = 5_000_000;
    const svc = service(guest, () => clock);
    await writeAndLand(svc, guest);
    clock -= 60_000;
    expect(svc.isStale(MAX_AGE)).toBe(true);
  });

  it('stays stale after a failed refresh so the next check retries', async() => {
    const guest = new FakeGuestWriter();
    let clock = 1_000_000;
    let failing = false;
    const svc = service(guest, () => clock, async() => { if (failing) throw new Error('files api timeout'); return { token: VALID_TOKEN } });
    await writeAndLand(svc, guest);
    clock += 10 * 60_000;
    failing = true;
    await expect(svc.refreshIfStale(1, MAX_AGE)).rejects.toThrow('files api timeout');
    expect(svc.isStale(MAX_AGE)).toBe(true);
    failing = false;
    const retry = svc.refreshIfStale(1, MAX_AGE);
    await vi.waitFor(() => expect(guest.writes).toHaveLength(2));
    guest.finish();
    expect(await retry).toBe(true);
  });

  // Catches: the manager only checking every 4 minutes of timer ticks, so a wake from sleep leaves an expired token until ticks accumulate
  it('the running mount re-mints on its first 15 s check after the wall clock jumps past the token age', async() => {
    vi.useFakeTimers();
    const guest = new FakeGuestWriter();
    const manager = new SullaFilesMountManager();
    const internals = manager as unknown as { executor:VMExecutor; credentialProvider:() => Promise<{ token:string }>; credentialService:SullaFilesMountCredentialService; armRefresh:(generation:number) => void; clearRefresh:() => void };
    internals.executor = guest.executor;
    internals.credentialProvider = async() => ({ token: VALID_TOKEN });

    const first = internals.credentialService.refresh(0);
    await vi.waitFor(() => expect(guest.writes).toHaveLength(1));
    guest.finish();
    await first;
    internals.armRefresh(0);
    try {
      await vi.advanceTimersByTimeAsync(15_000);
      expect(guest.writes).toHaveLength(1); // fresh token: first check does not write

      vi.setSystemTime(Date.now() + 10 * 60_000); // host slept; no timer ticks happened meanwhile
      await vi.advanceTimersByTimeAsync(15_000);
      await vi.waitFor(() => expect(guest.writes).toHaveLength(2));
    } finally {
      guest.finish();
      internals.clearRefresh();
    }
  });
});

// Story: Agent containers keep a clean Files mount across VM restarts: tearing the guest down stops the token-refresh and health timers, and a re-attached guest starts fresh
// Asked: 2026-12-28 · Source: PO brief to the bug sweep (bug 5, Files mount timers), PR #4728 review finding S2
// Catches: a 15 s refresh timer still firing against a dead VM after teardown, a stale "ready" status, or a stale guest-preparation failure blocking the next guest
describe('Files mount guest teardown (PR #4728)', () => {
  afterEach(() => vi.useRealTimers());

  type Internals = {
    executor?:VMExecutor; credentialProvider:() => Promise<{ token:string }>; credentialGeneration:number;
    refreshTimer?:unknown; healthTimer?:unknown; guestPreparationFailure?:string;
    armRefresh:(generation:number) => void; publish:(state:string, reason?:string, path?:string) => void;
  };
  const armed = async(guest:FakeGuestWriter) => {
    const manager = new SullaFilesMountManager();
    const internals = manager as unknown as Internals;
    manager.configureGuest(guest.executor);
    internals.credentialProvider = async() => ({ token: VALID_TOKEN });
    internals.publish('ready', undefined, '/mnt/sulla/files');
    internals.armRefresh(internals.credentialGeneration);
    return { manager, internals };
  };

  it('clearGuest stops both timers, bumps the credential generation and leaves the ready state', async() => {
    vi.useFakeTimers();
    const guest = new FakeGuestWriter();
    const { manager, internals } = await armed(guest);
    const generation = internals.credentialGeneration;
    expect(manager.status().ready).toBe(true);
    expect(internals.refreshTimer).toBeDefined();
    expect(internals.healthTimer).toBeDefined();
    internals.guestPreparationFailure = 'stale failure from the previous VM';

    manager.clearGuest(guest.executor);
    vi.setSystemTime(Date.now() + 10 * 60_000); // token would be stale if any timer were still alive
    await vi.advanceTimersByTimeAsync(60_000);

    expect(internals.refreshTimer).toBeUndefined();
    expect(internals.healthTimer).toBeUndefined();
    expect(guest.writes).toHaveLength(0); // no refresh fired against the dead guest
    expect(internals.credentialGeneration).toBeGreaterThan(generation);
    expect(internals.guestPreparationFailure).toBeUndefined();
    expect(manager.status().ready).toBe(false);
  });

  it('configuring a new guest tears the previous guest down first', async() => {
    vi.useFakeTimers();
    const oldGuest = new FakeGuestWriter();
    const { manager, internals } = await armed(oldGuest);

    const newGuest = new FakeGuestWriter();
    manager.configureGuest(newGuest.executor);
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(internals.executor).toBe(newGuest.executor);
    expect(internals.refreshTimer).toBeUndefined();
    expect(oldGuest.writes).toHaveLength(0);
    expect(newGuest.writes).toHaveLength(0);
    expect(manager.status().ready).toBe(false);
  });

  it('ignores clearGuest for an executor that is no longer the current guest', async() => {
    vi.useFakeTimers();
    const guest = new FakeGuestWriter();
    const { manager, internals } = await armed(guest);
    manager.clearGuest(new FakeGuestWriter().executor);
    expect(internals.executor).toBe(guest.executor);
    expect(internals.refreshTimer).toBeDefined();
    manager.clearGuest(guest.executor);
  });
});
