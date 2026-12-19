// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { G711MulawCodec } from './G711MulawCodec';

/** Options controlling trailing partial frame handling during mu-law chunking. */
export interface TwilioAudioChunkOptions {
  /**
   * When true (default), pads a trailing partial frame with G.711 mu-law silence
   * (0xff) to exact 160-byte Twilio frame boundaries. When false, emits the trailing
   * partial frame without adding silence padding.
   */
  padFinalFrame?: boolean;
}

/**
 * Splits G.711 mu-law audio into 20 ms (160-byte) base64 payloads ready for
 * Twilio Media Streams `media.payload`, supporting both one-shot and streaming use.
 */
export class TwilioAudioFrameChunker {
  /** 20 ms of 8 kHz 8-bit mu-law mono audio. */
  public static readonly FRAME_BYTES = 160;

  private readonly pending = new Uint8Array(TwilioAudioFrameChunker.FRAME_BYTES);
  private pendingLength = 0;

  /**
   * Statelessly splits an arbitrary mu-law buffer into base64-encoded 160-byte
   * frames. Pads a trailing partial frame with {@link G711MulawCodec.SILENCE_BYTE}
   * unless `options.padFinalFrame` is explicitly `false`.
   */
  chunkToBase64Frames(mulaw: Uint8Array, options: TwilioAudioChunkOptions = {}): string[] {
    if (mulaw.length === 0) {
      return [];
    }

    const padFinalFrame = options.padFinalFrame !== false;
    const frameBytes = TwilioAudioFrameChunker.FRAME_BYTES;
    const frames: string[] = [];
    let offset = 0;

    while (offset + frameBytes <= mulaw.length) {
      frames.push(TwilioAudioFrameChunker.encodeSliceToBase64(mulaw, offset, frameBytes));
      offset += frameBytes;
    }

    const remainder = mulaw.length - offset;

    if (remainder > 0) {
      if (padFinalFrame) {
        const padded = new Uint8Array(frameBytes);

        padded.fill(G711MulawCodec.SILENCE_BYTE);
        padded.set(mulaw.subarray(offset), 0);
        frames.push(TwilioAudioFrameChunker.encodeSliceToBase64(padded, 0, frameBytes));
      } else {
        frames.push(TwilioAudioFrameChunker.encodeSliceToBase64(mulaw, offset, remainder));
      }
    }

    return frames;
  }

  /**
   * Accumulates incoming mu-law bytes into the streaming buffer and returns every
   * complete 160-byte frame as a base64 string.
   */
  push(mulaw: Uint8Array): string[] {
    if (mulaw.length === 0) {
      return [];
    }

    const frameBytes = TwilioAudioFrameChunker.FRAME_BYTES;
    const frames: string[] = [];
    let offset = 0;

    while (offset < mulaw.length) {
      const remaining = frameBytes - this.pendingLength;
      const take = Math.min(remaining, mulaw.length - offset);

      this.pending.set(mulaw.subarray(offset, offset + take), this.pendingLength);
      this.pendingLength += take;
      offset += take;

      if (this.pendingLength === frameBytes) {
        frames.push(TwilioAudioFrameChunker.encodeSliceToBase64(this.pending, 0, frameBytes));
        this.pendingLength = 0;
      }
    }

    return frames;
  }

  /**
   * Flushes any buffered trailing partial bytes as a single base64 frame, padded
   * with {@link G711MulawCodec.SILENCE_BYTE} to 160 bytes by default, and clears
   * the internal buffer. Returns null if no bytes are buffered.
   */
  flush(options: TwilioAudioChunkOptions = {}): string | null {
    if (this.pendingLength === 0) {
      return null;
    }

    const padFinalFrame = options.padFinalFrame !== false;
    const frameBytes = TwilioAudioFrameChunker.FRAME_BYTES;
    let payload: string;

    if (padFinalFrame) {
      this.pending.fill(G711MulawCodec.SILENCE_BYTE, this.pendingLength, frameBytes);
      payload = TwilioAudioFrameChunker.encodeSliceToBase64(this.pending, 0, frameBytes);
    } else {
      payload = TwilioAudioFrameChunker.encodeSliceToBase64(this.pending, 0, this.pendingLength);
    }

    this.pendingLength = 0;

    return payload;
  }

  /** Clears any buffered streaming remainder. */
  reset(): void {
    this.pending.fill(0);
    this.pendingLength = 0;
  }

  /** Number of trailing bytes currently held in the streaming accumulator. */
  get bufferedByteCount(): number {
    return this.pendingLength;
  }

  private static encodeSliceToBase64(bytes: Uint8Array, offset: number, length: number): string {
    return Buffer.from(bytes.buffer, bytes.byteOffset + offset, length).toString('base64');
  }
}
