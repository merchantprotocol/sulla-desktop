// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { execFile, type ExecFileOptionsWithStringEncoding } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { DirectorySizeSampler } from './DirectorySizeSampler';
import { FileWriteMonitor } from './FileWriteMonitor';
import { RecorderLog } from './RecorderLog';
import type { GuestMemoryReader, WakeMemorySnapshot } from '@pkg/backend/sullaRuntime/GuestMemoryReader';

type WakeTrigger = 'resume' | 'unlock';
type SampleTrigger = 'launch' | 'resume' | 'unlock' | 'resume+unlock' | 'interval';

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

interface WebContentsPort {
  getAllWebContents(): Array<{ getType(): string }>;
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
  allocatedBytes: number;
  deltaAllocatedBytes: number;
}

interface DirectoryAllocationDelta {
  path: string;
  fileCount: number;
  bytes: number;
  deltaBytes: number;
  allocatedBytes: number;
  deltaAllocatedBytes: number;
  truncated: boolean;
}

interface ProcessUsageSnapshot {
  fsRead: number;
  fsWrite: number;
}

interface WriteObservation {
  at: number;
  fsWriteBytes: number;
  allocatedGrowthByPath: Array<{ path: string; bytes: number }>;
  wrapperBytes: number;
  wrapperBytesByPath: Array<{ path: string; bytes: number }>;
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
  private readonly wakeProbeDurationMs = 3 * 60_000;
  // Directory trees are walked at most once a minute and never in the fast window.
  private readonly directorySampleIntervalMs = 60_000;
  private readonly pressureSampleIntervalMs = 60_000;
  private readonly lsofRateLimitMs = 5 * 60_000;
  private readonly burstThresholdBytes = 50 * 1024 * 1024;
  private readonly knownFilesLimit = 1_024;
  // Sync stats per sample on the main thread stay in the low hundreds.
  private readonly logDirectoryEntryLimit = 256;
  private readonly maxVmPids = 32;
  private log: RecorderLog | null = null;
  private writeMonitor: FileWriteMonitor | null = null;
  private readonly previousFileSizes = new Map<string, { bytes: number; allocatedBytes: number }>();
  private readonly previousDirectorySizes = new Map<string, { bytes: number; allocatedBytes: number }>();
  private readonly writeObservations: WriteObservation[] = [];
  private lastDirectorySampleAt = 0;
  private lastPressureSampleAt = 0;
  private lastLsofAt = 0;
  private lastDirectoryAllocations: DirectoryAllocationDelta[] = [];
  private lastSystemPressure: Record<string, unknown> | null = null;
  private readonly pendingEvents: Array<Record<string, unknown>> = [];
  private pendingEventOverflowCount = 0;
  private sampleTimer: ReturnType<typeof setTimeout> | null = null;
  private started = false;
  private sampleInProgress = false;
  private fastSamplingUntil = 0;
  private readonly wakeProbeUntil: Record<WakeTrigger, number> = { resume: 0, unlock: 0 };
  private writeSummaryUntil = 0;
  private nextWriteSummaryAt = 0;
  private writeSummaryWindowStart = 0;
  private lastSampleStartedAt = 0;
  private previousFsCounters: { fsRead: number; fsWrite: number } | null = null;
  private wakeProbeAbortController: AbortController | null = null;
  private readonly pendingWakeTriggers = new Set<WakeTrigger>();
  private guestMemoryReaderGetter: () => GuestMemoryReader | null = () => null;

  constructor(
    private readonly app: AppMetricsPort,
    private readonly powerMonitor: PowerMonitorPort,
    private readonly logsDirectory: string,
    private readonly runtimeDirectory: () => string,
    private readonly userDataDirectory: () => string,
    private readonly cacheDirectory: string,
    private readonly webContents: WebContentsPort,
    private readonly runtimePid: () => number | null,
    private readonly system: SystemPort = os,
    private readonly nodeProcess: ProcessPort = process,
    private readonly filesystem: typeof fs = fs,
    private readonly runCommand: typeof execFile = execFile,
    private readonly now: () => number = Date.now,
    private readonly directorySizes: DirectorySizeSampler = new DirectorySizeSampler(filesystem.promises, 5_000, 2),
  ) {}

