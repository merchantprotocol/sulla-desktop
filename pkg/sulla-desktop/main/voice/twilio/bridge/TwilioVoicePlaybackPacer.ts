// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { G711MulawCodec } from '../audio/G711MulawCodec';
import { PcmResampler } from '../audio/PcmResampler';
import { TwilioAudioFrameChunker } from '../audio/TwilioAudioFrameChunker';
import type { TwilioVoiceLogger } from '../TwilioVoiceTypes';

const DEFAULT_FRAME_INTERVAL_MS = 20;

export interface TwilioPlaybackSessionPort {
  sendMediaFrame(base64Mulaw: string): boolean;
  sendMark(name: string): boolean;
  sendClear(): boolean;
  isClosed?(): boolean;
}

export interface TwilioPlaybackTtsPort {
  synthesizeWav(text: string, signal: AbortSignal): Promise<Buffer | Uint8Array | null>;
  cancelTurn?(): void;
}

export interface TwilioPlaybackVoiceSessionPort {
  cancelTurn(): string | void;
}

export interface TwilioPlaybackTimer {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface TwilioVoicePlaybackPacerOptions {
  session: TwilioPlaybackSessionPort;
  tts: TwilioPlaybackTtsPort;
  voiceSession?: TwilioPlaybackVoiceSessionPort;
  resampler?: PcmResampler;
  mulawCodec?: G711MulawCodec;
  frameChunker?: TwilioAudioFrameChunker;
  timer?: TwilioPlaybackTimer;
  frameIntervalMs?: number;
  logger?: TwilioVoiceLogger;
}

interface QueuedSentence {
  generation: number;
  text: string;
}

type OutboundQueueItem =
  | { kind: 'frame'; generation: number; payload: string }
  | { kind: 'mark'; generation: number; name: string };

/**
 * Coordinates sequential Kokoro TTS synthesis, 20 ms G.711 mu-law frame pacing,
 * Twilio `mark` completion tracking, and generation-scoped barge-in cancellation
 * for one active Twilio Media Streams call session.
 */
export class TwilioVoicePlaybackPacer {
  private readonly session: TwilioPlaybackSessionPort;
  private readonly tts: TwilioPlaybackTtsPort;
  private readonly voiceSession?: TwilioPlaybackVoiceSessionPort;
  private readonly resampler: PcmResampler;
  private readonly mulawCodec: G711MulawCodec;
  private readonly frameChunker: TwilioAudioFrameChunker;
  private readonly timer: TwilioPlaybackTimer;
  private readonly frameIntervalMs: number;
  private readonly logger: TwilioVoiceLogger;

  private readonly sentenceQueue: QueuedSentence[] = [];
  private readonly outboundQueue: OutboundQueueItem[] = [];
  private readonly pendingMarks = new Set<string>();

  private playbackGeneration = 0;
  private markSequence = 0;
  private speaking = false;
  private synthesizing = false;
  private disposed = false;
  private activeTtsAbort: AbortController | null = null;
  private pacingTimer: ReturnType<typeof setTimeout> | null = null;
  private synthesisIdleWaiters: Array<() => void> = [];

  constructor(options: TwilioVoicePlaybackPacerOptions) {
    const frameIntervalMs = options.frameIntervalMs ?? DEFAULT_FRAME_INTERVAL_MS;
    if (!Number.isFinite(frameIntervalMs) || frameIntervalMs <= 0) {
      throw new RangeError('frameIntervalMs must be a positive finite number.');
    }

    this.session = options.session;
    this.tts = options.tts;
    this.voiceSession = options.voiceSession;
    this.resampler = options.resampler ?? new PcmResampler();
    this.mulawCodec = options.mulawCodec ?? new G711MulawCodec();
    this.frameChunker = options.frameChunker ?? new TwilioAudioFrameChunker();
    this.timer = options.timer ?? {
      setTimeout: (cb, ms) => setTimeout(cb, ms),
      clearTimeout: handle => clearTimeout(handle),
    };
    this.frameIntervalMs = frameIntervalMs;
    this.logger = options.logger ?? {};
  }

