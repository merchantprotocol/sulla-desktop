// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const MAX_SNAPSHOT_PATHS = 32;
const MAX_PROCESSES_TO_SCAN = 8_192;
const MAX_DESCRIPTORS_TO_SCAN = 65_536;
const MAX_SNAPSHOT_DURATION_MS = 2_000;

export interface DiagnosticLogPathSafety {
  hasOpenDescriptor(filePath: string, refresh?: boolean): boolean | undefined;
  /** Refresh each distinct process/lsof scope once for a bounded unlink batch. */
  refreshOpenDescriptorSnapshots?(filePaths: readonly string[]): boolean;
  isMountedPath(rootPath: string, candidatePath: string): boolean | undefined;
}

/** Filesystem-specific liveness checks; inability to prove safety is represented as undefined. */
export class ProcessDiagnosticLogPathSafety implements DiagnosticLogPathSafety {
  private readonly descriptorSnapshots = new Map<string, { scannedPaths: Set<string>; openPaths: Set<string> | undefined }>();

  constructor(private readonly fileSystem: typeof fs = fs) {}

  hasOpenDescriptor(filePath: string, refresh = false): boolean | undefined {
    const absolute = path.resolve(filePath);
    const scopeRoot = this.scopeRoot(absolute);
    const existing = this.descriptorSnapshots.get(scopeRoot);
    if (refresh || !existing?.scannedPaths.has(absolute)) {
      this.refreshOpenDescriptorSnapshots([absolute]);
    }
    const snapshot = this.descriptorSnapshots.get(scopeRoot);
    return snapshot?.scannedPaths.has(absolute) ? snapshot.openPaths?.has(absolute)
      ?? (snapshot.openPaths === undefined ? undefined : false) : undefined;
  }

  refreshOpenDescriptorSnapshots(filePaths: readonly string[]): boolean {
    const pathsByScope = new Map<string, string[]>();
    const uniquePaths = new Set(filePaths.map(filePath => path.resolve(filePath)));
    if (uniquePaths.size > MAX_SNAPSHOT_PATHS) return false;
    for (const absolute of uniquePaths) {
      const scopeRoot = this.scopeRoot(absolute);
      const paths = pathsByScope.get(scopeRoot) ?? [];
      paths.push(absolute);
      pathsByScope.set(scopeRoot, paths);
    }
    let complete = true;
    for (const [scopeRoot, scopePaths] of pathsByScope) {
      const openPaths = process.platform === 'linux' ? this.linuxDescriptorSnapshot(scopeRoot)
        : process.platform === 'darwin' ? this.macDescriptorSnapshot(scopePaths) : undefined;
      this.descriptorSnapshots.set(scopeRoot, { scannedPaths: new Set(scopePaths), openPaths });
      if (openPaths === undefined) complete = false;
    }
    return complete;
  }

  private scopeRoot(absolute: string): string {
    const marker = `${ path.sep }.sulla-diagnostic-segments${ path.sep }`;
    const markerIndex = absolute.lastIndexOf(marker);
    return markerIndex >= 0
      ? path.join(absolute.slice(0, markerIndex), '.sulla-diagnostic-segments')
      : path.dirname(absolute);
  }

  isMountedPath(rootPath: string, candidatePath: string): boolean | undefined {
    if (process.platform === 'linux') {
      try {
        const root = path.resolve(rootPath);
        const candidate = path.resolve(candidatePath);
        const rootPrefix = root === path.parse(root).root ? root : `${ root }${ path.sep }`;
        if (candidate !== root && !candidate.startsWith(rootPrefix)) return undefined;
        const mountPoints = this.fileSystem.readFileSync('/proc/self/mountinfo', 'utf8').split('\n')
          .map(line => line.split(' ')[4]).filter((value): value is string => Boolean(value))
          .map(value => value.replace(/\\([0-7]{3})/g, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8))));
        // A mount containing the configured root is legitimate. Only a mount
        // boundary crossed strictly below that root is an escape.
        return mountPoints.some(mountPoint => mountPoint !== root
          && mountPoint.startsWith(rootPrefix)
          && (candidate === mountPoint || candidate.startsWith(`${ mountPoint }${ path.sep }`)));
      } catch {
        return undefined;
      }
    }
    // On macOS, a root may itself live on a mounted volume. Reject only
    // device boundaries crossed below that configured root.
    if (process.platform === 'darwin') {
      const root = path.resolve(rootPath);
      const candidate = path.resolve(candidatePath);
      const rootPrefix = root === path.parse(root).root ? root : `${ root }${ path.sep }`;
      if (candidate !== root && !candidate.startsWith(rootPrefix)) return undefined;
      try {
        let current = candidate;
        while (current !== root) {
          const parent = path.dirname(current);
          if (this.fileSystem.lstatSync(current).dev !== this.fileSystem.lstatSync(parent).dev) return true;
          if (parent === current || !current.startsWith(rootPrefix)) return undefined;
          current = parent;
        }
        // A mount at the configured root is a valid containing filesystem.
        return false;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }

  private linuxDescriptorSnapshot(segmentsRoot: string): Set<string> | undefined {
    const uid = process.getuid?.();
    if (uid === undefined) return undefined;
    const startedAt = Date.now();
    const openPaths = new Set<string>();
    try {
      const pids = this.fileSystem.readdirSync('/proc').filter(pid => /^\d+$/.test(pid));
      if (pids.length > MAX_PROCESSES_TO_SCAN || Date.now() - startedAt > MAX_SNAPSHOT_DURATION_MS) return undefined;
      let descriptorsScanned = 0;
      let descriptorChecks = 0;
      for (const pid of pids) {
        if (Date.now() - startedAt > MAX_SNAPSHOT_DURATION_MS) return undefined;
        const processPath = `/proc/${ pid }`;
        try {
          if (this.fileSystem.lstatSync(processPath).uid !== uid) continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
          return undefined;
        }
        let descriptors: string[];
        try { descriptors = this.fileSystem.readdirSync(`${ processPath }/fd`) } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'ENOENT') continue;
          return undefined;
        }
        descriptorsScanned += descriptors.length;
        if (descriptorsScanned > MAX_DESCRIPTORS_TO_SCAN || Date.now() - startedAt > MAX_SNAPSHOT_DURATION_MS) return undefined;
        for (const descriptor of descriptors) {
          if ((++descriptorChecks & 0x7f) === 0 && Date.now() - startedAt > MAX_SNAPSHOT_DURATION_MS) return undefined;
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

  private macDescriptorSnapshot(filePaths: readonly string[]): Set<string> | undefined {
    if (filePaths.length === 0) return new Set();
    try {
      // Pass only this bounded candidate batch. `+D` recursively walks the
      // entire topic tree and can turn one expiry batch into an unbounded scan.
      const output = execFileSync('/usr/sbin/lsof', ['-nP', '-F', 'n', ...filePaths], {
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