  /** Bind the backend service late; the wake recorder is constructed before the backend. */
  setGuestMemoryReaderGetter(getter: () => GuestMemoryReader | null): void {
    this.guestMemoryReaderGetter = getter;
  }

  /** Expose the composed reader to admission callers without exposing background.ts. */
  getGuestMemoryReader(): GuestMemoryReader | null {
    try {
      return this.guestMemoryReaderGetter();
    } catch {
      return null;
    }
  }

  adoptEarlyWriteMonitor(monitor: FileWriteMonitor | null, initialUsage: ProcessUsageSnapshot | null): void {
    this.writeMonitor = monitor;
    if (initialUsage) this.previousFsCounters = { ...initialUsage };
  }

  /** Append one recorder event, preserving early events until the log opens. */
  recordEvent(name: string, fields: Record<string, unknown> = {}): void {
    this.recordBufferedEvent({ event: name, ...fields });
  }

  /** Used by the shared holder to hand over pre-log events with their timestamps. */
  recordBufferedEvent(record: Record<string, unknown>): void {
    const value = { ...record, timestamp: record.timestamp ?? new Date(this.now()).toISOString() };
    if (this.log) {
      this.log.write(value);
      return;
    }
    if (this.pendingEvents.length < 2_048) this.pendingEvents.push(value);
    else this.pendingEventOverflowCount++;
  }

  start(): void {
    if (this.started || this.disabledByEnvironment()) return;
    let logger: RecorderLog | null = null;
    try {
      logger = new RecorderLog(this.logsDirectory, this.now);
      this.log = logger;
      this.started = true;
      const now = this.now();
      this.beginBurstWindow(now);
      this.writeMonitor?.ignorePaths(logger.ownedPaths());
      for (const event of this.pendingEvents) logger.write(event);
      this.pendingEvents.length = 0;
      if (this.pendingEventOverflowCount) {
        logger.write({ event: 'early_recorder_event_buffer_overflow', droppedEventCount: this.pendingEventOverflowCount });
        this.pendingEventOverflowCount = 0;
      }
      logger.write({ event: 'recorder_started', pid: this.nodeProcess.pid, samplingMs: this.fastSamplingMs });
    } catch {
      logger?.close();
      this.log = null;
      this.started = false;
      this.writeMonitor?.uninstall();
      this.writeMonitor = null;
      return;
    }
    this.powerMonitor.on('suspend', this.onSuspend);
    this.powerMonitor.on('resume', this.onResume);
    this.powerMonitor.on('lock-screen', this.onLock);
    this.powerMonitor.on('unlock-screen', this.onUnlock);
    this.requestSample('launch');
  }

  stop(): void {
    if (!this.started) {
      this.log?.close();
      this.writeMonitor?.uninstall();
      this.writeMonitor = null;
      return;
    }
    this.started = false;
    this.clearWakeProbeWindows();
    this.pendingWakeTriggers.clear();
    this.abortWakeProbe();
    this.invalidateGuestMemory();
    this.clearSampleTimer();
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
    this.clearWakeProbeWindows();
    this.pendingWakeTriggers.clear();
    this.abortWakeProbe();
    this.invalidateGuestMemory();
    this.clearSampleTimer();
  };

  private readonly onResume = (): void => {
    if (!this.started || !this.log) return;
    const now = this.now();
    this.log.write({ event: 'power_event', powerEvent: 'resume' });
    this.invalidateGuestMemory();
    this.beginBurstWindow(now);
    this.beginWakeProbeWindow('resume', now);
    this.clearSampleTimer();
    this.requestSample('resume');
  };

  private readonly onLock = (): void => {
    if (this.started) this.log?.write({ event: 'power_event', powerEvent: 'lock-screen' });
  };

  private readonly onUnlock = (): void => {
    if (!this.started || !this.log) return;
    const now = this.now();
    this.log.write({ event: 'power_event', powerEvent: 'unlock-screen' });
    this.invalidateGuestMemory();
    this.beginWakeProbeWindow('unlock', now);
    this.clearSampleTimer();
    this.requestSample('unlock');
  };

  private beginBurstWindow(now: number): void {
    this.fastSamplingUntil = now + this.fastSamplingDurationMs;
    this.writeSummaryUntil = now + this.writeSummaryDurationMs;
    this.writeSummaryWindowStart = now;
    this.nextWriteSummaryAt = now + 60_000;
    this.writeMonitor?.resetMinuteTotals();
  }

