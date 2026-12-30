// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path/posix';
import { MediaOutputService } from './MediaOutputService';
import { VideoContainerExecutionError } from './MediaCommandRunner';
import { ProbeService } from './ProbeService';

interface CaptureStream {
  id?: string;
  type?: string;
  filename?: string;
  format?: string;
  startOffset?: number;
  bytes?: number;
  mime?: string;
  bitrate?: number;
}

export class CaptureSessionRepository {
  constructor(
    private readonly probes = new ProbeService(),
    private readonly files = new MediaOutputService(),
  ) {}

  async findManifest(videoPath: string, explicit?: string): Promise<{ path: string; manifest: any } | undefined> {
    if (explicit) {
      const resolved = await this.files.resolvePath(explicit);
      return { path: resolved, manifest: await this.readManifest(resolved) };
    }
    const resolvedVideo = await this.files.resolvePath(videoPath);
    for (const candidate of this.sidecarCandidates(resolvedVideo)) {
      try { return { path: candidate, manifest: await this.readManifest(candidate) }; } catch (error) {
        if (error instanceof VideoContainerExecutionError) throw error;
      }
    }
    let directory = path.dirname(resolvedVideo);
    for (let depth = 0; depth < 5; depth += 1) {
      const candidate = path.join(directory, 'manifest.json');
      try { return { path: candidate, manifest: await this.readManifest(candidate) }; } catch (error) {
        if (error instanceof VideoContainerExecutionError) throw error;
        /* keep looking in parent session directories */
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return undefined;
  }

  /** Flat Recordings layout: "<name>.mp4" (or "<name>-camera.webm") sits beside "<name>.capture.json". */
  private sidecarCandidates(videoPath: string): string[] {
    const stem = path.join(path.dirname(videoPath), path.basename(videoPath).replace(/\.[^.]+$/, ''));
    const base = stem.replace(/-(?:camera|screen|mic|system-audio)$/, '');
    return [...new Set([`${ stem }.capture.json`, `${ base }.capture.json`])];
  }

  async readManifest(file: string): Promise<any> {
    try { return JSON.parse(await this.files.readFile(file)); } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      throw new Error(`Cannot read capture manifest ${ file }: ${ error instanceof Error ? error.message : String(error) }`);
    }
  }

  async list(root = '/mnt/sulla-files/Recordings', limit = 100, includeLegacy = true, includeEvents = false): Promise<Record<string, unknown>[]> {
    const resolvedRoot = await this.files.resolvePath(root);
    const entries = await this.files.readdir(resolvedRoot).catch(error => {
      if (error instanceof VideoContainerExecutionError) throw error;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new Error(`Cannot list recordings at ${ resolvedRoot }: ${ (error as Error).message }`);
    });
    const sessions: Array<{ startedAt: string; modifiedAt: number; id: string; item: Record<string, unknown> }> = [];
    for (const entry of entries) {
      const entryPath = path.join(resolvedRoot, entry.name);
      if (!entry.isDirectory) continue;
      if (entry.name === '.in-progress') {
        const staged = await this.readdirOrEmpty(entryPath);
        for (const child of staged.filter(item => item.isDirectory)) {
          const candidate = await this.readSession(path.join(entryPath, child.name), child.name, includeEvents);
          if (candidate) sessions.push(candidate);
        }
      } else {
        const candidate = await this.readSession(entryPath, entry.name, includeEvents);
        if (candidate) sessions.push(candidate);
      }
    }
    if (includeLegacy) sessions.push(...await this.readLegacy(resolvedRoot));
    sessions.sort((left, right) => Date.parse(right.startedAt) - Date.parse(left.startedAt) || right.modifiedAt - left.modifiedAt || right.id.localeCompare(left.id));
    return sessions.slice(0, Math.max(0, Math.min(500, limit))).map(({ item }) => item);
  }

  private async readSession(directory: string, id: string, includeEvents: boolean): Promise<{ startedAt: string; modifiedAt: number; id: string; item: Record<string, unknown> } | undefined> {
    const manifestPath = path.join(directory, 'manifest.json');
    const directoryInfo = await this.statOrUndefined(directory);
    if (!directoryInfo) return undefined;
    let manifest: any;
    try { manifest = await this.readManifest(manifestPath); } catch {
      const entries = (await this.readdirOrEmpty(directory)).map(entry => entry.name);
      const tracks = entries.filter(name => /\.(?:mp4|webm|wav|m4a|mp3)$/i.test(name));
      const unreadableManifestFile = entries.find(name => /^manifest\.unreadable-\d+\.json$/.test(name));
      const inProgress = directory.split(path.sep).includes('.in-progress');
      if (!tracks.length && !unreadableManifestFile) return undefined;
      const streams = inProgress
        ? tracks.map(name => ({ type: this.typeFromFilename(name), path: path.join(directory, name) }))
        : await Promise.all(tracks.map(name => this.stream(path.join(directory, name), name, {})));
      const item = { sessionId: id, name: id, status: inProgress ? 'in_progress' : 'interrupted', startedAt: new Date(directoryInfo.mtimeMs).toISOString(), duration: undefined, streams, manifest: unreadableManifestFile ? path.join(directory, unreadableManifestFile) : undefined, eventCounts: {} };
      return { startedAt: String(item.startedAt), modifiedAt: directoryInfo.mtimeMs, id, item };
    }
    const declared: CaptureStream[] = Array.isArray(manifest.streams) ? manifest.streams : [];
    const inProgress = manifest.status === 'recording' || directory.split(path.sep).includes('.in-progress');
    const streams: Array<Record<string, unknown>> = inProgress
      ? declared.map(stream => ({ type: stream.type || this.typeFromFilename(stream.filename || stream.id || 'track'), path: path.join(directory, stream.filename || ''), format: stream.format, startOffset: Number(stream.startOffset || 0), bytes: stream.bytes }))
      : await Promise.all(declared.map(stream => this.stream(path.join(directory, stream.filename || ''), stream.filename || stream.id || 'track', stream)));
    const missingTracks = streams.some(stream => stream.missing === true);
    const manifestFiles = await this.readdirOrEmpty(directory);
    const unreadableManifest = manifestFiles.some(entry => /^manifest\.unreadable-\d+\.json$/.test(entry.name));
    const status = inProgress ? 'in_progress' : missingTracks ? 'deleted-missing-tracks' : manifest.status === 'interrupted' || unreadableManifest ? 'interrupted' : 'complete';
    const events = Array.isArray(manifest.events) ? manifest.events : [];
    const eventCounts: Record<string, number> = {};
    for (const event of events) eventCounts[String(event.type || 'unknown')] = (eventCounts[String(event.type || 'unknown')] || 0) + 1;
    const manifestStartedAt = String(manifest.startedAt || '');
    const startedAt = Number.isFinite(Date.parse(manifestStartedAt)) ? manifestStartedAt : new Date(directoryInfo.mtimeMs).toISOString();
    const item: Record<string, unknown> = {
      sessionId: String(manifest.sessionId || id), name: String(manifest.name || id), status, startedAt,
      duration: Number(manifest.duration ?? Number(manifest.durationMs) / 1000) || undefined,
      streams, manifest: manifestPath, eventCounts,
    };
    if (includeEvents) item.events = events;
    return { startedAt, modifiedAt: directoryInfo.mtimeMs, id: String(item.sessionId), item };
  }

  /** Legacy flat copies are named "Recording YYYY-MM-DD at HH.mm.ss"; their file mtime is the import time, so prefer the name. */
  private legacyNameStartedAt(base: string): string | undefined {
    const match = /^Recording (\d{4})-(\d{2})-(\d{2}) at (\d{2})\.(\d{2})\.(\d{2})/.exec(base);
    if (!match) return undefined;
    const [, year, month, day, hour, minute, second] = match.map(Number);
    const parsed = new Date(year, month - 1, day, hour, minute, second);
    return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined;
  }

  private async readLegacy(root: string): Promise<Array<{ startedAt: string; modifiedAt: number; id: string; item: Record<string, unknown> }>> {
    const files = await this.readdirOrEmpty(root);
    const seen = new Set<string>();
    const result: Array<{ startedAt: string; modifiedAt: number; id: string; item: Record<string, unknown> }> = [];
    for (const entry of files) {
      if (!entry.isFile || !/^Recording .+\.(?:mp4|webm|wav|m4a|mp3)$/i.test(entry.name)) continue;
      const withoutTrack = entry.name.replace(/-(?:mic|camera|speaker|system-audio)\.[^.]+$/i, '');
      const base = withoutTrack === entry.name ? entry.name.replace(/\.[^.]+$/, '') : withoutTrack;
      if (seen.has(base)) continue;
      seen.add(base);
      const capturePath = path.join(root, `${ base }.capture.json`);
      let capture: any;
      try { capture = await this.readManifest(capturePath); } catch (error) {
        if (error instanceof VideoContainerExecutionError) throw error;
        capture = {};
      }
      const related = files.filter(item => item.isFile && (/^\.[^.]+$/.test(item.name.slice(base.length)) && item.name.startsWith(base) || item.name.startsWith(`${ base }-`)) && /\.(?:mp4|webm|wav|m4a|mp3)$/i.test(item.name));
      const streams = await Promise.all(related.map(item => {
        const lower = item.name.toLowerCase();
        const type = lower.includes('-mic.') ? 'mic' : lower.includes('-speaker.') ? 'speaker' : lower.includes('-camera.') ? 'camera' : 'screen';
        return this.stream(path.join(root, item.name), item.name, (capture.streams || []).find((stream: any) => stream.filename === item.name) || { type });
      }));
      const info = await this.statOrUndefined(path.join(root, entry.name));
      if (!info) continue;
      const startedAt = String(capture.startedAt || this.legacyNameStartedAt(base) || new Date(info.mtimeMs).toISOString());
      const sessionId = capture.sessionId || capture.originalSessionId || capture.original?.sessionId;
      const item = { sessionId, name: base, status: 'complete', startedAt, duration: capture.duration, streams, manifest: capturePath, eventCounts: {} };
      result.push({ startedAt, modifiedAt: info.mtimeMs, id: String(sessionId || base), item });
    }
    return result;
  }

  private async stream(file: string, filename: string, declared: CaptureStream): Promise<Record<string, unknown>> {
    const base: Record<string, unknown> = { type: declared.type || this.typeFromFilename(filename), path: file, format: declared.format, startOffset: Number(declared.startOffset || 0), bytes: declared.bytes };
    try {
      await this.files.validateInput(file, 'recording track');
    } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      return { ...base, missing: true };
    }
    try {
      const info = await this.probes.inspect(file, false);
      const video = info.streams.find(stream => stream.type === 'video');
      const audio = info.streams.find(stream => stream.type === 'audio');
      return { ...base, codec: video?.codec || audio?.codec, resolution: video ? `${ video.width }x${ video.height }` : undefined, sampleRate: audio?.sampleRate, bytes: (await this.files.stat(file)).size };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (error instanceof VideoContainerExecutionError) throw error;
      if (/agent image too old; rebuild ghcr\.io\/praxeic\/sulla-agent/.test(message)) throw error;
      return { ...base, probeError: message };
    }
  }

  private typeFromFilename(name: string): string {
    const lower = name.toLowerCase();
    if (lower.includes('mic')) return 'mic';
    if (lower.includes('speaker')) return 'speaker';
    if (lower.includes('camera')) return 'camera';
    return 'screen';
  }

  private async readdirOrEmpty(directory: string) {
    try { return await this.files.readdir(directory); } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      return [];
    }
  }

  private async statOrUndefined(file: string) {
    try { return await this.files.stat(file); } catch (error) {
      if (error instanceof VideoContainerExecutionError) throw error;
      return undefined;
    }
  }
}
