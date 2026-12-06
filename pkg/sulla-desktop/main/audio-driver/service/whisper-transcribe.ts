// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Service — speech-to-text transcription.
 *
 * Sits on top of the audio driver. Consumes PCM audio from the existing
 * capture pipeline and produces transcript events in the same format as
 * the gateway (transcript_turn / transcript_partial), so existing UI
 * code (SecretaryModeController, ChatInterface) works unchanged.
 *
 * The buffering / VAD-gated segmentation / 2s flush cadence is provider-
 * agnostic; only the per-segment engine differs:
 *   - `whisper` (default) — local whisper.cpp, fully offline.
 *   - `grok`             — xAI Grok STT (`POST https://api.x.ai/v1/stt`).
 * The provider (and Grok api key) are chosen per-session in start().
 *
 * Two modes:
 *   - conversation: mic channel only → transcript sent to Sulla chat
 *   - secretary:    mic + speaker channels → transcripts shown in secretary screen
 */

import { execFile } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

import { log } from '../model/logger';
import * as whisperModel from '../model/whisper';
import { MeterableUsageModel } from '../../../agent/database/models/MeterableUsageModel';
import type { SpeechChunkGate } from '../../voice/inference/SpeechChunkGate';

// ─── Types ──────────────────────────────────────────────────

export type TranscribeMode = 'conversation' | 'secretary';

/** STT engine. `whisper` = local whisper.cpp; `grok` = xAI Grok STT. */
export type SttProvider = 'whisper' | 'grok';

export interface TranscriptEvent {
  // `utterance_end` is an additive end-of-turn signal (conversation mode only):
  // the user has stopped speaking (VAD silent) AND the transcription pipeline has
  // drained, so the renderer can commit the accumulated turn as ONE message.
  event_type: 'transcript_turn' | 'transcript_partial' | 'utterance_end';
  text:       string;
  speaker?:   string;
  channel?:   number;
}

type TranscriptCallback = (event: TranscriptEvent) => void;
export type GrokTranscriber = (wav: Buffer, language: string, filename: string, signal: AbortSignal) => Promise<string>;

// ─── Configuration ──────────────────────────────────────────

const SEGMENT_MS = 2000;   // flush and transcribe every 2 seconds for responsive tracking
// End-of-turn: how long the mic must be silent (no VAD-gated audio fed) before we
// consider the utterance finished. Must be comfortably ABOVE nothing-in-flight, and
// is only meaningful once the pipeline has drained (micBytes === 0 && !transcribing).
const END_OF_TURN_MS = 1200;
const END_OF_TURN_POLL_MS = 250;   // how often we check for end-of-turn
// Once the mic goes quiet mid-buffer, flush the trailing partial early instead of
// waiting for the next 2s tick — makes end-of-turn noticeably snappier.
const EARLY_FLUSH_SILENCE_MS = 500;
const SAMPLE_RATE = 16000;  // whisper expects 16kHz
const BYTES_PER_SAMPLE = 2;      // 16-bit signed LE
const CHANNELS = 1;      // mono
const SILENCE_THRESHOLD = 50;     // RMS below this is silence — skip transcription
const MAX_BUFFER_BYTES = SAMPLE_RATE * BYTES_PER_SAMPLE * 30; // 30s max before forced flush

// ─── State ──────────────────────────────────────────────────

/** Owns generation tokens used to suppress async work from superseded sessions. */
class TranscriptionSessionState {
  private generation = 0;

  advance(): number {
    return ++this.generation;
  }

  current(): number {
    return this.generation;
  }

  isCurrent(generation: number): boolean {
    return generation === this.generation;
  }
}

const transcriptionSession = new TranscriptionSessionState();

let mode: TranscribeMode | null = null;
let onTranscript: TranscriptCallback | null = null;
let language = 'en';
let modelName = 'base.en';
let profileId = 'default';
let sessionId = '';
let sessionStartedAt = 0;

// STT engine for this session. Defaults to local whisper; the transcribe-start
// IPC handler passes `grok` + a keyless vault callback when Grok STT is selected.
let provider: SttProvider = 'whisper';
let grokTranscriber: GrokTranscriber | null = null;
// Holds the VAD gate and its in-flight flag on an instance, not as loose module lets.
class MicChunkGateState {
  gate: SpeechChunkGate | null = null;
  gating = false;
  private requestGeneration = 0;