  private beginWakeProbeWindow(trigger: WakeTrigger, now: number): void {
    this.wakeProbeUntil[trigger] = now + this.wakeProbeDurationMs;
  }

  private clearWakeProbeWindows(): void {
    this.wakeProbeUntil.resume = 0;
    this.wakeProbeUntil.unlock = 0;
  }

  private hasActiveWakeProbe(now: number): boolean {
    return now < this.wakeProbeUntil.resume || now < this.wakeProbeUntil.unlock;
  }

  private disabledByEnvironment(): boolean {
    const value = process.env.SULLA_RESOURCE_RECORDER?.trim().toLowerCase();
    return value === '0' || value === 'false' || value === 'off';
  }

  private scheduleNextSample(): void {
    if (!this.started || this.sampleTimer || this.sampleInProgress) return;
    const now = this.now();
    const interval = this.samplingIntervalMs(now);
    const dueAt = this.lastSampleStartedAt + interval;
    this.sampleTimer = setTimeout(() => {
      this.sampleTimer = null;
      this.requestSample('interval');
    }, Math.max(0, dueAt - now));
  }

  private requestSample(trigger: SampleTrigger): void {
    if (!this.started || !this.log) return;
    if (this.sampleInProgress) {
      if (trigger === 'resume' || trigger === 'unlock') this.pendingWakeTriggers.add(trigger);
      else if (trigger === 'resume+unlock') {
        this.pendingWakeTriggers.add('resume');
        this.pendingWakeTriggers.add('unlock');
      }
      return;
    }
    void this.captureSample(trigger);
  }

  private samplingIntervalMs(now: number): number {
    return now < this.fastSamplingUntil || this.hasActiveWakeProbe(now) ? this.fastSamplingMs : this.normalSamplingMs;
  }

  private clearSampleTimer(): void {
    if (this.sampleTimer) clearTimeout(this.sampleTimer);
    this.sampleTimer = null;
  }

  private abortWakeProbe(): void {
    this.wakeProbeAbortController?.abort();
  }

  private invalidateGuestMemory(): void {
    this.getGuestMemoryReader()?.invalidateGuestMemory();
  }

  private async captureWakeMemory(): Promise<WakeMemorySnapshot | null> {
    if (!this.started || !this.hasActiveWakeProbe(this.now()) || this.wakeProbeAbortController) return null;
    const controller = new AbortController();
    this.wakeProbeAbortController = controller;
    try {
      const reader = this.getGuestMemoryReader();
      if (!reader) {
        return {
          guestMemory: { status: 'unavailable', reason: 'reader_unavailable' },
          hostTopProcesses: { status: 'unavailable', reason: 'reader_unavailable', processes: [] },
        };
      }
      const snapshot = await reader.read(controller.signal);
      return controller.signal.aborted ? null : snapshot;
    } catch {
      if (controller.signal.aborted) return null;
      return {
        guestMemory: { status: 'unavailable', reason: 'probe_failed' },
        hostTopProcesses: { status: 'unavailable', reason: 'probe_failed', processes: [] },
      };
    } finally {
      if (this.wakeProbeAbortController === controller) this.wakeProbeAbortController = null;
    }
  }

