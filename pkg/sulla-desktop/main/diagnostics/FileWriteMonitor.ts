// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'fs';
import { syncBuiltinESMExports } from 'module';
import path from 'path';
import { fileURLToPath } from 'url';
import type { FileHandle } from 'fs/promises';

interface WriteWindow {
  bucketEpochs: number[];
  bucketBytes: Float64Array;
  rollingBytes: number;
  lastPrunedEpoch: number;
  lastWriteAt: number;
  aboveThreshold: boolean;
  firstOriginLogged: boolean;
}

interface WriteTotal {
  path: string;
  bytes: number;
}

/**
 * Low-overhead main-process write accounting. It counts byte lengths only and
 * never inspects or stores the content being written.
 */
export class FileWriteMonitor {
  private readonly thresholdBytes = 50 * 1024 * 1024;
  private readonly maxTrackedPaths = 1_024;
  private readonly bucketCount = 61;
  private readonly pathsByDescriptor = new Map<number, string>();
  private readonly streamDescriptors = new Set<number>();
  private readonly trackedStreams = new WeakSet<fs.WriteStream>();
  private readonly patchedFileHandlePrototypes = new Set<object>();
  private readonly windows = new Map<string, WriteWindow>();
  private readonly minuteTotals = new Map<string, number>();
  private readonly sampleTotals = new Map<string, number>();
  private readonly largeFilePaths = new Set<string>();
  private sampleOverflowBytes = 0;
  private readonly ignoredPaths = new Set<string>();
  private readonly restorations: Array<() => void> = [];
  private installed = false;

  constructor(
    private readonly recordEvent: (event: Record<string, unknown>) => void,
    private readonly now: () => number = Date.now,
  ) {}

  install(ignoredPaths: string[] = []): void {
    this.ignorePaths(ignoredPaths);
    if (this.installed) return;
    this.installed = true;

    this.patchOpen();
    this.patchWrite();
    this.patchWritev();
    this.patchWriteFile();
    this.patchWriteStreams();
    this.patchCreateWriteStream();
    this.patchPromises();
    this.patchCopyOperations();
    syncBuiltinESMExports();
  }

  ignorePaths(paths: string[]): void {
    for (const ignoredPath of paths) this.ignoredPaths.add(path.resolve(ignoredPath));
  }

  uninstall(): void {
    if (!this.installed) return;
    for (const restore of this.restorations.reverse()) restore();
    this.restorations.length = 0;
    syncBuiltinESMExports();
    this.pathsByDescriptor.clear();
    this.streamDescriptors.clear();
    this.windows.clear();
    this.minuteTotals.clear();
    this.sampleTotals.clear();
    this.sampleOverflowBytes = 0;
    this.largeFilePaths.clear();
    this.patchedFileHandlePrototypes.clear();
    this.installed = false;
  }

  resetMinuteTotals(): void {
    this.minuteTotals.clear();
  }

  takeTopPaths(): WriteTotal[] {
    const result = [...this.minuteTotals.entries()]
      .map(([filePath, bytes]) => ({ path: filePath, bytes }))
      .sort((left, right) => right.bytes - left.bytes)
      .slice(0, 5);
    this.minuteTotals.clear();
    return result;
  }

  takeSampleTotals(): WriteTotal[] {
    const result = [...this.sampleTotals.entries()].map(([filePath, bytes]) => ({ path: filePath, bytes }));
    if (this.sampleOverflowBytes > 0) result.push({ path: '(other tracked paths)', bytes: this.sampleOverflowBytes });
    this.sampleTotals.clear();
    this.sampleOverflowBytes = 0;
    return result;
  }

  trackedLargeFilePaths(): string[] {
    return [...this.largeFilePaths];
  }

