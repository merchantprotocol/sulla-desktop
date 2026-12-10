// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile, type ExecFileOptionsWithStringEncoding } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { FileWriteMonitor } from './FileWriteMonitor';
import { RecorderLog } from './RecorderLog';

type PowerMonitorPort = Pick<Electron.PowerMonitor, 'on' | 'removeListener'>;

interface ProcessMetric {
  type: string;
  pid: number;
  cpu: { percentCPUUsage?: number };
  memory: {
    workingSetSize?: number;
    privateBytes?: number;
    residentSet?: number;
  };
}

interface AppMetricsPort {
  getAppMetrics(): ProcessMetric[];
}

interface SystemPort {
  freemem(): number;
  totalmem(): number;
  loadavg(): number[];
}

interface ProcessPort {
  pid: number;
  platform: NodeJS.Platform;
  memoryUsage(): NodeJS.MemoryUsage;
  resourceUsage(): { fsRead: number; fsWrite: number };
}

interface VmProcessMetric {
  pid: number;
  rssKb: number;
  cpuPercent: number;
  command: string;
}

interface FileSizeDelta {
  path: string;
  bytes: number;
  deltaBytes: number;
}

/**
 * Main-process, renderer-free startup/wake resource recorder.
 * SULLA_RESOURCE_RECORDER=0|false|off disables all sampling and write hooks.
 */
export class ResourceRecorder {
  private readonly fastSamplingMs = 5_000;
  private readonly normalSamplingMs = 15_000;
  private readonly fastSamplingDurationMs = 2 * 60_000;
  private readonly writeSummaryDurationMs = 5 * 60_000;
  private readonly knownFilesLimit = 128;
  private readonly maxVmPids = 32;
  private log: RecorderLog | null = null;
  private writeMonitor: FileWriteMonitor | null = null;
  private readonly previousFileSizes = new Map<string, number>();
  private sampleTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private sampleInProgress = false;
  private fastSamplingUntil = 0;
  private writeSummaryUntil = 0;
  private nextWriteSummaryAt = 0;
  private writeSummaryWindowStart = 0;
  private lastSampleStartedAt = 0;
  private previousFsCounters: { fsRead: number; fsWrite: number } | null = null;

  constructor(
    private readonly app: AppMetricsPort,
    private readonly powerMonitor: PowerMonitorPort,
    private readonly logsDirectory: string,
    private readonly runtimeDirectory: () => string,
    private readonly system: SystemPort = os,
    private readonly nodeProcess: ProcessPort = process,
    private readonly filesystem: typeof fs = fs,
    private readonly runCommand: typeof execFile = execFile,
    private readonly now: () => number = Date.now,
  ) {}

  start(): void {
    if (this.started || this.disabledByEnvironment()) return;
    try {
      const logger = new RecorderLog(this.logsDirectory, this.now);
      this.log = logger;
      this.started = true;
      const now = this.now();
      this.beginBurstWindow(now);
      logger.write({ event: 'recorder_started', pid: this.nodeProcess.pid, samplingMs: this.fastSamplingMs });
      const writeMonitor = new FileWriteMonitor(event => this.log?.write(event), this.now);
      this.writeMonitor = writeMonitor;
      try {
        writeMonitor.install(logger.ownedPaths());
      } catch {
        logger.write({ event: 'write_monitor_unavailable' });
      }
    } catch {
      this.log = null;
      this.started = false;
      return;
    }
    this.powerMonitor.on('suspend', this.onSuspend);
    this.powerMonitor.on('resume', this.onResume);
    this.powerMonitor.on('lock-screen', this.onLock);
    this.powerMonitor.on('unlock-screen', this.onUnlock);
    void this.captureSample('launch').finally(() => this.scheduleNextSample());
  }

  stop(): void {
    if (!this.started) {
      this.log?.close();
      return;
    }
    this.started = false;
    if (this.sampleTimer) clearTimeout(this.sampleTimer);
    this.sampleTimer = null;
    this.powerMonitor.removeListener('suspend', this.onSuspend);
    this.powerMonitor.removeListener('resume', this.onResume);
    this.powerMonitor.removeListener('lock-screen', this.onLock);
    this.powerMonitor.removeListener('unlock-screen', this.onUnlock);
    this.log?.write({ event: 'recorder_stopped' });
    this.log?.flush();
    this.writeMonitor?.uninstall();
    this.writeMonitor = null;
    this.log?.close();
    this.log = null;
  }