  private async captureSample(trigger: SampleTrigger): Promise<void> {
    if (!this.started || !this.log || this.sampleInProgress) return;
    this.sampleInProgress = true;
    const sampledAt = this.now();
    this.lastSampleStartedAt = sampledAt;
    try {
      const appProcesses = this.readAppProcesses();
      const processMemory = this.nodeProcess.memoryUsage();
      const resourceUsage = this.readResourceUsageDelta();
      const fileSizes = this.measureKnownFileSizes();
      const directoryAllocations = await this.measureDirectoryAllocations(sampledAt);
      const topPathsRecord = this.collectTopPaths(sampledAt);
      const writeAttribution = this.writeMonitor?.takeSampleTotals() ?? [];
      const wrapperBytes = writeAttribution.reduce((total, row) => total + row.bytes, 0);
      const allocationGrowth = this.knownAllocatedGrowth(fileSizes, directoryAllocations);
      const writeWindow = this.observeWriteSample(sampledAt, resourceUsage?.fsWriteBytes ?? 0, allocationGrowth, writeAttribution);
      const runtimeChildPid = this.readRuntimePid();
      const [vmProcesses, systemPressure, wakeMemory] = await Promise.all([
        this.readVmProcesses(runtimeChildPid),
        this.readSystemPressure(sampledAt),
        this.captureWakeMemory(),
      ]);
      const webContentsByType = this.readWebContentsCounts();
      if (!this.started || !this.log) return;
      await this.captureUnattributedWriteBurst(writeWindow, runtimeChildPid, sampledAt);
      this.log.write({
        event: 'sample',
        trigger,
        sampleStartedAt: new Date(sampledAt).toISOString(),
        pid: this.nodeProcess.pid,
        sampleIntervalMs: this.samplingIntervalMs(sampledAt),
        appProcesses,
        mainProcess: {
          memoryBytes: {
            rss: processMemory.rss,
            heapTotal: processMemory.heapTotal,
            heapUsed: processMemory.heapUsed,
            external: processMemory.external,
            arrayBuffers: processMemory.arrayBuffers,
          },
          fsByteDelta: resourceUsage,
        },
        vmProcesses,
        runtimeChildPid,
        webContentsByType,
        writeAttribution: {
          totalBytes: wrapperBytes,
          paths: writeAttribution.sort((left, right) => right.bytes - left.bytes).slice(0, 20),
        },
        system: {
          freeMemoryBytes: this.system.freemem(),
          totalMemoryBytes: this.system.totalmem(),
          loadAverage: this.system.loadavg(),
          pressure: systemPressure,
        },
        fileSizes,
        directoryAllocations,
        ...(wakeMemory ? { wakeMemory } : {}),
      });
      if (topPathsRecord) this.log.write(topPathsRecord);
      this.log.flushIfDue();
    } catch {
      this.log?.write({ event: 'sample_error', trigger, reason: 'resource_snapshot_unavailable' });
    } finally {
      this.sampleInProgress = false;
      if (!this.started || !this.log) {
        this.pendingWakeTriggers.clear();
        return;
      }
      if (this.pendingWakeTriggers.size) {
        const pendingTriggers = [...this.pendingWakeTriggers];
        this.pendingWakeTriggers.clear();
        const pendingTrigger: SampleTrigger = pendingTriggers.length > 1 ? 'resume+unlock' : pendingTriggers[0] as WakeTrigger;
        void this.captureSample(pendingTrigger);
      } else {
        this.scheduleNextSample();
      }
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

  private readResourceUsageDelta(): { fsReadBytes: number; fsWriteBytes: number } | null {
    try {
      const current = this.nodeProcess.resourceUsage();
      const previous = this.previousFsCounters;
      this.previousFsCounters = { fsRead: current.fsRead, fsWrite: current.fsWrite };
      if (!previous) return null;
      return {
        fsReadBytes: Math.max(0, current.fsRead - previous.fsRead),
        fsWriteBytes: Math.max(0, current.fsWrite - previous.fsWrite),
      };
    } catch {
      return null;
    }
  }

  private measureKnownFileSizes(): FileSizeDelta[] {
    const sizes = new Map<string, { bytes: number; allocatedBytes: number }>();
    const ownedLogPaths = this.log?.ownedPaths() ?? [];
    this.addKnownFile(sizes, path.join(this.runtimeDirectory(), 'data.img'));
    for (const filePath of this.writeMonitor?.trackedLargeFilePaths() ?? []) this.addKnownFile(sizes, filePath);
    this.addKnownFile(sizes, path.join(this.cacheDirectory, 'sulla-search', 'index.sqlite'));
    this.addKnownFile(sizes, path.join(this.cacheDirectory, 'sulla-search', 'index.sqlite-wal'));

    let logDirectoryBytes = 0;
    let logDirectoryAllocatedBytes = 0;
    try {
      const entries = this.filesystem.readdirSync(this.logsDirectory, { withFileTypes: true }).slice(0, this.logDirectoryEntryLimit);
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const filePath = path.join(this.logsDirectory, entry.name);
        if (ownedLogPaths.includes(filePath)) continue;
        try {
          const stats = this.filesystem.statSync(filePath);
          logDirectoryBytes += stats.size;
          logDirectoryAllocatedBytes += stats.blocks * 512;
          if (entry.name.endsWith('.log')) {
            sizes.set(filePath, { bytes: stats.size, allocatedBytes: stats.blocks * 512 });
          }
        } catch {
          // A rotating log can disappear between readdir and stat.
        }
      }
      sizes.set(this.logsDirectory, { bytes: logDirectoryBytes, allocatedBytes: logDirectoryAllocatedBytes });
    } catch {
      // Logging can be disabled or redirected in a test instance.
    }

    const result: FileSizeDelta[] = [];
    for (const [filePath, current] of sizes) {
      const previous = this.previousFileSizes.get(filePath);
      result.push({
        path: filePath,
        bytes: current.bytes,
        deltaBytes: previous === undefined ? 0 : current.bytes - previous.bytes,
        allocatedBytes: current.allocatedBytes,
        deltaAllocatedBytes: previous === undefined ? 0 : current.allocatedBytes - previous.allocatedBytes,
      });
      this.previousFileSizes.set(filePath, current);
    }
    if (this.previousFileSizes.size > this.knownFilesLimit * 2) {
      const activePaths = new Set(sizes.keys());
      for (const filePath of this.previousFileSizes.keys()) {
        if (!activePaths.has(filePath)) this.previousFileSizes.delete(filePath);
      }
    }
    return result;
  }

  private addKnownFile(
    files: Map<string, { bytes: number; allocatedBytes: number }>,
    filePath: string,
  ): void {
    try {
      const stats = this.filesystem.statSync(filePath);
      if (stats.isFile()) files.set(filePath, { bytes: stats.size, allocatedBytes: stats.blocks * 512 });
    } catch {
      // Startup artifacts appear asynchronously and can disappear while rotating.
    }
  }

  /**
   * Directory sizing is async (DirectorySizeSampler, concurrency-capped) so it never blocks
   * main-process IPC, and it is skipped entirely inside the fast post-launch/post-resume
   * window, the moment this recorder exists to keep light.
   */
  private async measureDirectoryAllocations(now: number): Promise<DirectoryAllocationDelta[]> {
    if (now < this.fastSamplingUntil || now - this.lastDirectorySampleAt < this.directorySampleIntervalMs) {
      return this.lastDirectoryAllocations.map(directory => ({ ...directory, deltaBytes: 0, deltaAllocatedBytes: 0 }));
    }
    this.lastDirectorySampleAt = now;
    const directories = [
      path.join(this.userDataDirectory(), 'IndexedDB'),
      path.join(this.userDataDirectory(), 'Local Storage'),
      path.join(this.userDataDirectory(), 'Code Cache'),
      path.join(this.userDataDirectory(), 'voice-models'),
    ];
    const result: DirectoryAllocationDelta[] = [];
    for (const directoryPath of directories) {
      const current = await this.directorySizes.measure(directoryPath);
      const previous = this.previousDirectorySizes.get(directoryPath);
      const allocation: DirectoryAllocationDelta = {
        ...current,
        deltaBytes: previous ? current.bytes - previous.bytes : 0,
        deltaAllocatedBytes: previous ? current.allocatedBytes - previous.allocatedBytes : 0,
      };
      this.previousDirectorySizes.set(directoryPath, {
        bytes: current.bytes,
        allocatedBytes: current.allocatedBytes,
      });
      result.push(allocation);
    }
    this.lastDirectoryAllocations = result;
    return result;
  }

  private knownAllocatedGrowth(fileSizes: FileSizeDelta[], directories: DirectoryAllocationDelta[]): Array<{ path: string; bytes: number }> {
    const aggregateRoots = this.directoryAllocationRoots();
    const growth: Array<{ path: string; bytes: number }> = [];
    for (const file of fileSizes) {
      if (file.path === this.logsDirectory || aggregateRoots.some(root => this.isWithinDirectory(file.path, root))) continue;
      if (file.deltaAllocatedBytes > 0) growth.push({ path: file.path, bytes: file.deltaAllocatedBytes });
    }
    for (const directory of directories) {
      if (directory.deltaAllocatedBytes > 0) growth.push({ path: directory.path, bytes: directory.deltaAllocatedBytes });
    }
    return growth;
  }

  private directoryAllocationRoots(): string[] {
    const userData = this.userDataDirectory();
    return [
      path.join(userData, 'IndexedDB'),
      path.join(userData, 'Local Storage'),
      path.join(userData, 'Code Cache'),
      path.join(userData, 'voice-models'),
    ];
  }

  private isWithinDirectory(filePath: string, directoryPath: string): boolean {
    const relative = path.relative(directoryPath, filePath);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  }

  private readRuntimePid(): number | null {
    try {
      const pid = this.runtimePid();
      return typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  private readWebContentsCounts(): Record<string, number> {
    const counts: Record<string, number> = {};
    try {
      for (const contents of this.webContents.getAllWebContents()) {
        const type = contents.getType() || 'unknown';
        counts[type] = (counts[type] ?? 0) + 1;
      }
    } catch {
      return counts;
    }
    return counts;
  }

  private async readSystemPressure(now: number): Promise<Record<string, unknown> | null> {
    if (now - this.lastPressureSampleAt < this.pressureSampleIntervalMs) return this.lastSystemPressure;
    this.lastPressureSampleAt = now;
    const swapPromise = this.nodeProcess.platform === 'darwin'
      ? this.runCommandText('sysctl', ['vm.swapusage'], 2_000)
      : Promise.resolve(null);
    const pressurePromise = this.nodeProcess.platform === 'darwin'
      ? this.runCommandText('memory_pressure', ['-Q'], 2_000)
      : Promise.resolve(null);
    const [swapUsage, memoryPressure] = await Promise.all([swapPromise, pressurePromise]);
    let vmStat: string | null = null;
    if (!memoryPressure) vmStat = await this.runCommandText('vm_stat', [], 2_000);
    this.lastSystemPressure = {
      sampledAt: new Date(now).toISOString(),
      swapUsage,
      memoryPressure,
      vmStat,
    };
    return this.lastSystemPressure;
  }

  private runCommandText(command: string, args: string[], timeout: number): Promise<string | null> {
    const options: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      timeout,
      maxBuffer: 64 * 1024,
      windowsHide: true,
    };
    return new Promise(resolve => {
      try {
        this.runCommand(command, args, options, (error, stdout) => resolve(error ? null : stdout.trim()));
      } catch {
        resolve(null);
      }
    });
  }

  private observeWriteSample(
    at: number,
    fsWriteBytes: number,
    allocatedGrowthByPath: Array<{ path: string; bytes: number }>,
    wrapperAttribution: Array<{ path: string; bytes: number }>,
  ): {
    fsWriteBytes: number;
    allocatedGrowthBytes: number;
    wrapperBytes: number;
    unattributedFsWriteBytes: number;
    unattributedAllocatedGrowthBytes: number;
  } {
    this.writeObservations.push({
      at,
      fsWriteBytes,
      allocatedGrowthByPath,
      wrapperBytes: wrapperAttribution.reduce((total, row) => total + row.bytes, 0),
      wrapperBytesByPath: wrapperAttribution,
    });
    const oldestAt = at - 60_000;
    while (this.writeObservations.length && this.writeObservations[0].at < oldestAt) this.writeObservations.shift();
    const wrapperByPath = new Map<string, number>();
    const growthByPath = new Map<string, number>();
    let fsWriteBytesLast60Seconds = 0;
    let wrapperBytesLast60Seconds = 0;
    let allocatedGrowthBytesLast60Seconds = 0;
    for (const item of this.writeObservations) {
      fsWriteBytesLast60Seconds += item.fsWriteBytes;
      wrapperBytesLast60Seconds += item.wrapperBytes;
      for (const row of item.wrapperBytesByPath) {
        wrapperByPath.set(row.path, (wrapperByPath.get(row.path) ?? 0) + row.bytes);
      }
      for (const row of item.allocatedGrowthByPath) {
        growthByPath.set(row.path, (growthByPath.get(row.path) ?? 0) + row.bytes);
        allocatedGrowthBytesLast60Seconds += row.bytes;
      }
    }
    let unattributedAllocatedGrowthBytes = 0;
    const directoryRoots = this.directoryAllocationRoots();
    for (const [filePath, bytes] of growthByPath) {
      const directoryRoot = directoryRoots.find(root => root === filePath);
      const wrapperBytes = directoryRoot
        ? [...wrapperByPath.entries()].reduce((total, [writePath, written]) =>
          total + (this.isWithinDirectory(writePath, directoryRoot) ? written : 0), 0)
        : wrapperByPath.get(filePath) ?? 0;
      unattributedAllocatedGrowthBytes += Math.max(0, bytes - wrapperBytes);
    }
    return {
      fsWriteBytes: fsWriteBytesLast60Seconds,
      allocatedGrowthBytes: allocatedGrowthBytesLast60Seconds,
      wrapperBytes: wrapperBytesLast60Seconds,
      unattributedFsWriteBytes: Math.max(0, fsWriteBytesLast60Seconds - wrapperBytesLast60Seconds),
      unattributedAllocatedGrowthBytes,
    };
  }

  private async captureUnattributedWriteBurst(
    window: {
      fsWriteBytes: number;
      allocatedGrowthBytes: number;
      wrapperBytes: number;
      unattributedFsWriteBytes: number;
      unattributedAllocatedGrowthBytes: number;
    },
    runtimeChildPid: number | null,
    now: number,
  ): Promise<void> {
    const unattributedBytes = Math.max(window.unattributedFsWriteBytes, window.unattributedAllocatedGrowthBytes);
    if (unattributedBytes <= this.burstThresholdBytes) return;
    const details = {
      thresholdBytes: this.burstThresholdBytes,
      fsWriteBytesLast60Seconds: window.fsWriteBytes,
      knownAllocatedGrowthBytesLast60Seconds: window.allocatedGrowthBytes,
      wrapperAttributedBytesLast60Seconds: window.wrapperBytes,
      unattributedFsWriteBytesLast60Seconds: window.unattributedFsWriteBytes,
      unattributedAllocatedGrowthBytesLast60Seconds: window.unattributedAllocatedGrowthBytes,
    };
    if (now - this.lastLsofAt < this.lsofRateLimitMs) {
      return;
    }
    const pids = [...new Set([this.nodeProcess.pid, runtimeChildPid].filter((pid): pid is number =>
      typeof pid === 'number' && Number.isSafeInteger(pid) && pid > 0))];
    if (!pids.length) return;
    this.lastLsofAt = now;
    const options: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 128 * 1024,
      windowsHide: true,
    };
    const result = await new Promise<{ error: Error | null; output: string }>(resolve => {
      try {
        this.runCommand('lsof', ['-p', pids.join(','), '-Fpfatn'], options, (error, stdout) => {
          resolve({ error: error ?? null, output: stdout ?? '' });
        });
      } catch (error) {
        resolve({ error: error as Error, output: '' });
      }
    });
    const paths = result.error ? [] : this.parseWritableRegularFilePaths(result.output);
    this.log?.write({
      event: 'unattributed_write_burst',
      ...details,
      pids,
      writableRegularFilePaths: paths,
      lsofUnavailable: !!result.error,
    });
  }

  private parseWritableRegularFilePaths(output: string): Array<{ pid: number; path: string }> {
    const results: Array<{ pid: number; path: string }> = [];
    const seen = new Set<string>();
    let pid: number | null = null;
    let access = '';
    let type = '';
    let filePath = '';
    const addCurrent = () => {
      if (pid === null || type !== 'REG' || !/[wu]/i.test(access) || !path.isAbsolute(filePath)) return;
      const key = `${pid}:${filePath}`;
      if (seen.has(key)) return;
      seen.add(key);
      results.push({ pid, path: filePath });
    };
    for (const line of output.split('\n')) {
      if (!line) continue;
      const field = line[0];
      const value = line.slice(1);
      if (field === 'p') {
        addCurrent();
        pid = /^\d+$/.test(value) ? Number(value) : null;
        access = '';
        type = '';
        filePath = '';
      } else if (field === 'f') {
        addCurrent();
        access = '';
        type = '';
        filePath = '';
      } else if (field === 'a') access = value;
      else if (field === 't') type = value;
      else if (field === 'n') filePath = value;
    }
    addCurrent();
    return results;
  }

  private readVmProcesses(runtimeChildPid: number | null): Promise<VmProcessMetric[]> {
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
          const discoveredPids = error ? [] : stdout.split(/\s+/).filter(value => /^\d+$/.test(value));
          if (runtimeChildPid) discoveredPids.unshift(String(runtimeChildPid));
          const pids = [...new Set(discoveredPids)].slice(0, this.maxVmPids);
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
