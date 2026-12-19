// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type {
  SemanticEndOfTurn,
  SpeechToText,
  Vad,
} from '../../engine/VoiceEngines';
import { G711MulawCodec } from '../audio/G711MulawCodec';
import { PcmResampler } from '../audio/PcmResampler';
import { SileroFrameBuffer } from '../audio/SileroFrameBuffer';
import { SpokenTextSanitizer } from '../audio/SpokenTextSanitizer';
import type {
  TwilioMediaStreamCloseInfo,
  TwilioMediaStreamSession,
} from '../protocol/TwilioMediaStreamSession';
import type {
  TwilioMediaFrameEvent,
  TwilioMediaMarkEvent,
  TwilioMediaStartEvent,
  TwilioMediaStopEvent,
  TwilioVoiceCallDirection,
  TwilioVoiceLogger,
} from '../TwilioVoiceTypes';
import type { TwilioChatTurnInput, TwilioChatTurnResult } from './TwilioChatTurnRunner';
import type {
  TwilioPlaybackTimer,
  TwilioPlaybackVoiceSessionPort,
  TwilioVoicePlaybackPacer,
} from './TwilioVoicePlaybackPacer';

const DEFAULT_MAX_UTTERANCE_SAMPLES = 960_000; // 60 s at 16 kHz
const DEFAULT_BARGE_IN_MIN_SPEECH_FRAMES = 2;  // 2 * 32 ms = 64 ms hysteresis
const DEFAULT_BARGE_IN_RMS_FLOOR = 0.01;
const DEFAULT_SMART_TURN_GRACE_MS = 1_200;

export interface TwilioCallVadPort extends Vad {
  reset?(): void;
}

export interface TwilioCallChatRunnerPort {
  runTurn(input: TwilioChatTurnInput): Promise<TwilioChatTurnResult>;
}

export interface TwilioCallSessionDisposedInfo {
  sessionId: string;
  callSid: string;
  streamSid: string | null;
  reason: string;
}

export interface TwilioCallSessionControllerOptions {
  session: TwilioMediaStreamSession;
  vad: TwilioCallVadPort;
  stt: SpeechToText;
  chatTurnRunner: TwilioCallChatRunnerPort;
  playbackPacer: TwilioVoicePlaybackPacer;
  semanticEndOfTurn?: SemanticEndOfTurn | null;
  voiceSession?: TwilioPlaybackVoiceSessionPort;
  threadId: string;
  defaultAgentId?: string;
  mulawCodec?: G711MulawCodec;
  resampler?: PcmResampler;
  sileroBuffer?: SileroFrameBuffer;
  sanitizer?: SpokenTextSanitizer;
  maxUtteranceSamples?: number;
  bargeInMinSpeechFrames?: number;
  bargeInRmsFloor?: number;
  smartTurnGraceTimeoutMs?: number;
  timer?: TwilioPlaybackTimer;
  logger?: TwilioVoiceLogger;
  onDisposed?: (info: TwilioCallSessionDisposedInfo) => void;
}

/**
 * Owns one authenticated Twilio Media Streams call session end-to-end:
 *
 * - Strictly serialized inbound FIFO audio processing (base64 -> G.711 mu-law
 *   -> 16 kHz Float32 -> 512-sample Silero VAD frames, never invoking VAD concurrently)
 * - Utterance accumulation with pre-roll preservation and a hard 60 s (960,000-sample) cap
 * - Hysteresis-protected real-time barge-in that clears Kokoro playback & aborts
 *   the active chat turn while preserving the caller's opening syllables
 * - Smart Turn end-of-turn classification + Whisper STT + blank-transcript filtering
 * - Streaming Sulla chat turns into sequential Kokoro playback with Twilio mark tracking
 * - Session-scoped, strictly idempotent teardown on hangup, WS drop, or reconnect
 */
export class TwilioCallSessionController {
  public static readonly MAX_UTTERANCE_SAMPLES = DEFAULT_MAX_UTTERANCE_SAMPLES;