  /** Current playback generation; bumped on every `interrupt()`. */
  getGeneration(): number {
    return this.playbackGeneration;
  }

  /** True while sentences are queued/synthesizing, frames are pacing, or a mark echo is pending. */
  isSpeaking(): boolean {
    return this.speaking;
  }

  getPendingSentenceCount(): number {
    return this.sentenceQueue.length;
  }

  getPendingFrameCount(): number {
    return this.outboundQueue.reduce((count, item) => count + (item.kind === 'frame' ? 1 : 0), 0);
  }

  /**
   * Enqueues one spoken sentence for sequential Kokoro synthesis and paced
   * 20 ms mu-law delivery. Silently drops stale generations or blank text.
   */
  enqueueSentence(turnGen: number, text: string): boolean {
    if (this.disposed || this.session.isClosed?.()) {
      return false;
    }
    if (turnGen !== this.playbackGeneration) {
      return false;
    }

    const trimmed = typeof text === 'string' ? text.trim() : '';
    if (!trimmed) {
      return false;
    }

    this.speaking = true;
    this.sentenceQueue.push({ generation: turnGen, text: trimmed });
    void this.pumpSynthesis();
    return true;
  }

  /**
   * Handles Twilio's echoed `mark` event. Clears `isSpeaking` only when the
   * mark belongs to the current generation and no further work is pending.
   */
  handleMark(name: string): void {
    if (this.disposed || typeof name !== 'string' || !name) {
      return;
    }
    if (!this.pendingMarks.delete(name)) {
      return;
    }
    this.recomputeSpeakingState();
  }

  /**
   * Immediately interrupts active playback (barge-in or hangup): bumps the
   * generation, clears pending sentence/frame queues, cancels active pacing
   * timers and Kokoro synthesis, sends Twilio `clear`, and clears `isSpeaking`.
   */
  interrupt(): number {
    this.playbackGeneration += 1;
    this.sentenceQueue.length = 0;
    this.outboundQueue.length = 0;
    this.pendingMarks.clear();
    this.clearPacingTimer();

    const activeAbort = this.activeTtsAbort;
    this.activeTtsAbort = null;
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // Ignore abort errors during interrupt.
      }
    }

    try {
      this.voiceSession?.cancelTurn();
    } catch {
      // Ignore voice session cancellation errors.
    }
    try {
      this.tts.cancelTurn?.();
    } catch {
      // Ignore TTS cancellation errors.
    }

    if (!this.session.isClosed?.()) {
      try {
        this.session.sendClear();
      } catch {
        // Ignore outbound send errors on closing sockets.
      }
    }

