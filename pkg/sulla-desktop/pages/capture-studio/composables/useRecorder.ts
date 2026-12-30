// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Composable — record active streams to disk as separate files.
 *
 * Uses MediaRecorder per stream, writes chunks directly to disk via
 * fs.createWriteStream (nodeIntegration enabled). No IPC for media data.
 *
 * Output: ~/sulla/captures/{sessionId}/ with manifest.json
 */

import { ref, onUnmounted } from 'vue';
import paths from '@pkg/utils/paths';

import { SpeakerCaptureIntegrity } from '../services/SpeakerCaptureIntegrity';
import { RecorderChunkQueue } from '../services/RecorderChunkQueue';
import { CaptureSessionManifestWriter, CaptureSessionRepository, type StagedCaptureSession } from '../services/CaptureSessionRepository';
import { RecordingEncoderPolicy, type RecordingContainer, type RecordingEncoderSelection } from '../services/RecordingEncoderPolicy';
import type { QualityPreset } from './useMediaSources';

const fs = require('fs');
const path = require('path');


interface StreamEntry {
  id:           string;
  type:         'screen' | 'camera' | 'mic' | 'system-audio';
  filename:     string;
  stream:       MediaStream;
  recorder:     MediaRecorder;
  writeStream:  any; // fs.WriteStream
  startOffset:  number;
  bytesWritten: number;
  chunkQueue: RecorderChunkQueue;
  finalized: boolean;
  mimeType?: string;
  videoBitsPerSecond?: number;
  container?: RecordingContainer;
}

interface ExternalStreamEntry {
  id:              string;
  type:            string;
  filename:        string;
  startOffset:     number;
  format:          string;
  getBytesWritten: () => number;
}

const STREAM_FILENAMES: Record<StreamEntry['type'], string> = {
  screen:         'screen.webm',
  camera:         'camera.webm',
  mic:            'mic.webm',
  'system-audio': 'speaker.webm',
};

/** Keep historic primary filenames and give every additional video source its own file. */
export function recordingFilename(type: StreamEntry['type'], id: string, container: RecordingContainer = 'webm'): string {
  const base = (type !== 'screen' || id === 'screen') && (type !== 'camera' || id === 'cam')
    ? STREAM_FILENAMES[type]
    : `${ type }-${ id.replace(/[^a-zA-Z0-9_-]/g, '_') || 'extra' }.webm`;
  return container === 'webm' ? base : base.replace(/\.webm$/, `.${ container }`);
}

export interface RecorderManifestStream {
  id: string; type: string; filename: string; format: string; startOffset: number; bytes: number;
  mimeType?: string; videoBitsPerSecond?: number;
}

export function toRecorderManifestStream(entry: Pick<StreamEntry, 'id' | 'type' | 'filename' | 'startOffset' | 'bytesWritten' | 'mimeType' | 'videoBitsPerSecond' | 'container'>): RecorderManifestStream {
  const manifestStream: RecorderManifestStream = {
    id: entry.id, type: entry.type, filename: entry.filename,
    format: entry.container ?? 'webm', startOffset: Math.round(entry.startOffset), bytes: entry.bytesWritten,
  };
  if (entry.mimeType && entry.videoBitsPerSecond !== undefined) {
    manifestStream.mimeType = entry.mimeType;
    manifestStream.videoBitsPerSecond = entry.videoBitsPerSecond;
  }
  return manifestStream;
}

export interface CaptureEvent {
  type:    'click' | 'keystroke' | 'window-focus' | 'scroll';
  time:    number; // ms since session start
  x?:      number;
  y?:      number;
  button?: string;
  key?:    string;
  label?:  string;
  app?:    string;
  title?:  string;
  bounds?: { x: number; y: number; width: number; height: number };
}

function pickAudioMimeType(): string {
  if (MediaRecorder.isTypeSupported('audio/webm;codecs=opus')) return 'audio/webm;codecs=opus';
  return 'audio/webm';
}

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
}

