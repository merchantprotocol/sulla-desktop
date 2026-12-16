// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { FileWriteMonitor } from './FileWriteMonitor';
import type { ResourceRecorder } from './ResourceRecorder';

interface ProcessUsageSnapshot {
  fsRead: number;
  fsWrite: number;
}

/** Installs write accounting before background.ts imports any app modules. */
export class ResourceRecorderHolder {
  private readonly monitor: FileWriteMonitor | null;
  private readonly initialUsage: ProcessUsageSnapshot | null;
  private readonly pendingEvents: Array<Record<string, unknown>> = [];
  private recorder: ResourceRecorder | null = null;
  private droppedEventCount = 0;

  constructor(private readonly nodeProcess: NodeJS.Process = process) {
    if (this.disabledByEnvironment()) {
      this.monitor = null;
      this.initialUsage = null;
      return;
    }
    try {
      const { fsRead, fsWrite } = this.nodeProcess.resourceUsage();
      this.initialUsage = { fsRead, fsWrite };
    } catch {
      this.initialUsage = null;
    }
    this.monitor = new FileWriteMonitor(event => this.capture(event));
    try {
      this.monitor.install();
    } catch {
      this.capture({ event: 'write_monitor_unavailable' });
    }
  }

  adoptRecorder(recorder: ResourceRecorder): void {
    this.recorder = recorder;
    recorder.adoptEarlyWriteMonitor(this.monitor, this.initialUsage);
    for (const event of this.pendingEvents) recorder.recordBufferedEvent(event);
    this.pendingEvents.length = 0;
    if (this.droppedEventCount) recorder.recordEvent('early_recorder_event_buffer_overflow', { droppedEventCount: this.droppedEventCount });
    this.droppedEventCount = 0;
  }

  /** Return the existing composed guest reader for wake admission callers. */
  getGuestMemoryReader(): ReturnType<ResourceRecorder['getGuestMemoryReader']> {
    return this.recorder?.getGuestMemoryReader() ?? null;
  }

  /** Append a small event record, buffering it until the persistent log opens. */
  recordEvent(name: string, fields: Record<string, unknown> = {}): void {
    if (this.disabledByEnvironment()) return;
    this.capture({ event: name, ...fields });
  }

  private capture(event: Record<string, unknown>): void {
    if (this.disabledByEnvironment()) return;
    const record = {
      timestamp: new Date().toISOString(),
      ...event,
    };
    if (this.recorder) {
      this.recorder.recordBufferedEvent(record);
      return;
    }
    if (this.pendingEvents.length < 1_024) this.pendingEvents.push(record);
    else this.droppedEventCount++;
  }

  private disabledByEnvironment(): boolean {
    const value = this.nodeProcess.env.SULLA_RESOURCE_RECORDER?.trim().toLowerCase();
    return value === '0' || value === 'false' || value === 'off';
  }
}

// This module is intentionally imported first in background.ts so both the
// wrappers and their early counters exist before app imports can write files.
export const resourceRecorderHolder = new ResourceRecorderHolder();