  reset(): void {
    this.gate?.reset();
    this.gating = false;
    this.requestGeneration += 1;
  }

  begin(): number {
    this.gating = true;
    return ++this.requestGeneration;
  }

  finish(requestGeneration: number, onSettled: () => void): void {
    if (requestGeneration !== this.requestGeneration) return;
    this.gating = false;
    onSettled();
  }
}
const micChunkGate = new MicChunkGateState();

// Per-channel PCM accumulators (raw s16le, 16kHz, mono)
const micBuffer: Buffer[] = [];
const speakerBuffer: Buffer[] = [];
let micBytes = 0;
let speakerBytes = 0;

let flushTimer: ReturnType<typeof setInterval> | null = null;
let endOfTurnTimer: ReturnType<typeof setInterval> | null = null;
let transcribing = false;

// The first whisper-cli run after an app update or cache eviction compiles
// the Metal shader library (~30s on an M4 under load). With the normal 10s
// chunk timeout every run gets killed mid-compile, the cache never fills,
// and nothing is ever transcribed. Allow a long timeout until one run has
// completed in this process.
const COLD_START_TIMEOUT_MS = 90_000;
let whisperWarm = false;

// End-of-turn tracking (conversation mode). `lastMicFedAt` is the wall-clock of the
// most recent VAD-gated mic chunk — since PCM is only delivered while speaking, the
// gap since then is real silence. `utteranceOpen` guards a single utterance_end per turn.
let lastMicFedAt = 0;
let utteranceOpen = false;
// Push-to-talk: the user decides when the turn ends (key release), so silence
// never ends it — pauses mid-thought stay in one message. finish() ends it.
let manualTurn = false;
type SpeakerScoreObserver = (pcm: Buffer, holdToTalk: boolean, turnId?: string) => void;

/** Holds the voice-ID hooks for this module. State lives on the instance, not as loose module lets. */
class VoiceIdHooks {
  private observer: SpeakerScoreObserver | null = null;
  private turnId = '';

  setObserver(observer: SpeakerScoreObserver): void {
    this.observer = observer;
  }

  setTurnId(turnId: string): void {
    this.turnId = turnId;
  }

  /** Fail-open: callers wrap this, and transcription never awaits it. */
  score(pcm: Buffer, holdToTalk: boolean, turnId?: string): void {
    this.observer?.(pcm, holdToTalk, turnId || this.turnId || undefined);
  }
}

const voiceIdHooks = new VoiceIdHooks();

/** Installs a fail-open observer; scoring is deliberately never awaited by transcription. */
export function configureSpeakerScoring(observer: SpeakerScoreObserver): void {
  voiceIdHooks.setObserver(observer);
}

export function setVoiceTurnId(turnId: string): void {
  voiceIdHooks.setTurnId(turnId);
}

// Full-utterance PCM (conversation mode). Each 2s segment is transcribed live as a
// partial for feedback, but its PCM is ALSO kept here so the complete utterance can be
// re-transcribed once at end-of-turn — one authoritative pass with full context, free of
// the mid-word cuts you get from transcribing fixed 2s slices independently.
const utterancePcm: Buffer[] = [];
let utterancePcmBytes = 0;
const tmpDir = path.join(os.tmpdir(), 'sulla-whisper');

// ─── Public API ─────────────────────────────────────────────