  private readonly onSuspend = (): void => {
    if (!this.started || !this.log) return;
    this.log.write({ event: 'power_event', powerEvent: 'suspend' });
    this.log.flush();
  };

  private readonly onResume = (): void => {
    if (!this.started || !this.log) return;
    const now = this.now();
    this.log.write({ event: 'power_event', powerEvent: 'resume' });
    this.beginBurstWindow(now);
    if (this.sampleTimer) clearTimeout(this.sampleTimer);
    this.sampleTimer = null;
    void this.captureSample('resume').finally(() => this.scheduleNextSample());
  };

  private readonly onLock = (): void => {
    if (this.started) this.log?.write({ event: 'power_event', powerEvent: 'lock-screen' });
  };

  private readonly onUnlock = (): void => {
    if (this.started) this.log?.write({ event: 'power_event', powerEvent: 'unlock-screen' });
  };

  private beginBurstWindow(now: number): void {
    this.fastSamplingUntil = now + this.fastSamplingDurationMs;
    this.writeSummaryUntil = now + this.writeSummaryDurationMs;
    this.writeSummaryWindowStart = now;
    this.nextWriteSummaryAt = now + 60_000;
    this.writeMonitor?.resetMinuteTotals();
  }

  private disabledByEnvironment(): boolean {
    const value = process.env.SULLA_RESOURCE_RECORDER?.trim().toLowerCase();
    return value === '0' || value === 'false' || value === 'off';
  }

