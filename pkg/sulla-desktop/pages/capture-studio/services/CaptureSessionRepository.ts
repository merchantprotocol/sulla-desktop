// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface CaptureSessionManifest extends Record<string, unknown> {
  sessionId: string;
  startedAt: string;
  status: 'recording' | 'complete' | 'interrupted';
}

export interface StagedCaptureSession {
  sessionId: string;
  directory: string;
}

/** Owns the durable manifest format and writes it beside the session tracks. */
export class CaptureSessionManifestWriter {
  constructor(
    private readonly fileSystem: typeof fs = fs,
    private readonly pathModule: typeof path = path,
  ) {}

  write(directory: string, manifest: CaptureSessionManifest): void {
    const manifestPath = this.pathModule.join(directory, 'manifest.json');
    const temporaryPath = this.pathModule.join(directory, `.manifest-${ crypto.randomUUID() }.tmp`);
    this.fileSystem.writeFileSync(temporaryPath, JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    this.fileSystem.renameSync(temporaryPath, manifestPath);
  }
}

/** Stages an exclusive, hidden recording directory and publishes it only after finalization. */
export class CaptureSessionRepository {
  static readonly MAX_ID_ATTEMPTS = 32;
  static readonly IN_PROGRESS_DIRECTORY = '.in-progress';
  static readonly ACTIVE_OWNER_MARKER = '.active-owner-pid';

  constructor(
    private readonly capturesRoot: string,
    private readonly manifestWriter: CaptureSessionManifestWriter,
    private readonly fileSystem: typeof fs = fs,
    private readonly pathModule: typeof path = path,
    private readonly createSessionId: () => string = () => crypto.randomUUID().slice(0, 13),
    private readonly ownerProcessId?: number,
  ) {}

  begin(startedAt: string): StagedCaptureSession {
    this.fileSystem.mkdirSync(this.capturesRoot, { recursive: true, mode: 0o700 });
    const stagingRoot = this.pathModule.join(this.capturesRoot, CaptureSessionRepository.IN_PROGRESS_DIRECTORY);
    this.fileSystem.mkdirSync(stagingRoot, { recursive: true, mode: 0o700 });

    for (let attempt = 0; attempt < CaptureSessionRepository.MAX_ID_ATTEMPTS; attempt++) {
      // The 13-character UUID prefix carries 48 random bits. The exclusive mkdir
      // and final-path check make a collision retry rather than reuse a session.
      const sessionId = this.createSessionId();
      const finalDirectory = this.pathModule.join(this.capturesRoot, sessionId);
      const directory = this.pathModule.join(stagingRoot, sessionId);
      if (this.fileSystem.existsSync(finalDirectory) || this.fileSystem.existsSync(directory)) continue;

      try {
        this.fileSystem.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (this.errorCode(error) === 'EEXIST') continue;
        throw error;
      }

      if (this.ownerProcessId !== undefined) {
        if (!Number.isSafeInteger(this.ownerProcessId) || this.ownerProcessId <= 0) {
          throw new Error('Could not mark the Capture Studio session owner process.');
        }
        this.fileSystem.writeFileSync(
          this.pathModule.join(directory, CaptureSessionRepository.ACTIVE_OWNER_MARKER),
          String(this.ownerProcessId),
          { flag: 'wx', mode: 0o600 },
        );
      }

      this.manifestWriter.write(directory, {
        sessionId,
        startedAt,
        status: 'recording',
        duration: 0,
        durationMs: 0,
        totalBytes: 0,
        streams: [],
        events: [],
      });
      return { sessionId, directory };
    }

    throw new Error('Could not allocate a unique Capture Studio session directory.');
  }

  complete(session: StagedCaptureSession, manifest: CaptureSessionManifest): string {
    const finalDirectory = this.pathModule.join(this.capturesRoot, session.sessionId);
    if (this.fileSystem.existsSync(finalDirectory)) {
      throw new Error(`Capture session ${ session.sessionId } already exists; refusing to replace it.`);
    }

    this.manifestWriter.write(session.directory, { ...manifest, sessionId: session.sessionId, status: 'complete' });
    this.removeActiveOwnerMarker(session.directory);
    this.fileSystem.renameSync(session.directory, finalDirectory);
    return finalDirectory;
  }