export function useRecorder(
  optionsOrIntegrity: { manageUnmount?: boolean; fileSystem?: any; capturesDir?: string; encoderPolicy?: RecordingEncoderPolicy; sessionRepository?: CaptureSessionRepository } | SpeakerCaptureIntegrity = {},
  injectedIntegrity?: SpeakerCaptureIntegrity,
) {
  const options = optionsOrIntegrity instanceof SpeakerCaptureIntegrity ? {} : optionsOrIntegrity;
  const integrity = optionsOrIntegrity instanceof SpeakerCaptureIntegrity
    ? optionsOrIntegrity
    : injectedIntegrity ?? new SpeakerCaptureIntegrity();
  const isRecording = ref(false);
  const sessionId = ref('');
  const elapsedSeconds = ref(0);
  const bytesWritten = ref(0);
  const diskDisplay = ref('0 B');
  const error = ref<string | null>(null);
  const recordingFs = options.fileSystem ?? fs;
  const capturesRoot = options.capturesDir ?? path.join(paths.sullaHome, 'captures');
  const sessionRepository = options.sessionRepository ?? new CaptureSessionRepository(
    capturesRoot,
    new CaptureSessionManifestWriter(recordingFs, path),
    recordingFs,
    path,
  );
  const encoderPolicy = options.encoderPolicy ?? new RecordingEncoderPolicy();

  let sessionDir = '';
  let stagedSession: StagedCaptureSession | undefined;
  let entries: StreamEntry[] = [];
  let stopping: Promise<string> | undefined;
  let externalEntries: ExternalStreamEntry[] = [];
  const sourceFinalizations = new Map<string, Promise<boolean>>();
  let captureEvents: CaptureEvent[] = [];
  let timerInterval: ReturnType<typeof setInterval> | null = null;
  let sessionStartTime = 0;
  let sessionStartedAtEpochMs = 0;

  /**
   * Start recording all provided streams to disk.
   */
  function startSession(streams: {
    id:       string;
    type:     'screen' | 'camera' | 'mic' | 'system-audio';
    stream:   MediaStream;
    quality?: QualityPreset;
  }[]): string {
    if (isRecording.value || stopping) {
      error.value = 'A recording session is already active';
      return '';
    }

    error.value = null;
    const startedAtEpochMs = Date.now();

    try {
      stagedSession = sessionRepository.begin(new Date(startedAtEpochMs).toISOString());
      sessionId.value = stagedSession.sessionId;
      sessionDir = stagedSession.directory;
    } catch (e: any) {
      error.value = `Failed to create capture directory: ${ e.message }`;
      console.error('[useRecorder]', error.value);
      return '';
    }

    entries = [];
    bytesWritten.value = 0;
    diskDisplay.value = '0 B';

    // Phase 1: Create all write streams, MediaRecorders, and wire handlers BEFORE starting any.
    // This ensures all .start() calls happen in the same tick with zero stagger.
    const prepared: { entry: StreamEntry; recorder: MediaRecorder; ws: any; encoding?: RecordingEncoderSelection }[] = [];

    for (const src of streams) {
      const videoTrack = src.stream.getVideoTracks()[0];
      const encoding = videoTrack
        ? encoderPolicy.select(videoTrack, src.type === 'screen' ? 'screen' : 'camera', src.quality ?? 'auto', src.stream.getAudioTracks().length > 0)
        : undefined;
      let mimeType = encoding?.mimeType ?? pickAudioMimeType();
      let container: RecordingContainer = encoding?.container ?? 'webm';

      let recorder: MediaRecorder | undefined;
      // Try the selected encoder, then the next supported one for this frame size if the constructor rejects it.
      for (let attempt = 0; attempt < 5 && !recorder; attempt++) {
        try {
          const recorderOpts: MediaRecorderOptions = { mimeType };
          if (encoding) recorderOpts.videoBitsPerSecond = encoding.videoBitsPerSecond;
          recorder = new MediaRecorder(src.stream, recorderOpts);
        } catch (e: any) {
          const next = encoding ? encoderPolicy.fallbackAfter(mimeType, encoding.width, encoding.height, src.stream.getAudioTracks().length > 0, encoding.frameRate) : undefined;
          console.error(`[useRecorder] Failed to create MediaRecorder for ${ src.type } with ${ mimeType }:`, e.message);
          if (!next) break;
          mimeType = next.mimeType;
          container = next.container;
        }
      }
      if (!recorder) continue;

      const filename = recordingFilename(src.type, src.id, container);
      const filePath = path.join(sessionDir, filename);

      let ws: any;
      try {
        ws = recordingFs.createWriteStream(filePath);
      } catch (e: any) {
        console.error(`[useRecorder] Failed to create write stream for ${ filename }:`, e.message);
        continue;
      }
      const activeRecorder: MediaRecorder = recorder;

      ws.on('error', (e: any) => {
        console.error(`[useRecorder] Write stream error for ${ filename }:`, e.message);
        error.value = `Disk write error: ${ e.message }`;
      });

      const entry: StreamEntry = {
        id:           src.id,
        type:         src.type,
        filename,
        stream:       src.stream,
        recorder:     activeRecorder,
        writeStream:  ws,
        startOffset:  0,
        bytesWritten: 0,
        chunkQueue: new RecorderChunkQueue(),
        finalized: false,
        container,
        ...(encoding ? { mimeType, videoBitsPerSecond: encoding.videoBitsPerSecond } : {}),
      };

      activeRecorder.ondataavailable = (e: BlobEvent) => {
        if (e.data.size > 0) {
          entry.chunkQueue.enqueue(async() => {
            const buffer = Buffer.from(await e.data.arrayBuffer());
            if (ws.destroyed || ws.errored) throw ws.errored || new Error(`Recording stream closed before chunk write: ${ filename }`);
            await new Promise<void>((resolve, reject) => {
              ws.write(buffer, (error: Error | null | undefined) => error ? reject(error) : resolve());
            });
            entry.bytesWritten += buffer.length;
            bytesWritten.value = entries.reduce((sum, en) => sum + en.bytesWritten, 0);
            diskDisplay.value = formatBytes(bytesWritten.value);
          });
          void entry.chunkQueue.flush().catch(err => {
            error.value = `Recording chunk write failed for ${ entry.type }: ${ err?.message || err }`;
          });
        }
      };

      activeRecorder.onerror = (e: any) => {
        console.error(`[useRecorder] MediaRecorder error for ${ src.type }:`, e.error?.message || e);
        error.value = `Recording error on ${ src.type }: ${ e.error?.message || 'unknown' }`;
      };

      prepared.push({ entry, recorder: activeRecorder, ws, encoding });
    }

    // Phase 2: Start all recorders in one tight loop — same JS tick, zero offset
    sessionStartTime = performance.now();
    sessionStartedAtEpochMs = startedAtEpochMs;
    for (const { entry, recorder, ws, encoding } of prepared) {
      try {
        recorder.start(250); // 250ms chunks — smoother playback, less keyframe issues
        entry.startOffset = performance.now() - sessionStartTime;
        entries.push(entry);
        if (encoding) {
          console.info(`[useRecorder] Video track ${ entry.id }: ${ encoding.width }x${ encoding.height }@${ Number(encoding.frameRate.toFixed(2)) }fps, ${ entry.mimeType }, ${ encoding.videoBitsPerSecond } bps`);
        }
      } catch (e: any) {
        console.error(`[useRecorder] MediaRecorder.start() failed for ${ entry.type }:`, e.message);
        ws.end();
      }
    }

    // Audio-only sessions have no MediaRecorder entries yet: mic and the
    // BlackHole fallback are attached immediately after this call as external
    // socket writers. Only fail when media streams were requested and every
    // recorder failed to start.
    if (streams.length > 0 && entries.length === 0) {
      error.value = 'No streams could be recorded';
      return '';
    }

    isRecording.value = true;
    elapsedSeconds.value = 0;
    externalEntries = [];
    captureEvents = [];
    timerInterval = setInterval(() => { elapsedSeconds.value++ }, 1000);

    return sessionId.value;
  }

  /**
   * Register an external stream (e.g. speaker WAV written by useSpeakerCapture)
   * so it appears in the session manifest.
   */
  function registerExternalStream(entry: {
    id:              string;
    type:            string;
    filename:        string;
    format:          string;
    getBytesWritten: () => number;
    startOffset?:    number;
  }): void {
    externalEntries.push({
      ...entry,
      startOffset: entry.startOffset ?? performance.now() - sessionStartTime,
    });
  }

  /** Finalize one video source and keep its completed file in the session manifest. */
  function finalizeSource(id: string): Promise<boolean> {
    const inFlight = sourceFinalizations.get(id);
    if (inFlight) return inFlight;
    const entry = entries.find(candidate => candidate.id === id && !candidate.finalized);
    if (!entry) return Promise.resolve(false);
    const operation = (async() => {
      if (entry.recorder.state !== 'inactive') {
        await new Promise<void>((resolve, reject) => {
          let settled = false;
          const finish = (error?: unknown) => { if (settled) return; settled = true; error ? reject(error) : resolve(); };
          entry.recorder.onstop = () => { void entry.chunkQueue.flush().then(() => finish(), finish); };
          try { entry.recorder.stop(); } catch (error) { finish(error); }
        });
      } else await entry.chunkQueue.flush();
      await entry.chunkQueue.flush();
      await new Promise<void>((resolve, reject) => {
        const ws = entry.writeStream;
        if (!ws || ws.closed || ws.destroyed) return ws?.errored ? reject(ws.errored) : resolve();
        ws.once('error', reject); ws.end(resolve);
      });
      entry.finalized = true;
      return true;
    })();
    sourceFinalizations.set(id, operation);
    void operation.finally(() => { if (sourceFinalizations.get(id) === operation) sourceFinalizations.delete(id); }).catch(() => undefined);
    return operation;
  }

  /**
   * Log an interaction event with timestamp relative to session start.
   * Events are written to the manifest for post-production use.
   */
  function logEvent(event: Omit<CaptureEvent, 'time'>): void {
    if (!isRecording.value) return;
    captureEvents.push({
      ...event,
      time: Math.round(performance.now() - sessionStartTime),
    } as CaptureEvent);
  }

  /**
   * Get the session directory path (for external writers to place files).
   */
  function getSessionDir(): string {
    return sessionDir;
  }

  /**
   * Stop all recorders, wait for final chunks, then write manifest.
   */
  function stopSession(): Promise<string> {
    if (stopping) return stopping;
    if (!isRecording.value && entries.length === 0 && externalEntries.length === 0) return Promise.resolve('');
    const operation = flushSession();
    stopping = operation;
    void operation.finally(() => { if (stopping === operation) stopping = undefined; }).catch(() => undefined);
    return operation;
  }

  async function flushSession(): Promise<string> {

    if (timerInterval) { clearInterval(timerInterval); timerInterval = null }

    // Stop all recorders and wait for their final ondataavailable to fire
    const stopPromises = entries.map(entry => new Promise<void>((resolve, reject) => {
      if (entry.recorder.state === 'inactive') {
        void entry.chunkQueue.flush().then(resolve, reject);
        return;
      }

      let settled = false;
      const safeResolve = () => { if (!settled) { settled = true; resolve() } };
      const safeReject = (error: unknown) => { if (!settled) { settled = true; reject(error) } };

      const origHandler = entry.recorder.ondataavailable;
      entry.recorder.ondataavailable = (e: BlobEvent) => {
        try { origHandler?.call(entry.recorder, e); }
        catch (error) { safeReject(error); return; }
        void entry.chunkQueue.flush().then(safeResolve, safeReject);
      };

      entry.recorder.onstop = () => {
        // MediaRecorder dispatches the final dataavailable before stop. Drain
        // that exact queue here; a timer can publish the manifest while a
        // slow Blob.arrayBuffer() or filesystem write is still in flight.
        void entry.chunkQueue.flush().then(safeResolve, safeReject);
      };
      entry.recorder.onerror = (event: Event) => safeReject(new Error(`MediaRecorder failed while stopping ${ entry.type}: ${ (event as any).error?.message || 'unknown error' }`));

      try { entry.recorder.stop(); } catch (error) { safeReject(error); }
    }));

    let recorderTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all(stopPromises),
        new Promise<void>((_resolve, reject) => { recorderTimeout = setTimeout(() => reject(new Error('Timed out waiting for recording chunks to flush.')), 5000); }),
      ]);
    } finally { if (recorderTimeout) clearTimeout(recorderTimeout); }
    await Promise.all(entries.map(entry => entry.chunkQueue.flush()));

    // Close all write streams and wait until every final chunk is flushed to
    // disk. The editor may open the manifest immediately after recorder_stop,
    // so publishing it before `finish` can expose truncated WebM files.
    await Promise.all(entries.map(entry => new Promise<void>((resolve, reject) => {
      const ws = entry.writeStream;
      if (!ws || ws.destroyed || ws.closed) {
        if (ws?.errored) reject(ws.errored);
        else resolve();
        return;
      }
      let settled = false;
      let timeout: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        if (timeout) clearTimeout(timeout);
        ws.removeListener('finish', onFinish);
        ws.removeListener('error', onError);
        if (error) reject(error);
        else resolve();
      };
      const onFinish = () => finish();
      const onError = (error: Error) => finish(error);
      ws.once('finish', onFinish);
      ws.once('error', onError);
      timeout = setTimeout(() => finish(new Error(`Timed out flushing recording stream ${ entry.filename }.`)), 5000);
      ws.end();
    })));

    // Write manifest (includes both MediaRecorder and external streams)
    let allStreams = [
      ...entries.map(toRecorderManifestStream),
      ...externalEntries.map(e => {
        let bytes = 0;
        bytes = e.getBytesWritten();
        return {
          id:          e.id,
          type:        e.type,
          filename:    e.filename,
          format:      e.format,
          startOffset: Math.round(e.startOffset),
          bytes,
        };
      }),
    ];

    // Stat the finalized files instead of trusting queued-write counters.
    // This includes container/header bytes and guarantees downstream editors
    // see the size of the exact file named by each manifest entry.
    for (const stream of allStreams) {
      stream.bytes = recordingFs.statSync(path.join(sessionDir, stream.filename)).size;
    }

    // A finalized 44-byte WAV contains only its header. Do not advertise it
    // as a successful speaker track; zero-amplitude PCM frames still count.
    allStreams = allStreams.filter(stream => integrity.shouldPublish(stream));

    const totalBytes = allStreams.reduce((sum, s) => sum + s.bytes, 0);

    const durationMs = Math.max(0, Math.round(performance.now() - sessionStartTime));
    const manifest = {
      sessionId: sessionId.value,
      startedAt: new Date(sessionStartedAtEpochMs).toISOString(),
      status: 'recording' as const,
      duration:  durationMs / 1000,
      durationMs,
      totalBytes,
      streams:   allStreams,
      events:    captureEvents,
    };

    if (!stagedSession) throw new Error('Capture session staging record is missing.');
    sessionDir = sessionRepository.complete(stagedSession, manifest);
    stagedSession = undefined;

    const returnId = sessionId.value;
    entries = [];
    externalEntries = [];
    isRecording.value = false;

    return returnId;
  }

  onUnmounted(() => {
    // Capture Studio owns ordered recorder flush -> effect/raw disposal.
    if (options.manageUnmount !== false && isRecording.value) stopSession();
  });

  return {
    isRecording,
    sessionId,
    elapsedSeconds,
    bytesWritten,
    diskDisplay,
    error,
    startSession,
    stopSession,
    registerExternalStream,
    finalizeSource,
    logEvent,
    getSessionDir,
  };
}