  private scheduleNextSample(): void {
    if (!this.started || this.sampleTimer) return;
    const now = this.now();
    const interval = now < this.fastSamplingUntil ? this.fastSamplingMs : this.normalSamplingMs;
    const dueAt = this.lastSampleStartedAt + interval;
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = null;
      void this.captureSample('interval').finally(() => this.scheduleNextSample());
    }, Math.max(0, dueAt - now));
  }

  private async captureSample(trigger: 'launch' | 'resume' | 'interval'): Promise<void> {
    if (!this.started || !this.log || this.sampleInProgress) return;
    this.sampleInProgress = true;
    const sampledAt = this.now();
    this.lastSampleStartedAt = sampledAt;
    try {
      const appProcesses = this.readAppProcesses();
      const processMemory = this.nodeProcess.memoryUsage();
      const resourceUsage = this.readResourceUsageDelta();
      const fileSizes = this.measureKnownFileSizes();
      const topPathsRecord = this.collectTopPaths(sampledAt);
      const vmProcesses = await this.readVmProcesses();
      if (!this.started || !this.log) return;
      this.log.write({
        event: 'sample',
        trigger,
        sampleStartedAt: new Date(sampledAt).toISOString(),
        pid: this.nodeProcess.pid,
        sampleIntervalMs: sampledAt < this.fastSamplingUntil ? this.fastSamplingMs : this.normalSamplingMs,
        appProcesses,
        mainProcess: {
          memoryBytes: {
            rss: processMemory.rss,
            heapTotal: processMemory.heapTotal,
            heapUsed: processMemory.heapUsed,
            external: processMemory.external,
            arrayBuffers: processMemory.arrayBuffers,
          },
          fsOperationDelta: resourceUsage,
        },
        vmProcesses,
        system: {
          freeMemoryBytes: this.system.freemem(),
          totalMemoryBytes: this.system.totalmem(),
          loadAverage: this.system.loadavg(),
        },
        fileSizes,
      });
      if (topPathsRecord) this.log.write(topPathsRecord);
      this.log.flushIfDue();
    } catch {
      this.log?.write({ event: 'sample_error', trigger, reason: 'resource_snapshot_unavailable' });
    } finally {
      this.sampleInProgress = false;
    }
  }

  private readAppProcesses(): Array<Record<string, unknown>> {
    try {
      return this.app.getAppMetrics().map(metric => ({
        type: metric.type,
        pid: metric.pid,
        cpuPercent: metric.cpu.percentCPUUsage ?? null,
        workingSetKb: metric.memory.workingSetSize ?? null,
        privateBytes: metric.memory.privateBytes ?? null,
        residentSetKb: metric.memory.residentSet ?? null,
      }));
    } catch {
      return [];
    }
  }

  private readResourceUsageDelta(): { fsReadOperations: number; fsWriteOperations: number } | null {
    try {
      const current = this.nodeProcess.resourceUsage();
      const previous = this.previousFsCounters;
      this.previousFsCounters = { fsRead: current.fsRead, fsWrite: current.fsWrite };
      if (!previous) return null;
      return {
        fsReadOperations: Math.max(0, current.fsRead - previous.fsRead),
        fsWriteOperations: Math.max(0, current.fsWrite - previous.fsWrite),
      };
    } catch {
      return null;
    }
  }

  private measureKnownFileSizes(): FileSizeDelta[] {
    const sizes = new Map<string, number>();
    const ownedLogPaths = this.log?.ownedPaths() ?? [];
    try {
      const diskPath = path.join(this.runtimeDirectory(), 'data.img');
      const diskStats = this.filesystem.statSync(diskPath);
      if (diskStats.isFile()) sizes.set(diskPath, diskStats.size);
    } catch {
      // The data disk may not exist until the first VM start.
    }

    let logDirectoryBytes = 0;
    try {
      const entries = this.filesystem.readdirSync(this.logsDirectory, { withFileTypes: true }).slice(0, this.knownFilesLimit);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const filePath = path.join(this.logsDirectory, entry.name);
        if (ownedLogPaths.includes(filePath)) continue;
        try {
          const stats = this.filesystem.statSync(filePath);
          logDirectoryBytes += stats.size;
          if (entry.name.endsWith('.log')) sizes.set(filePath, stats.size);
        } catch {
          // A rotating log can disappear between readdir and stat.
        }
      }
      sizes.set(this.logsDirectory, logDirectoryBytes);
    } catch {
      // Logging can be disabled or redirected in a test instance.
    }

    const result: FileSizeDelta[] = [];
    for (const [filePath, bytes] of sizes) {
      const previous = this.previousFileSizes.get(filePath);
      result.push({ path: filePath, bytes, deltaBytes: previous === undefined ? bytes : bytes - previous });
      this.previousFileSizes.set(filePath, bytes);
    }
    if (this.previousFileSizes.size > this.knownFilesLimit * 2) {
      const activePaths = new Set(sizes.keys());
      for (const filePath of this.previousFileSizes.keys()) {
        if (!activePaths.has(filePath)) this.previousFileSizes.delete(filePath);
      }
    }
    return result;
  }

  private readVmProcesses(): Promise<VmProcessMetric[]> {
    if (this.nodeProcess.platform === 'win32') return Promise.resolve([]);
    return new Promise(resolve => {
      const options: ExecFileOptionsWithStringEncoding = {
        encoding: 'utf8',
        timeout: 3_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      };
      try {
        this.runCommand('pgrep', ['-if', '(sulla-runtime|lima|qemu|vz|Virtualization)'], options, (error, stdout) => {
          if (error) {
            resolve([]);
            return;
          }
          const pids = [...new Set(stdout.split(/\s+/).filter(value => /^\d+$/.test(value)))].slice(0, this.maxVmPids);
          if (!pids.length) {
            resolve([]);
            return;
          }
          this.runCommand('ps', ['-o', 'pid=,rss=,%cpu=,comm=', '-p', pids.join(',')], options, (psError, psOutput) => {
            resolve(psError ? [] : this.parseVmProcesses(psOutput));
          });
        });
      } catch {
        resolve([]);
      }
    });
  }

  private parseVmProcesses(output: string): VmProcessMetric[] {
    const result: VmProcessMetric[] = [];
    for (const line of output.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+([0-9.]+)\s+(.+)$/);
      if (!match) continue;
      result.push({
        pid: Number(match[1]),
        rssKb: Number(match[2]),
        cpuPercent: Number(match[3]),
        command: match[4].trim(),
      });
    }
    return result;
  }

  private collectTopPaths(now: number): Record<string, unknown> | null {
    if (!this.log || now < this.nextWriteSummaryAt || now > this.writeSummaryUntil + 1_000) return null;
    const record = {
      event: 'file_write_top_paths',
      windowStart: new Date(this.writeSummaryWindowStart).toISOString(),
      windowEnd: new Date(Math.min(now, this.writeSummaryUntil)).toISOString(),
      paths: this.writeMonitor?.takeTopPaths() ?? [],
    };
    this.writeSummaryWindowStart = now;
    do { this.nextWriteSummaryAt += 60_000; } while (this.nextWriteSummaryAt <= now);
    return record;
  }
}
