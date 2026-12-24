// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { runCommand } from '@pkg/agent/tools/util/CommandRunner';
import {
  decideHeadlessProcessReap,
  isHeadlessBrowser,
  isProtectedProcess,
  isSullaOwnedHostBrowser,
  parseProcessCpuTime,
} from './HeadlessBrowserReaperPolicy';

const SAMPLE_INTERVAL_MS = 60_000;
const TERM_GRACE_MS = 10_000;
// BusyBox ps inside the guest VM lacks -axo, -p, and lstart=; read /proc directly instead.
const VM_PROCESS_LIST_SCRIPT = 'ticks=$(getconf CLK_TCK 2>/dev/null || echo 100); for d in /proc/[0-9]*; do pid=${d#/proc/}; [ -r "$d/stat" ] && [ -r "$d/cmdline" ] || continue; stat=$(cat "$d/stat" 2>/dev/null) || continue; rest=${stat##*) }; [ "$rest" = "$stat" ] && continue; set -- $rest; ppid=$2; utime=${12}; stime=${13}; start=${20}; args=$(LC_ALL=C tr "\\000-\\037" " " < "$d/cmdline" 2>/dev/null); [ -n "${args% }" ] || continue; printf "%s\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n" "$pid" "$ppid" "$utime" "$stime" "$ticks" "$start" "$args"; done';

interface ProcessRecord {
  pid: number;
  ppid: number;
  cpuSeconds: number;
  startedAt: string;
  command: string;
  args: string;
}

type ProcessTarget = 'host' | 'vm';

interface CpuObservation {
  totalCpuSeconds: number;
  unchangedSince: number;
  command: string;
  args: string;
  startedAt: string;
}

interface ProcessCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export class HeadlessBrowserReaper {
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;
  private readonly observations = new Map<string, CpuObservation>();

  constructor(
    private readonly command: (command: string, args: string[], target: ProcessTarget) => Promise<ProcessCommandResult> = (name, args, target) => runCommand(name, args, { runInGuest: target === 'vm', timeoutMs: 20_000, maxOutputChars: 1_000_000 }),
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.timer) return;
    void this.sample();
    this.timer = setInterval(() => { void this.sample(); }, SAMPLE_INTERVAL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.observations.clear();
  }