export function start(opts: {
  mode:         TranscribeMode;
  onTranscript: TranscriptCallback;
  language?:    string;
  model?:       string;
  provider?:    SttProvider;
  grokTranscriber?: GrokTranscriber | null;
  profileId?:    string;
  sessionId?:    string;
  /** Push-to-talk: no silence-based utterance_end — the turn ends only via finish(). */
  manualTurn?:   boolean;
}): boolean {
  const useGrok = opts.provider === 'grok';

  // Grok STT needs the keyless vault adapter; local whisper needs a binary/model.
  if (useGrok) {
    if (!opts.grokTranscriber) {
      log.error('WhisperTranscribe', 'Cannot start — Grok STT selected but vault transcription is unavailable');
      return false;
    }
  } else if (!whisperModel.isAvailable()) {
    log.error('WhisperTranscribe', 'Cannot start — whisper.cpp not installed');
    return false;
  }

  const status = whisperModel.getStatus();
  const models = status?.models ?? [];
  const requestedModel = opts.model || modelName;

  if (!useGrok && models.length === 0) {
    log.error('WhisperTranscribe', 'Cannot start — no whisper models downloaded');
    return false;
  }

  // If already running, just update the callback — don't reset buffers or
  // create duplicate flush timers. Multiple services (teleprompter, secretary)
  // share the same whisper instance.
  if (mode !== null && flushTimer) {
    log.info('WhisperTranscribe', 'Already running — updating callback only', { mode: opts.mode });
    onTranscript = opts.onTranscript;
    manualTurn = !!opts.manualTurn;
    return true;
  }

  // A new capture arriving while finish() is still awaiting its final pass
  // supersedes that turn. Stop it first so accounting and cleanup stay paired.
  if (mode !== null) stop();

  // A start during graceful finalization replaces the old turn. Any async
  // provider completion from that turn must not be delivered to this callback.
  transcriptionSession.advance();

  provider = opts.provider || 'whisper';
  grokTranscriber = opts.grokTranscriber || null;
  profileId = opts.profileId?.trim() || 'default';
  sessionId = opts.sessionId?.trim() || `transcription-${ Date.now() }`;
  sessionStartedAt = Date.now();

  // Use requested model if available, otherwise first available model (whisper only)
  modelName = models.includes(requestedModel) ? requestedModel : (models[0] || modelName);
  mode = opts.mode;
  onTranscript = opts.onTranscript;
  language = opts.language || 'en';

  // Ensure tmp directory
  if (!fs.existsSync(tmpDir)) fs.mkdirSync(tmpDir, { recursive: true });

  // Clear buffers
  resetBuffers();
  utterancePcm.length = 0;
  utterancePcmBytes = 0;
  micChunkGate.reset();

  // Start periodic flush
  flushTimer = setInterval(() => flush(), SEGMENT_MS);

  // End-of-turn detection runs only in conversation mode (drives voice-chat turn
  // commit). Secretary mode keeps its own renderer-side turn accumulator.
  lastMicFedAt = 0;
  utteranceOpen = false;
  manualTurn = !!opts.manualTurn;
  if (mode === 'conversation') {
    endOfTurnTimer = setInterval(() => checkEndOfTurn(), END_OF_TURN_POLL_MS);
  }

  log.info('WhisperTranscribe', 'Started', { mode, language, model: modelName });
  return true;
}

/** Installed by the audio-driver composition root; inference starts only when mic audio arrives. */
export function configureSpeechChunkGate(gate: SpeechChunkGate): void {
  micChunkGate.gate = gate;
}

export function stop(): void {
  transcriptionSession.advance();
  const elapsedMinutes = sessionStartedAt > 0 ? (Date.now() - sessionStartedAt) / 60000 : 0;
  if (elapsedMinutes > 0 && sessionId) {
    void MeterableUsageModel.accrue({
      profileId,
      dimension: 'transcription_minutes',
      quantity: Math.ceil(elapsedMinutes),
      idempotencyKey: sessionId,
      source: `transcription:${ provider }`,
      metadata: { mode, provider, sessionId },
    }).catch(() => { /* accounting must never break stopping transcription */ });
  }
  sessionStartedAt = 0;
  sessionId = '';
  micChunkGate.reset();
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (endOfTurnTimer) {
    clearInterval(endOfTurnTimer);
    endOfTurnTimer = null;
  }
  lastMicFedAt = 0;
  utteranceOpen = false;
  manualTurn = false;
  utterancePcm.length = 0;
  utterancePcmBytes = 0;

  // Final flush
  flush();

  mode = null;
  onTranscript = null;
  provider = 'whisper';
  grokTranscriber = null;
  resetBuffers();
  log.info('WhisperTranscribe', 'Stopped');
}

/**
 * End the current turn gracefully and stop (push-to-talk release, stop button).
 *
 * stop() discards: it clears the utterance buffer and nulls the callback before
 * the final async transcription can report, so the last words were lost. This
 * instead drains in-flight inference, re-transcribes the whole buffered
 * utterance once, emits `transcript_turn` + `utterance_end`, and only then stops.
 * Resolves after `utterance_end` has been delivered (or immediately when idle).
 */