  private readonly session: TwilioMediaStreamSession;
  private readonly sessionId: string;
  private readonly callSid: string;
  private readonly direction: TwilioVoiceCallDirection;
  private readonly threadId: string;
  private readonly defaultAgentId?: string;

  private readonly vad: TwilioCallVadPort;
  private readonly semanticEndOfTurn: SemanticEndOfTurn | null;
  private readonly stt: SpeechToText;
  private readonly chatTurnRunner: TwilioCallChatRunnerPort;
  private readonly playbackPacer: TwilioVoicePlaybackPacer;
  private readonly voiceSession?: TwilioPlaybackVoiceSessionPort;

  private readonly mulawCodec: G711MulawCodec;
  private readonly resampler: PcmResampler;
  private readonly sileroBuffer: SileroFrameBuffer;
  private readonly sanitizer: SpokenTextSanitizer;
  private readonly maxUtteranceSamples: number;
  private readonly bargeInMinSpeechFrames: number;
  private readonly bargeInRmsFloor: number;
  private readonly smartTurnGraceTimeoutMs: number;
  private readonly timer: TwilioPlaybackTimer;
  private readonly logger: TwilioVoiceLogger;
  private readonly onDisposed?: (info: TwilioCallSessionDisposedInfo) => void;

  private readonly sessionAbort = new AbortController();

  private streamSid: string | null = null;
  private disposed = false;
  private vadSequenceId = 1;
  private turnSequenceId = 0;

  private inboundChain: Promise<void> = Promise.resolve();
  private activeTurnPromise: Promise<void> | null = null;
  private activeTurnAbort: AbortController | null = null;

  private vadSpeaking = false;
  private inSpeech = false;
  private speechSuppressedUntilEnd = false;
  private bargeInSpeechFrames = 0;

  private utteranceChunks: Float32Array[] = [];
  private utteranceSamples = 0;