  async sample(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      await Promise.all((['host', 'vm'] as const).map(async target => {
        try {
          await this.sampleTarget(target);
        } catch (error) {
          console.warn(`[HeadlessBrowserReaper] Process scan failed (${ target }): ${ error instanceof Error ? error.message : String(error) }`);
        }
      }));
    } finally {
      this.running = false;
    }
  }

  private async listProcesses(target: ProcessTarget): Promise<ProcessRecord[]> {
    if (target === 'vm') {
      const listing = await this.command('sh', ['-c', VM_PROCESS_LIST_SCRIPT], target);
      if (listing.exitCode !== 0) throw new Error(listing.stderr || `proc scan exited ${ listing.exitCode } (${ target })`);
      if (listing.stdout.endsWith('\n[truncated]') || listing.stdout.endsWith('\n[timeout truncated]')) {
        throw new Error(`proc listing truncated (${ target })`);
      }
      return this.parseVmProcessList(listing.stdout);
    }
    const listing = await this.command('ps', [process.platform === 'darwin'
      ? '-axo pid=,ppid=,time=,lstart=,args='
      : '-eo pid=,ppid=,time=,lstart=,args='], target);
    if (listing.exitCode !== 0) throw new Error(listing.stderr || `ps exited ${ listing.exitCode } (${ target })`);
    if (listing.stdout.endsWith('\n[truncated]') || listing.stdout.endsWith('\n[timeout truncated]')) {
      throw new Error(`ps listing truncated (${ target })`);
    }
    return this.parseProcessList(listing.stdout);
  }

  private async sampleTarget(target: ProcessTarget): Promise<void> {
    const processes = await this.listProcesses(target);
    const byPid = new Map(processes.map(proc => [proc.pid, proc]));
    const children = new Map<number, number[]>();
    for (const proc of processes) children.set(proc.ppid, [...(children.get(proc.ppid) ?? []), proc.pid]);

    const roots = processes.filter(proc => isHeadlessBrowser(proc) && !this.hasHeadlessAncestor(proc, byPid));
    const seen = new Set<string>();
    const sampledAt = this.now();
    for (const root of roots) {
      const pids = this.processTree(root.pid, children);
      const totalCpuSeconds = pids.reduce((total, pid) => total + (byPid.get(pid)?.cpuSeconds ?? 0), 0);
      const key = `${ target }:${ root.pid }`;
      seen.add(key);
      const previous = this.observations.get(key);
      const unchangedSince = previous && previous.totalCpuSeconds === totalCpuSeconds && previous.command === root.command && previous.args === root.args && previous.startedAt === root.startedAt
        ? previous.unchangedSince
        : sampledAt;
      this.observations.set(key, { totalCpuSeconds, unchangedSince, command: root.command, args: root.args, startedAt: root.startedAt });

      const parentExists = byPid.has(root.ppid);
      const orphaned = !parentExists || root.ppid === 1;
      const idleForMs = sampledAt - unchangedSince;
      const owned = target === 'vm' || isSullaOwnedHostBrowser(root, this.descendsFrom(root, process.pid, byPid));
      const decision = decideHeadlessProcessReap({
        candidate: true,
        owned,
        protectedProcess: isProtectedProcess(root),
        orphaned,
        idleForMs,
      });
      if (decision.reap) await this.terminateTree(target, root.pid, pids.map(pid => byPid.get(pid)!).filter(Boolean), Math.round(idleForMs / 1000), decision.reason!);
    }
    for (const key of this.observations.keys()) if (key.startsWith(`${ target }:`) && !seen.has(key)) this.observations.delete(key);
  }

  private parseVmProcessList(output: string): ProcessRecord[] {
    const records: ProcessRecord[] = [];
    const seenPids = new Set<number>();

    for (const line of output.split('\n')) {
      const match = /^(\d+)\t(\d+)\t(\d+)\t(\d+)\t(\d+)\t(\d+)\t(.+)$/.exec(line);
      if (!match) continue;
      const [, pidText, ppidText, utimeText, stimeText, ticksText, startTicks, rawArgs] = match;
      const pid = Number(pidText);
      const ticks = Number(ticksText);
      const args = rawArgs.trim();
      if (!Number.isFinite(ticks) || ticks <= 0 || !args) continue;
      // Reject listings with duplicate PIDs (e.g. a forged process record).
      if (seenPids.has(pid)) throw new Error(`duplicate pid ${ pid } in vm process listing`);
      seenPids.add(pid);
      const command = /^"([^"]+)"|^(\S+)/.exec(args)?.slice(1).find(Boolean) ?? '';
      records.push({
        pid,
        ppid: Number(ppidText),
        cpuSeconds: (Number(utimeText) + Number(stimeText)) / ticks,
        startedAt: startTicks,
        command,
        args,
      });
    }
    return records;
  }

  private parseProcessList(output: string): ProcessRecord[] {
    return output.split('\n').flatMap(line => {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(line);
      if (!match) return [];
      const [, pidText, ppidText, cpuTime, startedAt, args] = match;
      const command = /^"([^"]+)"|^(\S+)/.exec(args)?.slice(1).find(Boolean) ?? '';
      return [{ pid: Number(pidText), ppid: Number(ppidText), cpuSeconds: parseProcessCpuTime(cpuTime), startedAt: startedAt.replace(/\s+/g, ' ').trim(), command, args }];
    });
  }

  private descendsFrom(proc: ProcessRecord, ancestorPid: number, byPid: Map<number, ProcessRecord>): boolean {
    let current: ProcessRecord | undefined = proc;
    const visited = new Set<number>();
    while (current && !visited.has(current.pid)) {
      if (current.ppid === ancestorPid) return true;
      visited.add(current.pid);
      current = byPid.get(current.ppid);
    }
    return false;
  }

  private hasHeadlessAncestor(process: ProcessRecord, byPid: Map<number, ProcessRecord>): boolean {
    let parent = byPid.get(process.ppid);
    while (parent) {
      if (isHeadlessBrowser(parent)) return true;
      parent = byPid.get(parent.ppid);
    }
    return false;
  }

  private processTree(root: number, children: Map<number, number[]>): number[] {
    const pids: number[] = [];
    const pending = [root];
    while (pending.length) {
      const pid = pending.pop()!;
      pids.push(pid);
      pending.push(...(children.get(pid) ?? []));
    }
    return pids;
  }

  private async terminateTree(target: ProcessTarget, rootPid: number, processes: ProcessRecord[], ageSeconds: number, reason: string): Promise<void> {
    console.warn(`[HeadlessBrowserReaper] Reaping pid=${ rootPid } target=${ target } age=${ ageSeconds}s reason=${ reason }`);
    const pidList = processes.map(proc => proc.pid).filter(pid => Number.isInteger(pid) && pid > 0).join(' ');
    const safeQuote = (value: string) => `'${ value.replace(/'/g, "'\\''") }'`;
    const identityList = processes
      .filter(proc => Number.isInteger(proc.pid) && proc.pid > 0 && (target !== 'vm' || /^\d+$/.test(proc.startedAt)))
      .map(proc => safeQuote(`${ proc.pid }|${ proc.startedAt }`))
      .join(' ');
    const verifyAndKill = target === 'vm'
      ? `stat=$(cat "/proc/$pid/stat" 2>/dev/null) || continue; rest=\${stat##*) }; set -- $rest; actual=\${20}; [ "$actual" = "$expected" ] && kill -KILL "$pid" 2>/dev/null || true;`
      : `actual=$(ps -p "$pid" -o lstart= 2>/dev/null | sed 's/^ *//;s/  */ /g;s/ *$//'); [ "$actual" = "$expected" ] && kill -KILL "$pid" 2>/dev/null || true;`;
    const script = `for pid in ${ pidList }; do kill -TERM "$pid" 2>/dev/null || true; done; sleep ${ TERM_GRACE_MS / 1000 }; for identity in ${ identityList }; do pid="\${identity%%|*}"; expected="\${identity#*|}"; ${ verifyAndKill } done`;
    const result = await this.command('sh', ['-c', script], target);
    if (result.exitCode !== 0) console.warn(`[HeadlessBrowserReaper] Could not finish terminating pid=${ rootPid } target=${ target }: ${ result.stderr }`);
    this.observations.delete(`${ target }:${ rootPid }`);
  }
}

export const headlessBrowserReaper = new HeadlessBrowserReaper();