    this.speaking = false;
    return this.playbackGeneration;
  }

  /** Resolves once the sequential synthesis worker has drained its current queue. */
  waitForSynthesisIdle(): Promise<void> {
    if (!this.synthesizing && this.sentenceQueue.length === 0) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.synthesisIdleWaiters.push(resolve);
    });
  }

  /** Permanently disposes the pacer (idempotent). */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.interrupt();
    this.notifySynthesisIdle();
  }

  private async pumpSynthesis(): Promise<void> {
    if (this.synthesizing) {
      return;
    }
    this.synthesizing = true;

    try {
      while (!this.disposed && this.sentenceQueue.length > 0) {
        const next = this.sentenceQueue.shift()!;
        if (next.generation !== this.playbackGeneration || this.session.isClosed?.()) {
          continue;
        }

        const abortController = new AbortController();
        this.activeTtsAbort = abortController;

        let wav: Buffer | Uint8Array | null = null;
        try {
          wav = await this.tts.synthesizeWav(next.text, abortController.signal);
        } catch (err) {
          if (abortController.signal.aborted || next.generation !== this.playbackGeneration || this.disposed) {
            continue;
          }
          this.logger.warn?.('[TwilioVoicePlaybackPacer] Kokoro synthesis failed for sentence; skipping', {
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        } finally {
          if (this.activeTtsAbort === abortController) {
            this.activeTtsAbort = null;
          }
        }

        if (
          this.disposed ||
          abortController.signal.aborted ||
          next.generation !== this.playbackGeneration ||
          this.session.isClosed?.() ||
          !wav ||
          wav.byteLength === 0
        ) {
          continue;
        }

        let frames: string[];
        try {
          const pcm8k = this.resampler.wavTo8kInt16(wav);
          const mulaw = this.mulawCodec.encode(pcm8k);
          frames = this.frameChunker.chunkToBase64Frames(mulaw);
        } catch (err) {
          this.logger.warn?.('[TwilioVoicePlaybackPacer] WAV-to-mulaw conversion failed; skipping sentence', {
            error: err instanceof Error ? err.message : String(err),
          });
          continue;
        }

        if (frames.length === 0 || next.generation !== this.playbackGeneration || this.disposed) {
          continue;
        }

        for (const payload of frames) {
          this.outboundQueue.push({
            kind: 'frame',
            generation: next.generation,
            payload,
          });
        }

        this.markSequence += 1;
        const markName = `twilio-voice-g${ next.generation }-m${ this.markSequence }`;
        this.outboundQueue.push({
          kind: 'mark',
          generation: next.generation,
          name: markName,
        });

        this.speaking = true;
        this.ensurePacingStarted();
      }
    } finally {
      this.synthesizing = false;
      this.recomputeSpeakingState();
      this.notifySynthesisIdle();
    }
  }

  private ensurePacingStarted(): void {
    if (this.pacingTimer !== null || this.disposed || this.outboundQueue.length === 0) {
      return;
    }
    this.drainNextOutboundStep();
  }

  private drainNextOutboundStep(): void {
    this.pacingTimer = null;

    if (this.disposed || this.session.isClosed?.()) {
      this.outboundQueue.length = 0;
      this.recomputeSpeakingState();
      return;
    }

    while (this.outboundQueue.length > 0) {
      const item = this.outboundQueue.shift()!;
      if (item.generation !== this.playbackGeneration) {
        continue;
      }

      if (item.kind === 'mark') {
        this.pendingMarks.add(item.name);
        const sent = this.session.sendMark(item.name);
        if (!sent) {
          this.pendingMarks.delete(item.name);
        }
        continue;
      }

      const sent = this.session.sendMediaFrame(item.payload);
      if (!sent) {
        this.outboundQueue.length = 0;
        this.recomputeSpeakingState();
        return;
      }

      // Flush any immediately trailing mark(s) right after the final media frame
      // of a sentence so Twilio echoes the mark as soon as those frames finish.
      while (this.outboundQueue.length > 0 && this.outboundQueue[0].kind === 'mark') {
        const markItem = this.outboundQueue.shift()!;
        if (markItem.kind === 'mark' && markItem.generation === this.playbackGeneration) {
          this.pendingMarks.add(markItem.name);
          const markSent = this.session.sendMark(markItem.name);
          if (!markSent) {
            this.pendingMarks.delete(markItem.name);
          }
        }
      }

      if (this.outboundQueue.length > 0) {
        this.pacingTimer = this.timer.setTimeout(() => {
          this.drainNextOutboundStep();
        }, this.frameIntervalMs);
      } else {
        this.recomputeSpeakingState();
      }
      return;
    }

    this.recomputeSpeakingState();
  }

  private clearPacingTimer(): void {
    if (this.pacingTimer !== null) {
      this.timer.clearTimeout(this.pacingTimer);
      this.pacingTimer = null;
    }
  }

  private recomputeSpeakingState(): void {
    if (this.disposed) {
      this.speaking = false;
      return;
    }
    this.speaking = this.synthesizing ||
      this.sentenceQueue.length > 0 ||
      this.outboundQueue.length > 0 ||
      this.pendingMarks.size > 0;
  }

  private notifySynthesisIdle(): void {
    if (this.synthesizing || this.sentenceQueue.length > 0) {
      return;
    }
    const waiters = this.synthesisIdleWaiters;
    this.synthesisIdleWaiters = [];
    for (const resolve of waiters) {
      resolve();
    }
  }
}