export async function finish(): Promise<void> {
  if (mode === null) return;
  if (mode !== 'conversation') {
    stop();
    return;
  }
  const finishingGeneration = transcriptionSession.current();

  // Freeze the session: no more periodic slices or silence detection.
  if (flushTimer) {
    clearInterval(flushTimer);
    flushTimer = null;
  }
  if (endOfTurnTimer) {
    clearInterval(endOfTurnTimer);
    endOfTurnTimer = null;
  }

  // Drain the partial/gate before the full-utterance pass. Each provider has its
  // own bounded timeout (90s on a cold local Whisper run); a shorter turn-level
  // deadline would stop and discard an otherwise successful final transcript.
  while ((transcribing || micChunkGate.gating) && transcriptionSession.isCurrent(finishingGeneration)) {
    await new Promise(r => setTimeout(r, 25));
  }
  if (!transcriptionSession.isCurrent(finishingGeneration)) return;

  // Unsliced tail audio joins the utterance for the one authoritative pass.
  if (micBytes > 0) {
    const tail = Buffer.concat(micBuffer);

    micBuffer.length = 0;
    micBytes = 0;
    utterancePcm.push(tail);
    utterancePcmBytes += tail.length;
  }

  await new Promise<void>((resolve) => {
    utteranceOpen = false;
    finalizeUtterance(undefined, resolve);
  });

  // A user can cancel or start a new hold while this provider pass is pending.
  // In that case its completion must not stop the replacement session.
  if (!transcriptionSession.isCurrent(finishingGeneration)) return;
  stop();
}

/** Push-to-talk sessions take the raw (ungated) mic — see init.ts. */
export function wantsRawMic(): boolean {
  return mode === 'conversation' && manualTurn;
}

export function isActive(): boolean {
  return mode !== null;
}

export function getMode(): TranscribeMode | null {
  return mode;
}

/** Stats for UI display — shows whether data is flowing and processing. */
export function getStats(): { active: boolean; mode: TranscribeMode | null; transcribing: boolean; micBytesReceived: number; micChunksReceived: number } {
  return {
    active:            mode !== null,
    mode,
    transcribing,
    micBytesReceived:  micBytes,
    micChunksReceived: micBuffer.length,
  };
}

/**
 * Feed microphone PCM data (s16le, 16kHz, mono).
 * Called from MicrophoneDriverController.onPcmData() — only when
 * VAD detects speech. Chunks are accumulated and flushed to
 * whisper.cpp periodically.
 */
export function feedMic(chunk: Buffer): void {
  if (!mode) return;
  micBuffer.push(chunk);
  micBytes += chunk.length;

  // PCM is VAD-gated upstream (only delivered while speaking), so any feed marks
  // an in-progress utterance and refreshes the silence clock.
  if (mode === 'conversation') {
    utteranceOpen = true;
    lastMicFedAt = Date.now();
  }

  if (micBytes >= MAX_BUFFER_BYTES) flush();
}

/**
 * Feed speaker PCM data (s16le, 16kHz, mono).
 * Called from the speaker capture onAudio callback.
 * Only consumed in secretary mode.
 */
export function feedSpeaker(pcm: Buffer): void {
  if (mode !== 'secretary') return;
  speakerBuffer.push(pcm);
  speakerBytes += pcm.length;

  if (speakerBytes >= MAX_BUFFER_BYTES) flush();
}

// ─── Internal ───────────────────────────────────────────────

function resetBuffers(): void {
  micBuffer.length = 0;
  speakerBuffer.length = 0;
  micBytes = 0;
  speakerBytes = 0;
}

