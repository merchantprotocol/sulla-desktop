// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export interface DiagnosticLogPathSafety {
  hasOpenDescriptor(filePath: string, refresh?: boolean): boolean | undefined;
  isMountedPath(rootPath: string, candidatePath: string): boolean | undefined;
}

/** Filesystem-specific liveness checks; inability to prove safety is represented as undefined. */
export class ProcessDiagnosticLogPathSafety implements DiagnosticLogPathSafety {
  private readonly descriptorSnapshots = new Map<string, { capturedAt: number; paths: Set<string> | undefined }>();

  constructor(private readonly fileSystem: typeof fs = fs) {}

  hasOpenDescriptor(filePath: string, refresh = false): boolean | undefined {
    const absolute = path.resolve(filePath);
    const marker = `${ path.sep }.sulla-diagnostic-segments${ path.sep }`;
    const markerIndex = absolute.lastIndexOf(marker);
    const scopeRoot = markerIndex >= 0
      ? path.join(absolute.slice(0, markerIndex), '.sulla-diagnostic-segments')
      : path.dirname(absolute);
    const existing = this.descriptorSnapshots.get(scopeRoot);
    if (refresh || !existing || Date.now() - existing.capturedAt > 5_000) {
      const paths = process.platform === 'linux' ? this.linuxDescriptorSnapshot(scopeRoot)
        : process.platform === 'darwin' ? this.macDescriptorSnapshot(scopeRoot) : undefined;
      this.descriptorSnapshots.set(scopeRoot, { capturedAt: Date.now(), paths });
    }
    return this.descriptorSnapshots.get(scopeRoot)?.paths?.has(absolute)
      ?? (this.descriptorSnapshots.get(scopeRoot)?.paths === undefined ? undefined : false);
  }

  isMountedPath(rootPath: string, candidatePath: string): boolean | undefined {
    if (process.platform === 'linux') {
      try {
        const mountPoints = this.fileSystem.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
          .map(line => line.split(' ')[4]).filter((value): value is string => Boolean(value))
          .map(value => value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8))));
        const paths = [path.resolve(rootPath), path.resolve(candidatePath)];
        return mountPoints.some(mountPoint => mountPoint !== '/' && paths.some(value => value === mountPoint || value.startsWith(`${ mountPoint }${ path.sep }`)));
      } catch {
        return undefined;
      }
    }
    // On macOS, reject user-mounted volumes and any nested filesystem device change.
    if (process.platform === 'darwin') {
      const root = path.resolve(rootPath);
      const candidate = path.resolve(candidatePath);
      if (root === '/Volumes' || root.startsWith('/Volumes/') || candidate === '/Volumes' || candidate.startsWith('/Volumes/')) return true;
      try {
        let current = candidate;
        while (current !== root) {
          const parent = path.dirname(current);
          if (this.fileSystem.lstatSync(current).dev !== this.fileSystem.lstatSync(parent).dev) return true;
          if (parent === current || !current.startsWith(`${ root }${ path.sep }`)) return undefined;
          current = parent;
        }
        const parent = path.dirname(root);
        return this.fileSystem.lstatSync(root).dev !== this.fileSystem.lstatSync(parent).dev;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private linuxDescriptorSnapshot(segmentsRoot: string): Set<string> | undefined {
    const uid = process.getuid?.();
    if (uid === undefined) return undefined;
    const openPaths = new Set<string>();
    try {
      for (const pid of this.fileSystem.readdirSync('/proc')) {
        if (!/^\d+$/.test(pid)) continue;
        const processPath = `/proc/${ pid }`;
        try {
          if (this.fileSystem.lstatSync(processPath).uid !== uid) continue;
        } catch { continue }
        let descriptors: string[];
        try { descriptors = this.fileSystem.readdirSync(`${ processPath }/fd`) } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') continue;
          return undefined;
        }
        for (const descriptor of descriptors) {
          try {
            const target = this.fileSystem.readlinkSync(`${ processPath }/fd/${ descriptor }`).replace(/ \(deleted\)$/, '');
            const absolute = path.resolve(target);
            if (absolute === segmentsRoot || absolute.startsWith(`${ segmentsRoot }${ path.sep }`)) openPaths.add(absolute);
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'ENOENT') return undefined;
          }
        }
      }
      return openPaths;
    } catch {
      return undefined;
    }
  }

  private macDescriptorSnapshot(segmentsRoot: string): Set<string> | undefined {
    try {
      const output = execFileSync('/usr/sbin/lsof', ['-nP', '-F', 'n', '+D', segmentsRoot], {
        encoding: 'utf8', timeout: 2_000, maxBuffer: 64 * 1024, stdio: ['ignore', 'pipe', 'pipe'],
      });
      return new Set(output.split('\n').filter(line => line.startsWith('n')).map(line => path.resolve(line.slice(1))));
    } catch (error) {
      const failure = error as NodeJS.ErrnoException & { status?: number; stdout?: string | Buffer; stderr?: string | Buffer };
      if (failure.status === 1 && String(failure.stdout ?? '').trim() === '' && String(failure.stderr ?? '').trim() === '') return new Set();
      return undefined;
    }
  }
}
