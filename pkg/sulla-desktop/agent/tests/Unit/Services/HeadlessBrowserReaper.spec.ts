// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { HEADLESS_BROWSER_IDLE_MS } from '@pkg/main/HeadlessBrowserReaperPolicy';
import { HeadlessBrowserReaper } from '@pkg/main/HeadlessBrowserReaper';

describe('HeadlessBrowserReaper', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scans the Linux guest VM via /proc (never ps -axo), parses tricky comm names, and reaps with /proc stat verification', async() => {
    // risk: process safety — BusyBox ps rejects -axo/-p/lstart=, which previously broke VM reaping entirely.
    let now = 1_000_000;
    const calls: Array<{ command: string; args: string[]; target: 'host' | 'vm' }> = [];
    const vmListing = [
      '1\t0\t10\t20\t100\t1\t/init',
      '200\t1\t50\t25\t100\t4200\t/usr/bin/chromium --headless=new --disable-gpu',
      '201\t200\t10\t5\t100\t4205\t/usr/lib/chromium/chrome_helper --type=renderer',
    ].join('\n');

    const command = vi.fn(async(cmd: string, args: string[], target: 'host' | 'vm') => {
      calls.push({ command: cmd, args, target });
      if (target === 'host') return { stdout: '', stderr: '', exitCode: 0 };
      if (args[1]?.includes('/proc/[0-9]*')) return { stdout: vmListing, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const reaper = new HeadlessBrowserReaper(command, () => now);
    await reaper.sample();

    const vmScan = calls.find(call => call.target === 'vm');
    expect(vmScan?.command).toBe('sh');
    expect(vmScan?.args[1]).toContain('/proc/[0-9]*');
    expect(vmScan?.args[1]).toContain('LC_ALL=C tr "\\000-\\037" " "');
    expect(calls.some(call => call.target === 'vm' && call.command === 'ps')).toBe(false);

    // Advance past idle threshold with unchanged CPU ticks so VM orphan browser is reaped.
    now += HEADLESS_BROWSER_IDLE_MS;
    await reaper.sample();

    const killCall = calls.find(call => call.target === 'vm' && call.args[1]?.includes('kill -TERM'));
    expect(killCall).toBeDefined();
    expect(killCall!.args[1]).toContain('/proc/$pid/stat');
    expect(killCall!.args[1]).toContain("'200|4200'");
    expect(killCall!.args[1]).toContain("'201|4205'");
    expect(killCall!.args[1]).not.toContain('ps -p');
  });

  it('isolates VM scan failures so host Sulla-owned idle headless browsers are still reaped', async() => {
    // risk: availability — a failure scanning one target must never abort reaping on the other target.
    let now = 2_000_000;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const hostListing = [
      `${ process.pid }\t1\t00:01.00\tSat Dec 19 22:00:00 2026\t/Applications/Sulla.app/Contents/MacOS/Electron`,
      `900\t${ process.pid }\t00:02.50\tSat Dec 19 22:01:00 2026\t/Users/me/sulla/browsers/chrome-headless-shell --headless=new`,
    ].join('\n');

    const command = vi.fn(async(cmd: string, args: string[], target: 'host' | 'vm') => {
      if (target === 'vm') return { stdout: '', stderr: 'vm offline', exitCode: 1 };
      if (cmd === 'ps') return { stdout: hostListing, stderr: '', exitCode: 0 };
      return { stdout: '', stderr: '', exitCode: 0 };
    });

    const reaper = new HeadlessBrowserReaper(command, () => now);
    await reaper.sample();
    now += HEADLESS_BROWSER_IDLE_MS;
    await reaper.sample();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Process scan failed (vm)'));
    const hostKill = command.mock.calls.find(([cmd, args, target]) => target === 'host' && cmd === 'sh' && args[1]?.includes('kill -TERM'));
    expect(hostKill).toBeDefined();
    expect(hostKill![1][1]).toContain('ps -p "$pid" -o lstart=');
    expect(hostKill![1][1]).toContain("'900|Sat Dec 19 22:01:00 2026'");
  });

  it('isolates host scan failures so VM scanning still succeeds cleanly', async() => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const command = vi.fn(async(_cmd: string, _args: string[], target: 'host' | 'vm') => {
      if (target === 'host') return { stdout: '', stderr: 'ps denied', exitCode: 1 };
      return { stdout: '1\t0\t1\t1\t100\t1\t/init\n', stderr: '', exitCode: 0 };
    });

    const reaper = new HeadlessBrowserReaper(command, () => 3_000_000);
    await reaper.sample();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Process scan failed (host)'));
    expect(command.mock.calls.some(([, , target]) => target === 'vm')).toBe(true);
  });

  it('uses platform-specific ps flags on the host target', async() => {
    const command = vi.fn(async(_cmd: string, _args: string[], _target: 'host' | 'vm') => ({ stdout: '', stderr: '', exitCode: 0 }));
    const reaper = new HeadlessBrowserReaper(command, () => 4_000_000);
    await reaper.sample();

    const hostScan = command.mock.calls.find(([, , target]) => target === 'host');
    expect(hostScan).toBeDefined();
    expect(hostScan![0]).toBe('ps');
    const expectedPrefix = process.platform === 'darwin' ? '-axo ' : '-eo ';
    expect(hostScan![1][0]).toMatch(new RegExp(`^${ expectedPrefix }`));
  });

  it('rejects duplicate PIDs (forged process records) and truncated listings in VM scans', async() => {
    // risk: process safety — a forged duplicate line or truncated listing must fail closed instead of reaping victims.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const forgedListing = [
      '1\t0\t10\t20\t100\t1\t/init',
      '1\t1\t0\t0\t100\t1\t/x/chromium --headless',
    ].join('\n');
    const command = vi.fn(async(_cmd: string, _args: string[], target: 'host' | 'vm') => {
      if (target === 'host') return { stdout: '', stderr: '', exitCode: 0 };
      return { stdout: forgedListing, stderr: '', exitCode: 0 };
    });

    const reaper = new HeadlessBrowserReaper(command, () => 5_000_000);
    await reaper.sample();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('duplicate pid 1 in vm process listing'));
    expect(command.mock.calls.some(([, args]) => args[1]?.includes('kill -TERM'))).toBe(false);

    command.mockImplementation(async(_cmd: string, _args: string[], target: 'host' | 'vm') => {
      if (target === 'host') return { stdout: '', stderr: '', exitCode: 0 };
      return { stdout: '1\t0\t10\t20\t100\t1\t/init\n[truncated]', stderr: '', exitCode: 0 };
    });
    await reaper.sample();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('proc listing truncated (vm)'));
  });
});
