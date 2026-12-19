// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Configuration options for {@link SileroFrameBuffer}. */
export interface SileroFrameBufferOptions {
  /** Number of recent 512-sample frames retained in the pre-roll ring buffer (default: 16, ~512 ms at 16 kHz). */
  preRollFrames?: number;
}

/**
 * Accumulates variable-length 16 kHz Float32 audio chunks into exact 512-sample
 * frames required by Silero VAD, while maintaining a chronological pre-roll ring
 * buffer so speech-start and barge-in preserve the caller's opening syllables.
 */
export class SileroFrameBuffer {
  /** Exact frame length (32 ms at 16 kHz) expected by OrtSileroVad.process. */
  public static readonly FRAME_SAMPLES = 512;

  private static readonly DEFAULT_PRE_ROLL_FRAMES = 16;

  private readonly pending = new Float32Array(SileroFrameBuffer.FRAME_SAMPLES);
  private pendingLength = 0;

  private readonly preRollCapacity: number;
  private readonly preRollRing: (Float32Array | undefined)[];
  private preRollWriteIndex = 0;
  private preRollCount = 0;

  constructor(options: SileroFrameBufferOptions = {}) {
    const preRollFrames = options.preRollFrames ?? SileroFrameBuffer.DEFAULT_PRE_ROLL_FRAMES;

    if (!Number.isFinite(preRollFrames) || preRollFrames < 0 || !Number.isInteger(preRollFrames)) {
      throw new RangeError(`preRollFrames must be a non-negative integer, got ${ preRollFrames }`);
    }

    this.preRollCapacity = preRollFrames;
    this.preRollRing = new Array<Float32Array | undefined>(preRollFrames);
  }

  /**
   * Appends a variable-length 16 kHz Float32 chunk and yields every complete
   * 512-sample frame formed, recording each completed frame into the pre-roll ring.
   */
  push(chunk: Float32Array): Float32Array[] {
    if (chunk.length === 0) {
      return [];
    }

    const frames: Float32Array[] = [];
    let offset = 0;

    while (offset < chunk.length) {
      const remaining = SileroFrameBuffer.FRAME_SAMPLES - this.pendingLength;
      const take = Math.min(remaining, chunk.length - offset);

      this.pending.set(chunk.subarray(offset, offset + take), this.pendingLength);
      this.pendingLength += take;
      offset += take;

      if (this.pendingLength === SileroFrameBuffer.FRAME_SAMPLES) {
        const frame = new Float32Array(this.pending);

        this.recordPreRollFrame(frame);
        frames.push(frame);
        this.pendingLength = 0;
      }
    }

    return frames;
  }

  /**
   * Returns all retained pre-roll frames concatenated in chronological order
   * (oldest to newest). Returns an empty Float32Array when no frames are retained.
   */
  getPreRollAudio(): Float32Array {
    if (this.preRollCount === 0) {
      return new Float32Array(0);
    }

    const frameSize = SileroFrameBuffer.FRAME_SAMPLES;
    const output = new Float32Array(this.preRollCount * frameSize);
    const oldestIndex = this.preRollCount < this.preRollCapacity ? 0 : this.preRollWriteIndex;

    for (let i = 0; i < this.preRollCount; i++) {
      const ringIndex = (oldestIndex + i) % this.preRollCapacity;
      const frame = this.preRollRing[ringIndex];

      if (frame) {
        output.set(frame, i * frameSize);
      }
    }

    return output;
  }

  /**
   * Returns any remaining buffered partial samples zero-padded to 512 samples
   * and clears the remainder. Returns null if no partial samples are buffered.
   */
  flushZeroPadded(): Float32Array | null {
    if (this.pendingLength === 0) {
      return null;
    }

    const padded = new Float32Array(SileroFrameBuffer.FRAME_SAMPLES);

    padded.set(this.pending.subarray(0, this.pendingLength), 0);
    this.pendingLength = 0;

    return padded;
  }

  /** Clears pending partial samples and empties the pre-roll ring buffer. */
  reset(): void {
    this.pending.fill(0);
    this.pendingLength = 0;
    this.preRollRing.fill(undefined);
    this.preRollWriteIndex = 0;
    this.preRollCount = 0;
  }

  /** Number of partial samples currently waiting to form the next 512-sample frame. */
  get bufferedSampleCount(): number {
    return this.pendingLength;
  }

  /** Number of completed 512-sample frames currently retained in the pre-roll ring. */
  get preRollFrameCount(): number {
    return this.preRollCount;
  }

  private recordPreRollFrame(frame: Float32Array): void {
    if (this.preRollCapacity === 0) {
      return;
    }

    this.preRollRing[this.preRollWriteIndex] = new Float32Array(frame);
    this.preRollWriteIndex = (this.preRollWriteIndex + 1) % this.preRollCapacity;

    if (this.preRollCount < this.preRollCapacity) {
      this.preRollCount += 1;
    }
  }
}
