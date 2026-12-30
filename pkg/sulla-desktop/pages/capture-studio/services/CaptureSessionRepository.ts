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

  constructor(
    private readonly capturesRoot: string,
    private readonly manifestWriter: CaptureSessionManifestWriter,
    private readonly fileSystem: typeof fs = fs,
    private readonly pathModule: typeof path = path,
    private readonly createSessionId: () => string = () => crypto.randomUUID().slice(0, 13),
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
    this.fileSystem.renameSync(session.directory, finalDirectory);
    return finalDirectory;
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
  ) {}

  recover(): number {
    const stagingRoot = this.pathModule.join(this.capturesRoot, CaptureSessionRepository.IN_PROGRESS_DIRECTORY);
    if (!this.fileSystem.existsSync(stagingRoot)) return 0;

    let recovered = 0;
    for (const entry of this.fileSystem.readdirSync(stagingRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const stagingDirectory = this.pathModule.join(stagingRoot, entry.name);
      const manifestPath = this.pathModule.join(stagingDirectory, 'manifest.json');
      const manifest = this.readOrPreserveManifest(manifestPath, entry.name);
      const recoveredId = this.availableRecoveredId(entry.name);
      this.manifestWriter.write(stagingDirectory, {
        ...manifest,
        sessionId: recoveredId,
        startedAt: typeof manifest.startedAt === 'string' ? manifest.startedAt : new Date().toISOString(),
        status: 'interrupted',
        interruptedAt: new Date().toISOString(),
      });
      this.fileSystem.renameSync(stagingDirectory, this.pathModule.join(this.capturesRoot, recoveredId));
      recovered++;
    }
    return recovered;
  }

  private readOrPreserveManifest(manifestPath: string, sessionId: string): Record<string, unknown> {
    try {
      const value = JSON.parse(this.fileSystem.readFileSync(manifestPath, 'utf8')) as unknown;
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch { /* Preserve an unreadable marker below before writing a recovery manifest. */ }

    if (this.fileSystem.existsSync(manifestPath)) {
      let suffix = 0;
      let preservedPath: string;
      do {
        suffix++;
        preservedPath = this.pathModule.join(this.pathModule.dirname(manifestPath), `manifest.unreadable-${ suffix }.json`);
      } while (this.fileSystem.existsSync(preservedPath));
      this.fileSystem.renameSync(manifestPath, preservedPath);
    }
    return { sessionId, startedAt: new Date().toISOString(), streams: [], events: [] };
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