function flush(): void {
  if (transcribing || micChunkGate.gating) return;

  // Grab and clear mic buffer
  if (micBytes > 0) {
    const pcm = Buffer.concat(micBuffer);

    micBuffer.length = 0;
    micBytes = 0;
    const pcmSessionGeneration = transcriptionSession.current();

    const processMic = (allowed: boolean) => {
      if (!transcriptionSession.isCurrent(pcmSessionGeneration)) return;
      if (allowed) {
        const preroll = provider === 'whisper' ? micChunkGate.gate?.takePreroll() : null;
        const admittedPcm = preroll ? Buffer.concat([preroll, pcm]) : pcm;
        if (mode === 'conversation') {
          // Only admitted speech enters the authoritative end-of-turn buffer.
          utterancePcm.push(admittedPcm);
          utterancePcmBytes += admittedPcm.length;
          transcribeChunk(admittedPcm, 0, 'You', { partial: true });
        } else transcribeChunk(admittedPcm, 0, 'Mic');
      }
      if (micBytes > 0) flush();
    };
    if (provider === 'whisper' && micChunkGate.gate) {
      const gateGeneration = micChunkGate.begin();
      void micChunkGate.gate.shouldTranscribe(pcm)
        .catch(() => true)
        .then(processMic)
        .finally(() => micChunkGate.finish(gateGeneration, () => { if (micBytes > 0 && !transcribing) flush(); }));
    } else processMic(true);
  }

  // Grab and clear speaker buffer (secretary mode only)
  if (mode === 'secretary' && speakerBytes > 0) {
    const pcm = Buffer.concat(speakerBuffer);

    speakerBuffer.length = 0;
    speakerBytes = 0;
    transcribeChunk(pcm, 1, 'Speaker');
  }
}

/**
 * End-of-turn detector (conversation mode). Runs on a fast poll. Because mic PCM is
 * VAD-gated upstream, "no audio fed for a while" is genuine user silence. We flush any
 * trailing partial early, then — once the pipeline has fully drained — emit a single
 * `utterance_end` so the renderer can commit the whole turn as one message.
 */
function checkEndOfTurn(): void {
  if (mode !== 'conversation' || !utteranceOpen || micChunkGate.gating) return;

  const silentFor = Date.now() - lastMicFedAt;

  // Speech paused mid-buffer — transcribe the trailing partial now rather than
  // waiting up to SEGMENT_MS for the next tick.
  if (micBytes > 0 && !transcribing && silentFor >= EARLY_FLUSH_SILENCE_MS) {
    flush();
    return;
  }

  // Push-to-talk: pauses never end the turn — only finish() (key release) does.
  if (manualTurn) return;

  // Pipeline drained (no pending audio, no in-flight inference) and silence has
  // held past the threshold → the utterance is over. Re-transcribe the whole thing
  // once for an authoritative transcript, then signal end-of-turn.
  if (micBytes === 0 && !transcribing && silentFor >= END_OF_TURN_MS) {
    utteranceOpen = false;
    log.debug('WhisperTranscribe', 'utterance_end', { silentFor });
    finalizeUtterance();
  }
}

/**
 * End-of-turn finalization (conversation mode). Re-transcribes the full buffered
 * utterance once — one authoritative, boundary-clean transcript_turn — then emits
 * `utterance_end` so the renderer commits. Falls back to a bare `utterance_end`
 * when there's no buffered audio (e.g. only silence was captured).
 */
function finalizeUtterance(turnId?: string, onFinished?: () => void): void {
  const finalizationGeneration = transcriptionSession.current();
  const emitEnd = () => {
    if (transcriptionSession.isCurrent(finalizationGeneration)) {
      onTranscript?.({ event_type: 'utterance_end', text: '', speaker: 'You', channel: 0 });
    }
    onFinished?.();
  };

  if (utterancePcmBytes === 0) {
    emitEnd();
    return;
  }

  const pcm = Buffer.concat(utterancePcm);
  const holdToTalk = manualTurn;
  utterancePcm.length = 0;
  utterancePcmBytes = 0;

  // Shadow scoring starts alongside the authoritative final transcription and is never awaited.
  try { voiceIdHooks.score(pcm, holdToTalk, turnId); } catch (error) { log.warn('VoiceId', 'Unable to schedule voice identification; voice continues', { error: String(error) }); }

  // whisper runs ~real-time; give the full pass generous, length-scaled headroom so a
  // long utterance isn't truncated by the default 10s per-chunk timeout.
  const audioSec = pcm.length / (SAMPLE_RATE * BYTES_PER_SAMPLE);
  const timeoutMs = Math.min(60_000, Math.max(10_000, Math.ceil(audioSec) * 1500 + 5_000));
  log.debug('WhisperTranscribe', 'finalize re-transcribe', { audioSec: Math.round(audioSec), timeoutMs });

  transcribeChunk(pcm, 0, 'You', { partial: false, timeoutMs, onDone: emitEnd });
}