  private removeActiveOwnerMarker(directory: string): void {
    try {
      this.fileSystem.unlinkSync(this.pathModule.join(directory, CaptureSessionRepository.ACTIVE_OWNER_MARKER));
    } catch (error) {
      if (this.errorCode(error) !== 'ENOENT') throw error;
    }
  }

  private errorCode(error: unknown): string | undefined {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  }
}

/** Preserves and publishes abandoned staged sessions as interrupted on next startup. */
export class CaptureSessionRecovery {
  constructor(
    private readonly capturesRoot: string,
    private readonly fileSystem: typeof fs = fs,
    private readonly pathModule: typeof path = path,
    private readonly manifestWriter: CaptureSessionManifestWriter = new CaptureSessionManifestWriter(fileSystem, pathModule),
    private readonly processIsAlive: (pid: number) => boolean = pid => CaptureSessionRecovery.isProcessAlive(pid),
    private readonly onSessionError: (sessionId: string, error: unknown) => void = (sessionId, error) => {
      console.warn(`[Capture Studio] could not recover interrupted session ${ sessionId }:`, error);
    },
  ) {}

  recover(): number {
    const stagingRoot = this.pathModule.join(this.capturesRoot, CaptureSessionRepository.IN_PROGRESS_DIRECTORY);
    if (!this.fileSystem.existsSync(stagingRoot)) return 0;

    let recovered = 0;
    for (const entry of this.fileSystem.readdirSync(stagingRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const stagingDirectory = this.pathModule.join(stagingRoot, entry.name);
        if (this.isOwnedByLiveProcess(stagingDirectory)) continue;
        const manifestPath = this.pathModule.join(stagingDirectory, 'manifest.json');
        const manifest = this.readOrPreserveManifest(manifestPath, stagingDirectory, entry.name);
        const recoveredId = this.availableRecoveredId(entry.name);
        this.manifestWriter.write(stagingDirectory, {
          ...manifest,
          sessionId: recoveredId,
          startedAt: typeof manifest.startedAt === 'string' ? manifest.startedAt : new Date().toISOString(),
          status: 'interrupted',
          interruptedAt: new Date().toISOString(),
        });
        this.removeActiveOwnerMarker(stagingDirectory);
        this.fileSystem.renameSync(stagingDirectory, this.pathModule.join(this.capturesRoot, recoveredId));
        recovered++;
      } catch (error) {
        try { this.onSessionError(entry.name, error) } catch (reportError) {
          console.warn(`[Capture Studio] could not report recovery failure for session ${ entry.name }:`, reportError);
        }
      }
    }
    return recovered;
  }

  private readOrPreserveManifest(manifestPath: string, sessionDirectory: string, sessionId: string): Record<string, unknown> {
    let value: unknown = undefined;
    try {
      value = JSON.parse(this.fileSystem.readFileSync(manifestPath, 'utf8')) as unknown;
    } catch { /* Preserve an unreadable marker below before writing a recovery manifest. */ }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return this.recoverMissingStreams(sessionDirectory, value as Record<string, unknown>);
    }

    if (this.fileSystem.existsSync(manifestPath)) {
      let suffix = 0;
      let preservedPath: string;
      do {
        suffix++;
        preservedPath = this.pathModule.join(this.pathModule.dirname(manifestPath), `manifest.unreadable-${ suffix }.json`);
      } while (this.fileSystem.existsSync(preservedPath));
      this.fileSystem.renameSync(manifestPath, preservedPath);
    }
    return this.recoverMissingStreams(sessionDirectory, { sessionId, startedAt: new Date().toISOString(), streams: [], events: [] });
  }