  private patchOpen(): void {
    const originalOpen = fs.open;
    const wrappedOpen = (...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalOpen.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        const error = callbackArgs[0];
        const descriptor = callbackArgs[1];
        if (!error && typeof descriptor === 'number' && targetPath) this.pathsByDescriptor.set(descriptor, targetPath);
        return callback(...callbackArgs);
      };
      return originalOpen.apply(fs, args as any);
    };
    fs.open = wrappedOpen as typeof fs.open;
    this.restorations.push(() => { if (fs.open === wrappedOpen) fs.open = originalOpen; });

    const originalOpenSync = fs.openSync;
    const wrappedOpenSync = (...args: any[]) => {
      const descriptor = originalOpenSync.apply(fs, args as any);
      const targetPath = this.pathForTarget(args[0]);
      if (targetPath) this.pathsByDescriptor.set(descriptor, targetPath);
      return descriptor;
    };
    fs.openSync = wrappedOpenSync as typeof fs.openSync;
    this.restorations.push(() => { if (fs.openSync === wrappedOpenSync) fs.openSync = originalOpenSync; });

    const originalClose = fs.close;
    const wrappedClose = (...args: any[]) => {
      const descriptor = args[0];
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalClose.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        if (!callbackArgs[0] && typeof descriptor === 'number') this.pathsByDescriptor.delete(descriptor);
        return callback(...callbackArgs);
      };
      return originalClose.apply(fs, args as any);
    };
    fs.close = wrappedClose as typeof fs.close;
    this.restorations.push(() => { if (fs.close === wrappedClose) fs.close = originalClose; });

    const originalCloseSync = fs.closeSync;
    const wrappedCloseSync = (descriptor: number) => {
      const result = originalCloseSync.call(fs, descriptor);
      this.pathsByDescriptor.delete(descriptor);
      this.streamDescriptors.delete(descriptor);
      return result;
    };
    fs.closeSync = wrappedCloseSync as typeof fs.closeSync;
    this.restorations.push(() => { if (fs.closeSync === wrappedCloseSync) fs.closeSync = originalCloseSync; });
  }

  private patchWrite(): void {
    const originalWrite = fs.write;
    const wrappedWrite = (...args: any[]) => {
      const descriptor = args[0];
      const targetPath = this.pathForTarget(descriptor);
      const originHint = this.originHintFor(targetPath, this.writeArgumentsByteLength(args));
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalWrite.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        const bytes = !callbackArgs[0] && typeof callbackArgs[1] === 'number' ? callbackArgs[1] : 0;
        if (typeof descriptor === 'number' && !this.streamDescriptors.has(descriptor)) {
          if (targetPath) this.record(targetPath, bytes, originHint);
        }
        return callback(...callbackArgs);
      };
      return originalWrite.apply(fs, args as any);
    };
    fs.write = wrappedWrite as typeof fs.write;
    this.restorations.push(() => { if (fs.write === wrappedWrite) fs.write = originalWrite; });

    const originalWriteSync = fs.writeSync;
    const wrappedWriteSync = (...args: any[]) => {
      const bytes = originalWriteSync.apply(fs, args as any);
      const descriptor = args[0];
      if (typeof descriptor === 'number' && !this.streamDescriptors.has(descriptor)) this.recordByTarget(descriptor, bytes);
      return bytes;
    };
    fs.writeSync = wrappedWriteSync as typeof fs.writeSync;
    this.restorations.push(() => { if (fs.writeSync === wrappedWriteSync) fs.writeSync = originalWriteSync; });
  }

  private patchWritev(): void {
    const originalWritev = fs.writev;
    const wrappedWritev = (...args: any[]) => {
      const descriptor = args[0];
      const targetPath = this.pathForTarget(descriptor);
      const originHint = this.originHintFor(targetPath, this.buffersByteLength(args[1]));
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalWritev.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        const bytes = !callbackArgs[0] && typeof callbackArgs[1] === 'number' ? callbackArgs[1] : 0;
        if (typeof descriptor === 'number' && !this.streamDescriptors.has(descriptor) && targetPath) {
          this.record(targetPath, bytes, originHint);
        }
        return callback(...callbackArgs);
      };
      return originalWritev.apply(fs, args as any);
    };
    fs.writev = wrappedWritev as typeof fs.writev;
    this.restorations.push(() => { if (fs.writev === wrappedWritev) fs.writev = originalWritev; });

    const originalWritevSync = fs.writevSync;
    const wrappedWritevSync = (...args: any[]) => {
      const bytes = originalWritevSync.apply(fs, args as any);
      const descriptor = args[0];
      if (typeof descriptor === 'number' && !this.streamDescriptors.has(descriptor)) this.recordByTarget(descriptor, bytes);
      return bytes;
    };
    fs.writevSync = wrappedWritevSync as typeof fs.writevSync;
    this.restorations.push(() => { if (fs.writevSync === wrappedWritevSync) fs.writevSync = originalWritevSync; });
  }

  private patchWriteFile(): void {
    const originalWriteFile = fs.writeFile;
    const wrappedWriteFile = (...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const bytes = this.byteLength(args[1], args[2]);
      const originHint = this.originHintFor(targetPath, bytes);
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalWriteFile.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        if (!callbackArgs[0] && targetPath) this.record(targetPath, bytes, originHint);
        return callback(...callbackArgs);
      };
      return originalWriteFile.apply(fs, args as any);
    };
    fs.writeFile = wrappedWriteFile as typeof fs.writeFile;
    this.restorations.push(() => { if (fs.writeFile === wrappedWriteFile) fs.writeFile = originalWriteFile; });

    const originalAppendFile = fs.appendFile;
    const wrappedAppendFile = (...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const bytes = this.byteLength(args[1], args[2]);
      const originHint = this.originHintFor(targetPath, bytes);
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalAppendFile.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        if (!callbackArgs[0] && targetPath) this.record(targetPath, bytes, originHint);
        return callback(...callbackArgs);
      };
      return originalAppendFile.apply(fs, args as any);
    };
    fs.appendFile = wrappedAppendFile as typeof fs.appendFile;
    this.restorations.push(() => { if (fs.appendFile === wrappedAppendFile) fs.appendFile = originalAppendFile; });

    const originalWriteFileSync = fs.writeFileSync;
    const wrappedWriteFileSync = (...args: any[]) => {
      const result = originalWriteFileSync.apply(fs, args as any);
      this.recordByTarget(args[0], this.byteLength(args[1], args[2]));
      return result;
    };
    fs.writeFileSync = wrappedWriteFileSync as typeof fs.writeFileSync;
    this.restorations.push(() => { if (fs.writeFileSync === wrappedWriteFileSync) fs.writeFileSync = originalWriteFileSync; });

    const originalAppendFileSync = fs.appendFileSync;
    const wrappedAppendFileSync = (...args: any[]) => {
      const result = originalAppendFileSync.apply(fs, args as any);
      this.recordByTarget(args[0], this.byteLength(args[1], args[2]));
      return result;
    };
    fs.appendFileSync = wrappedAppendFileSync as typeof fs.appendFileSync;
    this.restorations.push(() => { if (fs.appendFileSync === wrappedAppendFileSync) fs.appendFileSync = originalAppendFileSync; });
  }

  private patchWriteStreams(): void {
    const streamPrototype = fs.WriteStream.prototype;
    const originalWrite = streamPrototype.write;
    const monitor = this;
    const wrappedWrite = function(this: fs.WriteStream, ...args: any[]) {
      const targetPath = monitor.pathForTarget(this.path);
      monitor.trackWriteStream(this, targetPath);
      const bytes = monitor.byteLength(args[0], args[1]);
      const originHint = monitor.originHintFor(targetPath, bytes);
      const result = originalWrite.apply(this, args as any);
      if (targetPath) monitor.record(targetPath, bytes, originHint);
      return result;
    };
    streamPrototype.write = wrappedWrite as typeof streamPrototype.write;
    this.restorations.push(() => { if (streamPrototype.write === wrappedWrite) streamPrototype.write = originalWrite; });

    const originalEnd = streamPrototype.end;
    const wrappedEnd = function(this: fs.WriteStream, ...args: any[]) {
      const targetPath = monitor.pathForTarget(this.path);
      monitor.trackWriteStream(this, targetPath);
      // Writable.end(chunk) routes the chunk through this.write(chunk). Count
      // only there; counting both methods doubles final-chunk bytes.
      return originalEnd.apply(this, args as any);
    };
    streamPrototype.end = wrappedEnd as typeof streamPrototype.end;
    this.restorations.push(() => { if (streamPrototype.end === wrappedEnd) streamPrototype.end = originalEnd; });
  }

  private patchCreateWriteStream(): void {
    const originalCreateWriteStream = fs.createWriteStream;
    const monitor = this;
    const wrappedCreateWriteStream = function(...args: any[]) {
      const stream = originalCreateWriteStream.apply(fs, args as any);
      monitor.trackWriteStream(stream, monitor.pathForTarget(args[0]));
      return stream;
    };
    fs.createWriteStream = wrappedCreateWriteStream as typeof fs.createWriteStream;
    this.restorations.push(() => {
      if (fs.createWriteStream === wrappedCreateWriteStream) fs.createWriteStream = originalCreateWriteStream;
    });
  }

  private trackWriteStream(stream: fs.WriteStream, targetPath: string | undefined): void {
    if (!targetPath || this.trackedStreams.has(stream)) return;
    this.trackedStreams.add(stream);
    // Node's runtime WriteStream exposes fd, but @types/node does not declare it.
    const streamFd = (stream as fs.WriteStream & { fd?: unknown }).fd;
    let descriptor = typeof streamFd === 'number' ? streamFd : undefined;
    if (descriptor !== undefined) {
      this.pathsByDescriptor.set(descriptor, targetPath);
      this.streamDescriptors.add(descriptor);
    }
    stream.on('open', openedDescriptor => {
      if (typeof openedDescriptor !== 'number') return;
      descriptor = openedDescriptor;
      this.pathsByDescriptor.set(openedDescriptor, targetPath);
      this.streamDescriptors.add(openedDescriptor);
    });
    stream.on('close', () => {
      if (descriptor === undefined) return;
      this.pathsByDescriptor.delete(descriptor);
      this.streamDescriptors.delete(descriptor);
    });
  }

  private patchPromises(): void {
    const promises = fs.promises;
    const originalWriteFile = promises.writeFile;
    const wrappedWriteFile = async(...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const bytes = this.byteLength(args[1], args[2]);
      const originHint = this.originHintFor(targetPath, bytes);
      const result = await originalWriteFile.apply(promises, args as any);
      if (targetPath) this.record(targetPath, bytes, originHint);
      return result;
    };
    promises.writeFile = wrappedWriteFile as typeof promises.writeFile;
    this.restorations.push(() => { if (promises.writeFile === wrappedWriteFile) promises.writeFile = originalWriteFile; });

    const originalAppendFile = promises.appendFile;
    const wrappedAppendFile = async(...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const bytes = this.byteLength(args[1], args[2]);
      const originHint = this.originHintFor(targetPath, bytes);
      const result = await originalAppendFile.apply(promises, args as any);
      if (targetPath) this.record(targetPath, bytes, originHint);
      return result;
    };
    promises.appendFile = wrappedAppendFile as typeof promises.appendFile;
    this.restorations.push(() => { if (promises.appendFile === wrappedAppendFile) promises.appendFile = originalAppendFile; });

    const originalOpen = promises.open;
    const wrappedOpen = async(...args: any[]) => {
      const targetPath = this.pathForTarget(args[0]);
      const handle = await originalOpen.apply(promises, args as any);
      if (targetPath) this.wrapFileHandle(handle, targetPath);
      return handle;
    };
    promises.open = wrappedOpen as typeof promises.open;
    this.restorations.push(() => { if (promises.open === wrappedOpen) promises.open = originalOpen; });

    const originalCopyFile = promises.copyFile;
    const wrappedCopyFile = async(...args: any[]) => {
      const sourcePath = this.pathForTarget(args[0]);
      const destinationPath = this.pathForTarget(args[1]);
      const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
      const result = await originalCopyFile.apply(promises, args as any);
      const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
      if (targetPath) this.record(targetPath, bytes);
      return result;
    };
    promises.copyFile = wrappedCopyFile as typeof promises.copyFile;
    this.restorations.push(() => { if (promises.copyFile === wrappedCopyFile) promises.copyFile = originalCopyFile; });

    const originalCp = promises.cp;
    if (originalCp) {
      const wrappedCp = async(...args: any[]) => {
        const sourcePath = this.pathForTarget(args[0]);
        const destinationPath = this.pathForTarget(args[1]);
        const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
        const result = await originalCp.apply(promises, args as any);
        const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
        if (targetPath) this.record(targetPath, bytes);
        return result;
      };
      promises.cp = wrappedCp as typeof promises.cp;
      this.restorations.push(() => { if (promises.cp === wrappedCp) promises.cp = originalCp; });
    }
  }

  private patchCopyOperations(): void {
    const originalCopyFile = fs.copyFile;
    const wrappedCopyFile = (...args: any[]) => {
      const sourcePath = this.pathForTarget(args[0]);
      const destinationPath = this.pathForTarget(args[1]);
      const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
      const callbackIndex = args.length - 1;
      const callback = args[callbackIndex];
      if (typeof callback !== 'function') return originalCopyFile.apply(fs, args as any);
      args[callbackIndex] = (...callbackArgs: any[]) => {
        if (!callbackArgs[0]) {
          const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
          if (targetPath) this.record(targetPath, bytes);
        }
        return callback(...callbackArgs);
      };
      return originalCopyFile.apply(fs, args as any);
    };
    fs.copyFile = wrappedCopyFile as typeof fs.copyFile;
    this.restorations.push(() => { if (fs.copyFile === wrappedCopyFile) fs.copyFile = originalCopyFile; });

    const originalCopyFileSync = fs.copyFileSync;
    const wrappedCopyFileSync = (...args: any[]) => {
      const sourcePath = this.pathForTarget(args[0]);
      const destinationPath = this.pathForTarget(args[1]);
      const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
      const result = originalCopyFileSync.apply(fs, args as any);
      const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
      if (targetPath) this.record(targetPath, bytes);
      return result;
    };
    fs.copyFileSync = wrappedCopyFileSync as typeof fs.copyFileSync;
    this.restorations.push(() => { if (fs.copyFileSync === wrappedCopyFileSync) fs.copyFileSync = originalCopyFileSync; });

    const originalCp = fs.cp;
    if (originalCp) {
      const wrappedCp = (...args: any[]) => {
        const sourcePath = this.pathForTarget(args[0]);
        const destinationPath = this.pathForTarget(args[1]);
        const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
        const callbackIndex = args.length - 1;
        const callback = args[callbackIndex];
        if (typeof callback !== 'function') return originalCp.apply(fs, args as any);
        args[callbackIndex] = (...callbackArgs: any[]) => {
          if (!callbackArgs[0]) {
            const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
            if (targetPath) this.record(targetPath, bytes);
          }
          return callback(...callbackArgs);
        };
        return originalCp.apply(fs, args as any);
      };
      fs.cp = wrappedCp as typeof fs.cp;
      this.restorations.push(() => { if (fs.cp === wrappedCp) fs.cp = originalCp; });
    }

    const originalCpSync = fs.cpSync;
    if (originalCpSync) {
      const wrappedCpSync = (...args: any[]) => {
        const sourcePath = this.pathForTarget(args[0]);
        const destinationPath = this.pathForTarget(args[1]);
        const bytes = sourcePath ? this.copyTreeByteLength(sourcePath) : 0;
        const result = originalCpSync.apply(fs, args as any);
        const targetPath = sourcePath && destinationPath ? this.copyDestinationPath(sourcePath, destinationPath) : destinationPath;
        if (targetPath) this.record(targetPath, bytes);
        return result;
      };
      fs.cpSync = wrappedCpSync as typeof fs.cpSync;
      this.restorations.push(() => { if (fs.cpSync === wrappedCpSync) fs.cpSync = originalCpSync; });
    }
  }

  private copyTreeByteLength(sourcePath: string): number {
    const pending = [sourcePath];
    let total = 0;
    let visited = 0;
    while (pending.length && visited < 20_000) {
      const current = pending.pop()!;
      visited++;
      try {
        const stats = fs.lstatSync(current);
        if (stats.isSymbolicLink()) continue;
        if (stats.isFile()) {
          total += stats.size;
          continue;
        }
        if (!stats.isDirectory()) continue;
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
          if (entry.isSymbolicLink()) continue;
          if (visited + pending.length >= 20_000) break;
          pending.push(path.join(current, entry.name));
        }
      } catch {
        // A disappearing source entry should not interrupt the real copy.
      }
    }
    return total;
  }

  private copyDestinationPath(sourcePath: string, destinationPath: string): string {
    try {
      if (fs.statSync(destinationPath).isDirectory()) return path.join(destinationPath, path.basename(sourcePath));
    } catch {
      // The destination may have disappeared after a successful copy.
    }
    return destinationPath;
  }

  private wrapFileHandle(handle: FileHandle, targetPath: string): void {
    const descriptor = handle.fd;
    this.pathsByDescriptor.set(descriptor, targetPath);
    let prototype = Object.getPrototypeOf(handle) as Record<string, (...args: any[]) => any> | null;
    while (prototype && prototype !== Object.prototype && !this.patchedFileHandlePrototypes.has(prototype)) {
      const fileHandlePrototype = prototype;
      const methods = ['write', 'writev', 'writeFile', 'appendFile', 'close'];
      const descriptors = methods.map(method => ({ method, descriptor: Object.getOwnPropertyDescriptor(fileHandlePrototype, method) }));
      if (descriptors.some(item => item.descriptor)) {
        this.patchedFileHandlePrototypes.add(prototype);
        for (const { method, descriptor } of descriptors) {
          if (!descriptor || typeof descriptor.value !== 'function') continue;
          const original = descriptor.value;
          const monitor = this;
          const wrapped = function(this: FileHandle, ...args: any[]) {
            const targetPath = monitor.pathsByDescriptor.get(this.fd);
            if (method === 'close') {
              const closedDescriptor = this.fd;
              return original.apply(this, args).then((result: unknown) => {
                monitor.pathsByDescriptor.delete(closedDescriptor);
                return result;
              });
            }
            if (!targetPath) return original.apply(this, args);
            const expectedBytes = method === 'write'
              ? monitor.fileHandleWriteByteLength(args)
              : method === 'writev'
                ? monitor.buffersByteLength(args[0])
                : monitor.byteLength(args[0], args[1]);
            const originHint = monitor.originHintFor(targetPath, expectedBytes);
            return original.apply(this, args).then((result: any) => {
              const bytes = method === 'write' || method === 'writev'
                ? (typeof result?.bytesWritten === 'number' ? result.bytesWritten : 0)
                : expectedBytes;
              monitor.record(targetPath, bytes, originHint);
              return result;
            });
          };
          try {
            Object.defineProperty(fileHandlePrototype, method, { ...descriptor, value: wrapped });
            this.restorations.push(() => {
              if (Object.getOwnPropertyDescriptor(fileHandlePrototype, method)?.value === wrapped) {
                Object.defineProperty(fileHandlePrototype, method, descriptor);
              }
            });
          } catch {
            // Instrumentation must not change whether callers can open/write a handle.
          }
        }
      }
      prototype = Object.getPrototypeOf(prototype) as Record<string, (...args: any[]) => any> | null;
    }
  }

  private recordByTarget(target: unknown, bytes: number): void {
    const targetPath = this.pathForTarget(target);
    if (targetPath) this.record(targetPath, bytes);
  }

  private record(targetPath: string, bytes: number, originHint?: string | null): void {
    if (!Number.isFinite(bytes) || bytes <= 0 || this.ignoredPaths.has(targetPath)) return;
    const at = this.now();
    let window = this.windows.get(targetPath);
    if (!window) {
      if (this.windows.size >= this.maxTrackedPaths) this.evictOldestWindow();
      window = {
        bucketEpochs: new Array(this.bucketCount).fill(-1),
        bucketBytes: new Float64Array(this.bucketCount),
        rollingBytes: 0,
        lastPrunedEpoch: Math.floor(at / 1_000) - this.bucketCount - 1,
        lastWriteAt: at,
        aboveThreshold: false,
        firstOriginLogged: false,
      };
      this.windows.set(targetPath, window);
    }

    const currentEpoch = Math.floor(at / 1_000);
    const oldestIncludedEpoch = currentEpoch - (this.bucketCount - 1);
    const expiredThroughEpoch = oldestIncludedEpoch - 1;
    if (expiredThroughEpoch - window.lastPrunedEpoch > this.bucketCount) {
      for (let index = 0; index < this.bucketCount; index++) {
        if (window.bucketEpochs[index] < oldestIncludedEpoch) {
          window.rollingBytes -= window.bucketBytes[index];
          window.bucketEpochs[index] = -1;
          window.bucketBytes[index] = 0;
        }
      }
    } else {
      const firstExpiredEpoch = Math.max(window.lastPrunedEpoch + 1, currentEpoch - this.bucketCount);
      for (let epoch = firstExpiredEpoch; epoch <= expiredThroughEpoch; epoch++) {
        const expiredSlot = this.bucketIndex(epoch);
        if (window.bucketEpochs[expiredSlot] !== epoch) continue;
        window.rollingBytes -= window.bucketBytes[expiredSlot];
        window.bucketEpochs[expiredSlot] = -1;
        window.bucketBytes[expiredSlot] = 0;
      }
    }
    window.lastPrunedEpoch = Math.max(window.lastPrunedEpoch, expiredThroughEpoch);

    const slot = this.bucketIndex(currentEpoch);
    if (window.bucketEpochs[slot] !== currentEpoch) {
      if (window.bucketEpochs[slot] >= 0) window.rollingBytes -= window.bucketBytes[slot];
      window.bucketEpochs[slot] = currentEpoch;
      window.bucketBytes[slot] = 0;
    }
    window.bucketBytes[slot] += bytes;
    window.rollingBytes = Math.max(0, window.rollingBytes + bytes);
    window.lastWriteAt = at;

    if (this.minuteTotals.size < this.maxTrackedPaths || this.minuteTotals.has(targetPath)) {
      this.minuteTotals.set(targetPath, (this.minuteTotals.get(targetPath) ?? 0) + bytes);
    }
    if (this.sampleTotals.size < this.maxTrackedPaths || this.sampleTotals.has(targetPath)) {
      this.sampleTotals.set(targetPath, (this.sampleTotals.get(targetPath) ?? 0) + bytes);
    } else this.sampleOverflowBytes += bytes;

    if (window.rollingBytes > this.thresholdBytes && !window.aboveThreshold) {
      const event: Record<string, unknown> = {
        event: 'large_file_write',
        path: targetPath,
        bytes: Math.round(window.rollingBytes),
        writeBytes: bytes,
        bytesLast60Seconds: Math.round(window.rollingBytes),
        thresholdBytes: this.thresholdBytes,
      };
      if (!window.firstOriginLogged) {
        event.origin = originHint === undefined ? this.stackOrigin() : originHint;
        window.firstOriginLogged = true;
      }
      this.recordEvent(event);
      this.largeFilePaths.add(targetPath);
      window.aboveThreshold = true;
    } else if (window.rollingBytes <= this.thresholdBytes) {
      window.aboveThreshold = false;
    }
  }

  private evictOldestWindow(): void {
    let oldestPath: string | undefined;
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [filePath, window] of this.windows) {
      if (window.lastWriteAt < oldestAt) {
        oldestAt = window.lastWriteAt;
        oldestPath = filePath;
      }
    }
    if (oldestPath) {
      this.windows.delete(oldestPath);
      this.minuteTotals.delete(oldestPath);
      this.sampleOverflowBytes += this.sampleTotals.get(oldestPath) ?? 0;
      this.sampleTotals.delete(oldestPath);
      this.largeFilePaths.delete(oldestPath);
    }
  }

  private bucketIndex(epoch: number): number {
    return ((epoch % this.bucketCount) + this.bucketCount) % this.bucketCount;
  }

  private byteLength(data: unknown, options: unknown): number {
    if (typeof data === 'string') {
      const optionObject = typeof options === 'object' && options !== null ? options as { encoding?: string } : undefined;
      const encoding = typeof options === 'string' ? options : optionObject?.encoding;
      try { return Buffer.byteLength(data, (encoding || 'utf8') as BufferEncoding); } catch { return 0; }
    }
    if (Buffer.isBuffer(data)) return data.byteLength;
    if (ArrayBuffer.isView(data)) return data.byteLength;
    if (data instanceof ArrayBuffer) return data.byteLength;
    return 0;
  }

  private writeArgumentsByteLength(args: any[]): number {
    const data = args[1];
    if (typeof data === 'string') {
      const encoding = typeof args[3] === 'string' ? args[3] : typeof args[2] === 'string' ? args[2] : 'utf8';
      return this.byteLength(data, encoding);
    }
    const dataBytes = this.byteLength(data, undefined);
    if (!dataBytes) return 0;
    const offset = typeof args[2] === 'number' ? args[2] : 0;
    const length = typeof args[3] === 'number' ? args[3] : dataBytes - offset;
    return Math.max(0, Math.min(length, dataBytes - offset));
  }

  private fileHandleWriteByteLength(args: any[]): number {
    const data = args[0];
    if (typeof data === 'string') {
      const encoding = typeof args[2] === 'string' ? args[2] : 'utf8';
      return this.byteLength(data, encoding);
    }
    const dataBytes = this.byteLength(data, undefined);
    if (!dataBytes) return 0;
    const offset = typeof args[1] === 'number' ? args[1] : 0;
    const length = typeof args[2] === 'number' ? args[2] : dataBytes - offset;
    return Math.max(0, Math.min(length, dataBytes - offset));
  }

  private buffersByteLength(value: unknown): number {
    if (!Array.isArray(value)) return 0;
    return value.reduce((total, buffer) => total + this.byteLength(buffer, undefined), 0);
  }

  private originHintFor(targetPath: string | undefined, bytes: number): string | null | undefined {
    if (!targetPath || bytes <= 0 || this.ignoredPaths.has(targetPath)) return undefined;
    const window = this.windows.get(targetPath);
    if (!window) return bytes > this.thresholdBytes ? this.stackOrigin() ?? null : undefined;
    if (window.rollingBytes + bytes <= this.thresholdBytes) return undefined;
    return this.stackOrigin() ?? null;
  }

  private pathForTarget(target: unknown): string | undefined {
    try {
      if (typeof target === 'number') return this.pathsByDescriptor.get(target);
      if (typeof target === 'string') return path.resolve(target);
      if (Buffer.isBuffer(target)) return path.resolve(target.toString());
      if (target instanceof URL) return path.resolve(fileURLToPath(target));
    } catch {
      return undefined;
    }
    return undefined;
  }

  private stackOrigin(): string | null {
    const stack = new Error().stack;
    if (!stack) return null;
    for (const line of stack.split('\n').slice(1)) {
      const match = line.match(/\((.*):\d+:\d+\)$/) ?? line.match(/at (.*):\d+:\d+$/);
      const framePath = match?.[1]?.trim();
      if (!framePath || framePath.includes('FileWriteMonitor') || framePath.startsWith('node:')) continue;
      return path.basename(framePath).replace(/\.[^.]+$/, '');
    }
    return null;
  }
}