/**
 * Checks if audio is silent by computing RMS of a PCM buffer.
 */
function isSilent(pcm: Buffer): boolean {
  const samples = pcm.length / BYTES_PER_SAMPLE;

  if (samples === 0) return true;

  let sumSq = 0;
  for (let i = 0; i < pcm.length; i += BYTES_PER_SAMPLE) {
    const sample = pcm.readInt16LE(i);

    sumSq += sample * sample;
  }

  const rms = Math.sqrt(sumSq / samples);

  return rms < SILENCE_THRESHOLD;
}

interface TranscribeOpts {
  /** Emit as an interim `transcript_partial` rather than a committed `transcript_turn`. */
  partial?:   boolean;
  /** Override the inference timeout (ms) — used for the length-scaled full-utterance pass. */
  timeoutMs?: number;
  /** Always invoked once the attempt settles (success, blank, or failure) so callers can chain. */
  onDone?:    () => void;
}

/** Platform switches shared by every feature that transcribes through this service. */
function whisperPlatformArgs(): string[] {
  // The bundled Metal build produces corrupt transcripts on Intel Macs. CPU
  // inference is both accurate and fast there; Apple silicon keeps Metal.
  return process.platform === 'darwin' && process.arch === 'x64' ? ['-ng'] : [];
}

function cleanWhisperTranscript(stdout: string): string {
  return stdout
    .replace(/<\|[^|>]*\|>/g, ' ')
    .replace(/\[_TT_\d+\]/gi, ' ')
    .replace(/\[BLANK_AUDIO\]/gi, ' ')
    .replace(/\((?:silence|blank audio|no speech)\)/gi, ' ')
    .replace(/\[.*?\]/g, ' ') // strip any timestamp artifacts
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Write PCM to a temp WAV file and run whisper-cpp on it. `onDone` always fires on
 * completion (any outcome) so end-of-turn finalization can chain reliably.
 */
function transcribeChunk(pcm: Buffer, channel: number, speakerLabel: string, opts: TranscribeOpts = {}): void {
  const requestGeneration = transcriptionSession.current();
  const done = opts.onDone;
  const eventType: TranscriptEvent['event_type'] = opts.partial ? 'transcript_partial' : 'transcript_turn';

  if (isSilent(pcm)) {
    log.debug('WhisperTranscribe', 'Skipping silent chunk', { channel, bytes: pcm.length });
    done?.();
    return;
  }

  // Cloud engine: transcribe the segment via Grok STT instead of local whisper.
  if (provider === 'grok' && grokTranscriber) {
    transcribeChunkGrok(pcm, channel, speakerLabel, opts);
    return;
  }

  const wavPath = path.join(tmpDir, `ch${ channel }-${ Date.now() }.wav`);

  writeWav(wavPath, pcm);

  const status = whisperModel.getStatus();

  if (!status?.binaryPath || !status?.modelsPath) {
    log.error('WhisperTranscribe', 'Missing binary or models path');
    cleanupFile(wavPath);
    done?.();
    return;
  }

  const modelPath = whisperModel.modelPath(modelName);

  if (!modelPath || !fs.existsSync(modelPath)) {
    log.error('WhisperTranscribe', 'Model file not found', { modelPath });
    cleanupFile(wavPath);
    done?.();
    return;
  }

  transcribing = true;

  // Use 2 threads max — whisper shares CPU with other services.
  // 4 threads caused whisper-cli to hang under contention.
  const threads = Math.min(os.cpus().length, 2);

  const args = [
    '-m', modelPath,
    '-f', wavPath,
    '-l', language,
    '--no-timestamps',
    '-nt',             // no-timestamps shorthand
    ...whisperPlatformArgs(),
    '-t', String(threads),
  ];

  const timeoutMs = whisperWarm ? (opts.timeoutMs ?? 10000) : Math.max(opts.timeoutMs ?? 10000, COLD_START_TIMEOUT_MS);

  log.debug('WhisperTranscribe', 'Running whisper', { channel, wavPath, model: modelName, threads, timeoutMs });

  // Timeout — if whisper hangs (CPU contention), release the mutex so the
  // next flush can try again with fresh audio.
  execFile(status.binaryPath, args, { timeout: timeoutMs }, (err, stdout, stderr) => {
    transcribing = false;
    cleanupFile(wavPath);

    if (err) {
      const isTimeout = (err as any).killed || err.message?.includes('TIMEOUT');
      if (isTimeout) {
        log.warn('WhisperTranscribe', 'whisper-cpp timed out — skipping chunk', { channel, timeoutMs });
      } else {
        log.error('WhisperTranscribe', 'whisper-cpp failed', { error: err.message, stderr });
      }
      done?.();
      return;
    }

    whisperWarm = true;

    const text = cleanWhisperTranscript(stdout);

    if (!text || text === '[BLANK_AUDIO]' || text.length < 2) {
      log.debug('WhisperTranscribe', 'Blank/empty transcript — skipping', { channel, text: text || '(empty)' });
      done?.();
      return;
    }

    log.info('WhisperTranscribe', 'Transcript', { channel, speaker: speakerLabel, text: text.substring(0, 80), partial: !!opts.partial });

    if (transcriptionSession.isCurrent(requestGeneration) && onTranscript) {
      onTranscript({
        event_type: eventType,
        text,
        speaker:    speakerLabel,
        channel,
      });
    }

    done?.();
  });
}

/**
 * Build a valid WAV (RIFF header + PCM data) in memory.
 */
function buildWav(pcm: Buffer): Buffer {
  const dataSize = pcm.length;
  const header = Buffer.alloc(44);

  // RIFF header
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + dataSize, 4);
  header.write('WAVE', 8);

  // fmt chunk
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);              // chunk size
  header.writeUInt16LE(1, 20);               // PCM format
  header.writeUInt16LE(CHANNELS, 22);        // channels
  header.writeUInt32LE(SAMPLE_RATE, 24);     // sample rate
  header.writeUInt32LE(SAMPLE_RATE * CHANNELS * BYTES_PER_SAMPLE, 28); // byte rate
  header.writeUInt16LE(CHANNELS * BYTES_PER_SAMPLE, 32);               // block align
  header.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34);                      // bits per sample

  // data chunk
  header.write('data', 36);
  header.writeUInt32LE(dataSize, 40);

  return Buffer.concat([header, pcm]);
}