  private pendingIncompleteAudio: Float32Array | null = null;
  private smartTurnGraceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: TwilioCallSessionControllerOptions) {
    const maxUtteranceSamples = options.maxUtteranceSamples ?? DEFAULT_MAX_UTTERANCE_SAMPLES;
    const bargeInMinSpeechFrames = options.bargeInMinSpeechFrames ?? DEFAULT_BARGE_IN_MIN_SPEECH_FRAMES;
    const bargeInRmsFloor = options.bargeInRmsFloor ?? DEFAULT_BARGE_IN_RMS_FLOOR;
    const smartTurnGraceTimeoutMs = options.smartTurnGraceTimeoutMs ?? DEFAULT_SMART_TURN_GRACE_MS;

    if (!Number.isInteger(maxUtteranceSamples) || maxUtteranceSamples < SileroFrameBuffer.FRAME_SAMPLES) {
      throw new RangeError('maxUtteranceSamples must be an integer >= 512.');
    }
    if (!Number.isInteger(bargeInMinSpeechFrames) || bargeInMinSpeechFrames < 1) {
      throw new RangeError('bargeInMinSpeechFrames must be an integer >= 1.');
    }
    if (!Number.isFinite(bargeInRmsFloor) || bargeInRmsFloor < 0) {
      throw new RangeError('bargeInRmsFloor must be a non-negative finite number.');
    }
    if (!Number.isFinite(smartTurnGraceTimeoutMs) || smartTurnGraceTimeoutMs <= 0) {
      throw new RangeError('smartTurnGraceTimeoutMs must be a positive finite number.');
    }

    const binding = options.session.getBinding();
    this.session = options.session;
    this.sessionId = options.session.getSessionId();
    this.callSid = binding.callSid;
    this.direction = binding.direction;
    this.streamSid = options.session.getStreamSid();
    this.threadId = options.threadId;
    this.defaultAgentId = options.defaultAgentId;

    this.vad = options.vad;
    this.semanticEndOfTurn = options.semanticEndOfTurn ?? null;
    this.stt = options.stt;
    this.chatTurnRunner = options.chatTurnRunner;
    this.playbackPacer = options.playbackPacer;
    this.voiceSession = options.voiceSession;

    this.mulawCodec = options.mulawCodec ?? new G711MulawCodec();
    this.resampler = options.resampler ?? new PcmResampler();
    this.sileroBuffer = options.sileroBuffer ?? new SileroFrameBuffer();
    this.sanitizer = options.sanitizer ?? new SpokenTextSanitizer();
    this.maxUtteranceSamples = maxUtteranceSamples;
    this.bargeInMinSpeechFrames = bargeInMinSpeechFrames;
    this.bargeInRmsFloor = bargeInRmsFloor;
    this.smartTurnGraceTimeoutMs = smartTurnGraceTimeoutMs;
    this.timer = options.timer ?? {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: handle => clearTimeout(handle),
    };
    this.logger = options.logger ?? {};
    this.onDisposed = options.onDisposed;

    this.attachSessionHandlers();
  }

  getSessionId(): string {
    return this.sessionId;
  }

  getCallSid(): string {
    return this.callSid;
  }

  getDirection(): TwilioVoiceCallDirection {
    return this.direction;
  }

  getStreamSid(): string | null {
    return this.streamSid;
  }

  getThreadId(): string {
    return this.threadId;
  }

  isDisposed(): boolean {
    return this.disposed;
  }

  /** Awaits completion of all currently queued inbound audio frames. */
  flushInboundQueue(): Promise<void> {
    return this.inboundChain;
  }

  /** Returns the in-flight STT -> Chat -> TTS turn promise, if any. */
  getActiveTurnPromise(): Promise<void> | null {
    return this.activeTurnPromise;
  }

  /**
   * Replays early Twilio Media Streams events buffered while an asynchronous
   * call runtime was initializing so `start` and initial media frames are never lost.
   */
  replayBufferedEvents(buffered: {
    start?: TwilioMediaStartEvent | null;
    media?: readonly TwilioMediaFrameEvent[];
    marks?: readonly TwilioMediaMarkEvent[];
  }): void {
    if (this.disposed) {
      return;
    }
    if (buffered.start) {
      this.handleStart(buffered.start);
    }
    if (buffered.media) {
      for (const frame of buffered.media) {
        if (this.disposed) return;
        this.handleMedia(frame);
      }
    }
    if (buffered.marks) {
      for (const mark of buffered.marks) {
        if (this.disposed) return;
        this.handleMark(mark);
      }
    }
  }

  /**
   * Idempotently tears down the session controller: aborts active STT/Chat/TTS
   * turns, cancels timers, disposes the playback pacer, resets audio buffers,
   * and closes the Media Streams WebSocket.
   */
  dispose(reason = 'Session disposed'): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;

    this.clearSmartTurnGraceTimer();
    this.pendingIncompleteAudio = null;
    this.vadSpeaking = false;
    this.speechSuppressedUntilEnd = false;
    this.resetUtteranceBuffer();

    try {
      this.sessionAbort.abort();
    } catch {
      // Ignore abort errors on dispose.
    }

    const activeAbort = this.activeTurnAbort;
    this.activeTurnAbort = null;
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // Ignore abort errors on dispose.
      }
    }

    try {
      this.playbackPacer.dispose();
    } catch {
      // Ignore pacer dispose errors.
    }

    try {
      this.voiceSession?.cancelTurn();
    } catch {
      // Ignore voice session cancel errors.
    }

    try {
      this.vad.reset?.();
    } catch {
      // Ignore VAD reset errors.
    }

    this.resampler.reset();
    this.sileroBuffer.reset();

    if (!this.session.isClosed()) {
      try {
        this.session.close(1000, reason);
      } catch {
        // Ignore close errors.
      }
    }

    try {
      this.onDisposed?.({
        sessionId: this.sessionId,
        callSid: this.callSid,
        streamSid: this.streamSid,
        reason,
      });
    } catch {
      // Isolate consumer dispose callback errors.
    }
  }

  private attachSessionHandlers(): void {
    this.session.setHandlers({
      onStart: (event, incomingSession) => {
        if (!this.matchesSession(incomingSession)) return;
        this.handleStart(event);
      },
      onMedia: (event, incomingSession) => {
        if (!this.matchesSession(incomingSession)) return;
        this.handleMedia(event);
      },
      onMark: (event, incomingSession) => {
        if (!this.matchesSession(incomingSession)) return;
        this.handleMark(event);
      },
      onStop: (event, incomingSession) => {
        if (!this.matchesSession(incomingSession, event.streamSid)) return;
        this.handleStop(event);
      },
      onRejected: (reason, incomingSession) => {
        if (!this.matchesSession(incomingSession)) return;
        this.logger.warn?.('[TwilioCallSessionController] Media stream rejected', {
          sessionId: this.sessionId,
          callSid: this.callSid,
          reason,
        });
        this.dispose(`Stream rejected: ${ reason }`);
      },
      onError: (error, incomingSession) => {
        if (!this.matchesSession(incomingSession)) return;
        this.logger.warn?.('[TwilioCallSessionController] Media stream error', {
          sessionId: this.sessionId,
          callSid: this.callSid,
          streamSid: this.streamSid,
          error: error.message,
        });
        this.dispose(`Stream error: ${ error.message }`);
      },
      onClose: (info, incomingSession) => {
        if (!this.matchesSession(incomingSession, info.streamSid)) return;
        this.handleClose(info);
      },
    });
  }

  private matchesSession(incomingSession: TwilioMediaStreamSession, incomingStreamSid?: string | null): boolean {
    if (this.disposed) {
      return false;
    }
    if (incomingSession.getSessionId() !== this.sessionId) {
      return false;
    }
    if (
      this.streamSid !== null &&
      incomingStreamSid !== undefined &&
      incomingStreamSid !== null &&
      incomingStreamSid.length > 0 &&
      incomingStreamSid !== this.streamSid
    ) {
      return false;
    }
    return true;
  }

  private handleStart(event: TwilioMediaStartEvent): void {
    this.streamSid = event.streamSid;
    this.logger.info?.('[TwilioCallSessionController] Twilio Media Stream started', {
      sessionId: this.sessionId,
      callSid: this.callSid,
      streamSid: this.streamSid,
      direction: this.direction,
      threadId: this.threadId,
    });
  }

  private handleMedia(event: TwilioMediaFrameEvent): void {
    if (this.disposed || !event.media?.payload) {
      return;
    }
    if (this.streamSid !== null && event.streamSid && event.streamSid !== this.streamSid) {
      return;
    }

    const payload = event.media.payload;
    this.inboundChain = this.inboundChain
      .then(() => this.processInboundPayload(payload))
      .catch((err) => {
        if (this.disposed) {
          return;
        }
        this.logger.warn?.('[TwilioCallSessionController] Error processing inbound media frame', {
          sessionId: this.sessionId,
          callSid: this.callSid,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private handleMark(event: TwilioMediaMarkEvent): void {
    if (this.disposed) {
      return;
    }
    if (this.streamSid !== null && event.streamSid && event.streamSid !== this.streamSid) {
      return;
    }
    this.playbackPacer.handleMark(event.mark.name);
  }

  private handleStop(_event: TwilioMediaStopEvent): void {
    this.logger.info?.('[TwilioCallSessionController] Twilio Media Stream stopped', {
      sessionId: this.sessionId,
      callSid: this.callSid,
      streamSid: this.streamSid,
    });
    this.dispose('Twilio stream stopped');
  }

  private handleClose(info: TwilioMediaStreamCloseInfo): void {
    this.logger.info?.('[TwilioCallSessionController] Twilio Media Stream closed', {
      sessionId: this.sessionId,
      callSid: this.callSid,
      streamSid: info.streamSid,
      code: info.code,
      reason: info.reason,
    });
    this.dispose(info.reason || `Socket closed (${ info.code })`);
  }

  private async processInboundPayload(base64Payload: string): Promise<void> {
    if (this.disposed || this.sessionAbort.signal.aborted) {
      return;
    }

    const rawBuffer = Buffer.from(base64Payload, 'base64');
    if (rawBuffer.byteLength === 0) {
      return;
    }

    const mulaw = new Uint8Array(rawBuffer.buffer, rawBuffer.byteOffset, rawBuffer.byteLength);
    const pcm8k = this.mulawCodec.decode(mulaw);
    const pcm16k = this.resampler.upsample8kInt16To16kFloat32(pcm8k);

    // Push in <= 512-sample slices so each yielded frame stays aligned 1-to-1
    // with SileroFrameBuffer.getPreRollAudio().
    const frameSize = SileroFrameBuffer.FRAME_SAMPLES;
    for (let offset = 0; offset < pcm16k.length; offset += frameSize) {
      if (this.disposed || this.sessionAbort.signal.aborted) {
        return;
      }
      const slice = pcm16k.subarray(offset, Math.min(offset + frameSize, pcm16k.length));
      const frames = this.sileroBuffer.push(slice);
      for (const frame of frames) {
        if (this.disposed || this.sessionAbort.signal.aborted) {
          return;
        }
        await this.processVadFrame(frame);
      }
    }
  }

  private async processVadFrame(frame: Float32Array): Promise<void> {
    if (this.disposed || this.sessionAbort.signal.aborted) {
      return;
    }

    const events = await this.vad.process(frame, this.vadSequenceId, this.sessionAbort.signal);
    if (this.disposed || this.sessionAbort.signal.aborted) {
      return;
    }

    let sawSpeechStart = false;
    let sawSpeechEnd = false;
    for (const event of events) {
      if (event.kind === 'speech-start') {
        sawSpeechStart = true;
      } else if (event.kind === 'speech-end') {
        sawSpeechEnd = true;
      }
    }

    if (sawSpeechStart) {
      this.vadSpeaking = true;
      this.speechSuppressedUntilEnd = false;
    }
    if (sawSpeechEnd) {
      this.vadSpeaking = false;
      this.speechSuppressedUntilEnd = false;
    }

    const isBotSpeaking = this.playbackPacer.isSpeaking();

    if (isBotSpeaking) {
      const rms = TwilioCallSessionController.computeRms(frame);
      const speechActive = (this.vadSpeaking || sawSpeechStart) && !sawSpeechEnd;

      if (speechActive && rms >= this.bargeInRmsFloor) {
        this.bargeInSpeechFrames += 1;
        if (this.bargeInSpeechFrames >= this.bargeInMinSpeechFrames) {
          this.bargeInSpeechFrames = 0;
          this.triggerBargeIn();
          this.startUtteranceWithPreRoll(frame);
        }
      } else {
        this.bargeInSpeechFrames = 0;
      }
      return;
    }

    this.bargeInSpeechFrames = 0;

    if (sawSpeechStart) {
      if (this.pendingIncompleteAudio || !this.inSpeech) {
        this.beginSpeechCapture(frame);
      } else {
        this.appendAudioChunk(frame);
      }
    } else if (!this.inSpeech && this.vadSpeaking && !sawSpeechEnd && !this.speechSuppressedUntilEnd) {
      this.beginSpeechCapture(frame);
    } else if (this.inSpeech) {
      this.appendAudioChunk(frame);
    }

    if (this.inSpeech && this.utteranceSamples >= this.maxUtteranceSamples) {
      const audio = this.takeUtteranceAudio();
      this.speechSuppressedUntilEnd = !sawSpeechEnd;
      await this.finalizeUtterance(audio, true);
      return;
    }

    if (sawSpeechEnd && this.inSpeech) {
      const audio = this.takeUtteranceAudio();
      await this.finalizeUtterance(audio, false);
    }
  }

  private triggerBargeIn(): void {
    this.clearSmartTurnGraceTimer();
    this.pendingIncompleteAudio = null;
    this.speechSuppressedUntilEnd = false;

    this.playbackPacer.interrupt();

    const activeAbort = this.activeTurnAbort;
    this.activeTurnAbort = null;
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // Ignore abort errors during barge-in.
      }
    }

    try {
      this.voiceSession?.cancelTurn();
    } catch {
      // Ignore voice session cancellation errors.
    }

    this.logger.info?.('[TwilioCallSessionController] Barge-in triggered; interrupted playback and active turn', {
      sessionId: this.sessionId,
      callSid: this.callSid,
    });
  }

  private beginSpeechCapture(frame: Float32Array): void {
    if (this.pendingIncompleteAudio) {
      const carried = this.pendingIncompleteAudio;
      this.clearSmartTurnGraceTimer();
      this.pendingIncompleteAudio = null;
      this.inSpeech = true;
      this.utteranceChunks = [];
      this.utteranceSamples = 0;
      this.appendAudioChunk(carried);
      this.appendAudioChunk(frame);
    } else {
      this.startUtteranceWithPreRoll(frame);
    }
  }

  private startUtteranceWithPreRoll(currentFrame?: Float32Array): void {
    this.inSpeech = true;
    this.utteranceChunks = [];
    this.utteranceSamples = 0;

    const preRoll = this.sileroBuffer.getPreRollAudio();
    if (preRoll.length > 0) {
      this.appendAudioChunk(preRoll);
    } else if (currentFrame) {
      this.appendAudioChunk(currentFrame);
    }
  }

  private appendAudioChunk(chunk: Float32Array): void {
    if (chunk.length === 0) {
      return;
    }
    const remaining = this.maxUtteranceSamples - this.utteranceSamples;
    if (remaining <= 0) {
      return;
    }
    const piece = chunk.length <= remaining ? new Float32Array(chunk) : new Float32Array(chunk.subarray(0, remaining));
    this.utteranceChunks.push(piece);
    this.utteranceSamples += piece.length;
  }

  private takeUtteranceAudio(): Float32Array {
    const audio = new Float32Array(this.utteranceSamples);
    let offset = 0;
    for (const chunk of this.utteranceChunks) {
      audio.set(chunk, offset);
      offset += chunk.length;
    }
    this.resetUtteranceBuffer();
    return audio;
  }

  private resetUtteranceBuffer(): void {
    this.inSpeech = false;
    this.utteranceChunks = [];
    this.utteranceSamples = 0;
  }

  private async finalizeUtterance(audio: Float32Array, forcedByCap: boolean): Promise<void> {
    if (this.disposed || this.sessionAbort.signal.aborted || audio.length === 0) {
      return;
    }

    if (!forcedByCap && this.semanticEndOfTurn) {
      const classification = await this.semanticEndOfTurn.classify(
        audio,
        '',
        this.vadSequenceId,
        this.sessionAbort.signal,
      );

      if (this.disposed || this.sessionAbort.signal.aborted) {
        return;
      }

      if (classification.complete === false) {
        this.pendingIncompleteAudio = audio;
        this.clearSmartTurnGraceTimer();
        this.smartTurnGraceTimer = this.timer.setTimeout(() => {
          this.smartTurnGraceTimer = null;
          const pending = this.pendingIncompleteAudio;
          this.pendingIncompleteAudio = null;
          if (!this.disposed && !this.sessionAbort.signal.aborted && pending && pending.length > 0) {
            this.launchTurnForAudio(pending);
          }
        }, this.smartTurnGraceTimeoutMs);
        return;
      }
    }

    this.launchTurnForAudio(audio);
  }

  private launchTurnForAudio(audio: Float32Array): void {
    if (this.disposed || this.sessionAbort.signal.aborted || audio.length === 0) {
      return;
    }

    // Cancel any stale in-flight turn and interrupt residual playback before dispatching the new utterance.
    const shouldInterruptPlayback = this.activeTurnAbort !== null || this.playbackPacer.isSpeaking();
    if (this.activeTurnAbort) {
      try {
        this.activeTurnAbort.abort();
      } catch {
        // Ignore prior turn abort errors.
      }
    }
    if (shouldInterruptPlayback) {
      this.playbackPacer.interrupt();
    }

    const turnAbort = new AbortController();
    this.activeTurnAbort = turnAbort;
    this.turnSequenceId += 1;
    const seq = this.turnSequenceId;

    const runPromise = this.executeTurnPipeline(audio, seq, turnAbort)
      .catch((err) => {
        if (this.disposed || turnAbort.signal.aborted) {
          return;
        }
        this.logger.warn?.('[TwilioCallSessionController] Voice turn pipeline failed', {
          sessionId: this.sessionId,
          callSid: this.callSid,
          sequenceId: seq,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => {
        if (this.activeTurnAbort === turnAbort) {
          this.activeTurnAbort = null;
        }
        if (this.activeTurnPromise === runPromise) {
          this.activeTurnPromise = null;
        }
      });

    this.activeTurnPromise = runPromise;
  }

  private async executeTurnPipeline(
    audio: Float32Array,
    sequenceId: number,
    turnAbort: AbortController,
  ): Promise<void> {
    if (this.disposed || turnAbort.signal.aborted) {
      return;
    }

    const transcriptEvents = await this.stt.transcribe(
      TwilioCallSessionController.singleChunkAsyncIterable(audio),
      sequenceId,
      turnAbort.signal,
    );

    if (this.disposed || turnAbort.signal.aborted) {
      return;
    }

    const transcript = transcriptEvents
      .filter(event => event.kind === 'final' && typeof event.text === 'string' && event.text.trim().length > 0)
      .map(event => event.text.trim())
      .join(' ')
      .trim();

    if (this.sanitizer.isBlankTranscript(transcript)) {
      this.logger.debug?.('[TwilioCallSessionController] Ignoring blank/non-speech Whisper transcript', {
        sessionId: this.sessionId,
        callSid: this.callSid,
        sequenceId,
      });
      return;
    }

    const turnGen = this.playbackPacer.getGeneration();
    let emittedFirstChunk = false;

    await this.chatTurnRunner.runTurn({
      threadId: this.threadId,
      transcript,
      callSid: this.callSid,
      defaultAgentId: this.defaultAgentId,
      signal: turnAbort.signal,
      onSentence: (sentence: string) => {
        if (this.disposed || turnAbort.signal.aborted) {
          return;
        }
        const chunks = this.sanitizer.splitIntoSpokenSentences(sentence, {
          firstMaxChars: emittedFirstChunk ? 180 : 60,
          maxChars: 180,
        });
        for (const chunk of chunks) {
          if (this.disposed || turnAbort.signal.aborted) {
            return;
          }
          if (this.playbackPacer.enqueueSentence(turnGen, chunk)) {
            emittedFirstChunk = true;
          }
        }
      },
    });
  }

  private clearSmartTurnGraceTimer(): void {
    if (this.smartTurnGraceTimer !== null) {
      this.timer.clearTimeout(this.smartTurnGraceTimer);
      this.smartTurnGraceTimer = null;
    }
  }

  private static computeRms(frame: Float32Array): number {
    if (frame.length === 0) {
      return 0;
    }
    let sumSq = 0;
    for (let i = 0; i < frame.length; i++) {
      const s = frame[i];
      sumSq += s * s;
    }
    return Math.sqrt(sumSq / frame.length);
  }

  private static async *singleChunkAsyncIterable(audio: Float32Array): AsyncGenerator<Float32Array> {
    yield audio;
  }
}