  private recoverMissingStreams(sessionDirectory: string, manifest: Record<string, unknown>): Record<string, unknown> {
    const rawStreams = Array.isArray(manifest.streams) ? manifest.streams : [];
    const declared = rawStreams.filter((stream): stream is Record<string, unknown> => !!stream && typeof stream === 'object' && !Array.isArray(stream));
    const existing = declared.map((stream): Record<string, unknown> | undefined => {
      const filename = stream.filename;
      if (typeof filename !== 'string') return undefined;
      const file = this.trackFileStat(sessionDirectory, filename);
      return file ? { ...stream, filename, bytes: file.size } : undefined;
    }).filter((stream): stream is Record<string, unknown> => !!stream);
    if (rawStreams.length > 0 && rawStreams.length === declared.length && existing.length === declared.length) return manifest;

    const discovered = this.enumerateTrackFiles(sessionDirectory);
    const byFilename = new Map(discovered.map(stream => [stream.filename, stream] as const));
    const streams = existing.map(stream => {
      const filename = stream.filename as string;
      const inferred = byFilename.get(filename);
      return inferred ? { ...inferred, ...stream, filename, bytes: inferred.bytes } : stream;
    });
    const included = new Set(streams.map(stream => stream.filename));
    for (const stream of discovered) if (!included.has(stream.filename)) streams.push(stream);

    return {
      ...manifest,
      streams,
      totalBytes: streams.reduce((total, stream) => total + (typeof stream.bytes === 'number' ? stream.bytes : 0), 0),
    };
  }

  private enumerateTrackFiles(sessionDirectory: string): Array<Record<string, unknown> & { filename: string; bytes: number }> {
    const streams: Array<Record<string, unknown> & { filename: string; bytes: number }> = [];
    for (const entry of this.fileSystem.readdirSync(sessionDirectory, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const file = this.trackFileStat(sessionDirectory, entry.name);
      if (!file) continue;
      const extension = this.pathModule.extname(entry.name).slice(1).toLowerCase();
      const basename = this.pathModule.basename(entry.name, this.pathModule.extname(entry.name));
      const match = basename.match(/^(screen|camera|mic|speaker|system-audio)(?:-([a-zA-Z0-9_-]+))?$/i);
      if (!match) continue;
      const prefix = match[1].toLowerCase();
      const suffix = match[2];
      const type = prefix === 'speaker' || prefix === 'system-audio' ? 'system-audio' : prefix;
      const defaultIds: Record<string, string> = { screen: 'screen', camera: 'cam', mic: 'mic', speaker: 'speaker', 'system-audio': 'system-audio' };
      streams.push({
        id: suffix || defaultIds[prefix],
        type,
        filename: entry.name,
        format: extension,
        bytes: file.size,
      });
    }
    return streams;
  }

  private trackFileStat(sessionDirectory: string, filename: string): fs.Stats | undefined {
    if (!filename || this.pathModule.basename(filename) !== filename) return undefined;
    try {
      const file = this.fileSystem.lstatSync(this.pathModule.join(sessionDirectory, filename));
      return file.isFile() && !file.isSymbolicLink() ? file : undefined;
    } catch (error) {
      if (CaptureSessionRecovery.errorCode(error) === 'ENOENT') return undefined;
      throw error;
    }
  }

  private isOwnedByLiveProcess(sessionDirectory: string): boolean {
    const marker = this.pathModule.join(sessionDirectory, CaptureSessionRepository.ACTIVE_OWNER_MARKER);
    if (!this.fileSystem.existsSync(marker)) return false;
    const pid = Number(this.fileSystem.readFileSync(marker, 'utf8').trim());
    return Number.isSafeInteger(pid) && pid > 0 && this.processIsAlive(pid);
  }

  private removeActiveOwnerMarker(directory: string): void {
    try {
      this.fileSystem.unlinkSync(this.pathModule.join(directory, CaptureSessionRepository.ACTIVE_OWNER_MARKER));
    } catch (error) {
      if (CaptureSessionRecovery.errorCode(error) !== 'ENOENT') throw error;
    }
  }

  private static isProcessAlive(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return CaptureSessionRecovery.errorCode(error) === 'EPERM';
    }
  }

  private static errorCode(error: unknown): string | undefined {
    return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : undefined;
  }

  private availableRecoveredId(sessionId: string): string {
    if (!this.fileSystem.existsSync(this.pathModule.join(this.capturesRoot, sessionId))) return sessionId;
    for (let attempt = 1; attempt <= CaptureSessionRepository.MAX_ID_ATTEMPTS; attempt++) {
      const candidate = `${ sessionId }-interrupted-${ attempt }`;
      if (!this.fileSystem.existsSync(this.pathModule.join(this.capturesRoot, candidate))) return candidate;
    }
    throw new Error(`Could not reserve a recovery directory for interrupted session ${ sessionId }.`);
  }
}