/**
 * Write raw PCM data as a valid WAV file (RIFF header + data).
 */
function writeWav(filePath: string, pcm: Buffer): void {
  fs.writeFileSync(filePath, buildWav(pcm));
}

/**
 * Grok STT engine. Audio goes to the local vault adapter, which constructs the
 * provider request and injects the credential at the final outbound hop.
 */
function transcribeChunkGrok(pcm: Buffer, channel: number, speakerLabel: string, opts: TranscribeOpts = {}): void {
  const requestGeneration = transcriptionSession.current();
  const eventType: TranscriptEvent['event_type'] = opts.partial ? 'transcript_partial' : 'transcript_turn';
  const wav = buildWav(pcm);

  transcribing = true;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), opts.timeoutMs ?? 10000);
  grokTranscriber!(wav, language, `ch${ channel }.wav`, controller.signal)
    .then((result) => {
      if (!transcriptionSession.isCurrent(requestGeneration)) return;
      const text = result.trim();

      if (!text || text.length < 2) {
        log.debug('WhisperTranscribe', 'Grok STT blank/empty — skipping', { channel });
        return;
      }

      log.info('WhisperTranscribe', 'Grok transcript', { channel, speaker: speakerLabel, text: text.substring(0, 80) });

      if (onTranscript) {
        onTranscript({
          event_type: eventType,
          text,
          speaker:    speakerLabel,
          channel,
        });
      }
    })
    .catch((err) => {
      log.warn('WhisperTranscribe', 'Grok STT request error', { error: err?.message });
    })
    .finally(() => {
      clearTimeout(timeout);
      transcribing = false;
      opts.onDone?.();
    });
}

function cleanupFile(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch { /* best effort */ }
}
