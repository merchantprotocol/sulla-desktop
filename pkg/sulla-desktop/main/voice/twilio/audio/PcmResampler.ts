// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Decoded mono 16-bit PCM payload extracted from a RIFF/WAVE buffer. */
export interface ParsedWavPcm {
  sampleRate: number;
  pcm:        Int16Array;
}

/**
 * Sample-rate converter and RIFF/WAVE parser bridging 8 kHz telephony PCM,
 * 16 kHz Float32 VAD/STT audio, and higher-rate (e.g. 24 kHz Kokoro) WAV output.
 */
export class PcmResampler {
  private static readonly TARGET_TELEPHONY_RATE = 8000;
  private static readonly LOW_PASS_CUTOFF_HZ = 3200;
  private static readonly MIN_FIR_HALF_WIDTH = 16;
  private static readonly MAX_FIR_HALF_WIDTH = 64;
  private static readonly INT16_SCALE = 32768;
  private static readonly INT16_MIN = -32768;
  private static readonly INT16_MAX = 32767;

  private lastUpsampleSample: number | null = null;
  private cachedLowPass: { sourceSampleRate: number; kernel: Float64Array } | null = null;

  /**
   * Statefully upsamples 8 kHz Int16 PCM to 16 kHz Float32 normalized to [-1, 1]
   * using linear interpolation. Carries the last sample across consecutive calls
   * so 20 ms frame boundaries remain continuous and glitch-free.
   */
  upsample8kInt16To16kFloat32(pcm8k: Int16Array): Float32Array {
    const length = pcm8k.length;

    if (length === 0) {
      return new Float32Array(0);
    }

    const out = new Float32Array(length * 2);
    let prev = this.lastUpsampleSample;

    for (let i = 0; i < length; i++) {
      const curr = pcm8k[i] / PcmResampler.INT16_SCALE;
      const midpoint = prev === null ? curr : (prev + curr) * 0.5;

      out[i * 2] = midpoint;
      out[i * 2 + 1] = curr;
      prev = curr;
    }

    this.lastUpsampleSample = prev;

    return out;
  }

  /** Resets stateful upsampling history between calls or turns. */
  reset(): void {
    this.lastUpsampleSample = null;
  }

  /**
   * Parses a RIFF/WAVE buffer by walking subchunks (`fmt ` and `data`) cleanly,
   * skipping unknown chunks (such as `LIST`, `JUNK`, `fact`) and downmixing
   * multi-channel 16-bit PCM to mono Int16.
   */
  parseWavToMonoInt16(wav: Buffer | Uint8Array): ParsedWavPcm {
    if (wav.byteLength < 12) {
      throw new Error(`Invalid WAV buffer: expected at least 12 bytes, got ${ wav.byteLength }`);
    }

    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    const riffTag = PcmResampler.readAscii(view, 0, 4);
    const waveTag = PcmResampler.readAscii(view, 8, 4);

    if (riffTag !== 'RIFF' || waveTag !== 'WAVE') {
      throw new Error(`Invalid WAV header: expected RIFF/WAVE, got "${ riffTag }"/"${ waveTag }"`);
    }

    let foundFmt = false;
    let audioFormat = 0;
    let numChannels = 0;
    let sampleRate = 0;
    let bitsPerSample = 0;

    let dataOffset = -1;
    let dataSize = 0;

    let offset = 12;

    while (offset + 8 <= wav.byteLength) {
      const chunkId = PcmResampler.readAscii(view, offset, 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const chunkStart = offset + 8;
      const chunkEnd = chunkStart + chunkSize;

      if (chunkEnd > wav.byteLength) {
        throw new Error(`Invalid WAV chunk "${ chunkId }": declared size ${ chunkSize } exceeds buffer length ${ wav.byteLength }`);
      }

      if (chunkId === 'fmt ') {
        if (chunkSize < 16) {
          throw new Error(`Invalid WAV fmt chunk: expected at least 16 bytes, got ${ chunkSize }`);
        }
        audioFormat = view.getUint16(chunkStart, true);
        numChannels = view.getUint16(chunkStart + 2, true);
        sampleRate = view.getUint32(chunkStart + 4, true);
        bitsPerSample = view.getUint16(chunkStart + 14, true);
        foundFmt = true;
      } else if (chunkId === 'data') {
        dataOffset = chunkStart;
        dataSize = chunkSize;
      }

      // RIFF chunks are word-aligned: odd-sized chunks carry one trailing pad byte.
      offset = chunkEnd + (chunkSize & 1);
    }

    if (!foundFmt) {
      throw new Error('Invalid WAV buffer: missing required "fmt " subchunk');
    }

    if (audioFormat !== 1) {
      throw new Error(`Unsupported WAV audio format: ${ audioFormat } (expected 1 for linear PCM)`);
    }

    if (bitsPerSample !== 16) {
      throw new Error(`Unsupported WAV bit depth: ${ bitsPerSample } (expected 16-bit PCM)`);
    }

    if (numChannels < 1) {
      throw new Error(`Invalid WAV channel count: ${ numChannels }`);
    }

    if (sampleRate <= 0) {
      throw new Error(`Invalid WAV sample rate: ${ sampleRate }`);
    }

    if (dataOffset < 0) {
      throw new Error('Invalid WAV buffer: missing required "data" subchunk');
    }

    const frameByteWidth = numChannels * 2;

    if (dataSize % frameByteWidth !== 0) {
      throw new Error(`Invalid WAV data chunk size ${ dataSize }: not aligned to ${ frameByteWidth }-byte PCM frames`);
    }

    const frameCount = dataSize / frameByteWidth;
    const pcm = new Int16Array(frameCount);

    if (numChannels === 1) {
      for (let i = 0; i < frameCount; i++) {
        pcm[i] = view.getInt16(dataOffset + i * 2, true);
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        let sum = 0;
        const base = dataOffset + i * frameByteWidth;

        for (let ch = 0; ch < numChannels; ch++) {
          sum += view.getInt16(base + ch * 2, true);
        }

        pcm[i] = PcmResampler.clampInt16(Math.round(sum / numChannels));
      }
    }

    return { sampleRate, pcm };
  }

  /**
   * Downsamples mono Int16 PCM from `sourceSampleRate` to 8 kHz Int16.
   * Applies a Blackman-windowed sinc low-pass anti-aliasing filter (3.2 kHz cutoff)
   * before linear-interpolated decimation when downsampling from rates above 8 kHz.
   */
  downsampleTo8kInt16(pcm: Int16Array, sourceSampleRate: number): Int16Array {
    if (!Number.isFinite(sourceSampleRate) || sourceSampleRate <= 0) {
      throw new Error(`Invalid source sample rate: ${ sourceSampleRate }`);
    }

    if (pcm.length === 0) {
      return new Int16Array(0);
    }

    if (sourceSampleRate === PcmResampler.TARGET_TELEPHONY_RATE) {
      return new Int16Array(pcm);
    }

    const source = sourceSampleRate > PcmResampler.TARGET_TELEPHONY_RATE
      ? this.applyLowPassFilter(pcm, sourceSampleRate)
      : Float64Array.from(pcm);

    const outLength = Math.max(1, Math.round((pcm.length * PcmResampler.TARGET_TELEPHONY_RATE) / sourceSampleRate));
    const ratio = sourceSampleRate / PcmResampler.TARGET_TELEPHONY_RATE;
    const out = new Int16Array(outLength);
    const maxIndex = source.length - 1;

    for (let i = 0; i < outLength; i++) {
      const srcPos = i * ratio;
      const idx0 = Math.floor(srcPos);
      const frac = srcPos - idx0;
      const s0 = source[idx0 < maxIndex ? idx0 : maxIndex];
      const s1 = source[idx0 + 1 < maxIndex ? idx0 + 1 : maxIndex];
      const interpolated = s0 + (s1 - s0) * frac;

      out[i] = PcmResampler.clampInt16(Math.round(interpolated));
    }

    return out;
  }

  /** Convenience helper composing RIFF/WAVE parsing and anti-aliased 8 kHz downsampling. */
  wavTo8kInt16(wav: Buffer | Uint8Array): Int16Array {
    const parsed = this.parseWavToMonoInt16(wav);

    return this.downsampleTo8kInt16(parsed.pcm, parsed.sampleRate);
  }

  private applyLowPassFilter(pcm: Int16Array, sourceSampleRate: number): Float64Array {
    const kernel = this.getLowPassKernel(sourceSampleRate);
    const halfWidth = (kernel.length - 1) >> 1;
    const length = pcm.length;
    const filtered = new Float64Array(length);
    const maxIndex = length - 1;

    for (let i = 0; i < length; i++) {
      let acc = 0;

      for (let k = -halfWidth; k <= halfWidth; k++) {
        let sampleIndex = i + k;

        if (sampleIndex < 0) {
          sampleIndex = 0;
        } else if (sampleIndex > maxIndex) {
          sampleIndex = maxIndex;
        }

        acc += pcm[sampleIndex] * kernel[k + halfWidth];
      }

      filtered[i] = acc;
    }

    return filtered;
  }

  private getLowPassKernel(sourceSampleRate: number): Float64Array {
    if (this.cachedLowPass && this.cachedLowPass.sourceSampleRate === sourceSampleRate) {
      return this.cachedLowPass.kernel;
    }

    const ratio = sourceSampleRate / PcmResampler.TARGET_TELEPHONY_RATE;
    const halfWidth = Math.min(
      PcmResampler.MAX_FIR_HALF_WIDTH,
      Math.max(PcmResampler.MIN_FIR_HALF_WIDTH, Math.round(16 * ratio)),
    );
    const taps = halfWidth * 2 + 1;
    const kernel = new Float64Array(taps);
    const normalizedCutoff = PcmResampler.LOW_PASS_CUTOFF_HZ / sourceSampleRate;
    const twoPi = 2 * Math.PI;
    const denominator = taps - 1;

    let sum = 0;

    for (let k = 0; k < taps; k++) {
      const n = k - halfWidth;
      const sinc = n === 0
        ? 2 * normalizedCutoff
        : Math.sin(twoPi * normalizedCutoff * n) / (Math.PI * n);
      const cos1 = 0.5 * Math.cos((twoPi * k) / denominator);
      const cos2 = 0.08 * Math.cos((2 * twoPi * k) / denominator);
      const blackman = 0.42 - cos1 + cos2;
      const value = sinc * blackman;

      kernel[k] = value;
      sum += value;
    }

    if (sum !== 0) {
      for (let k = 0; k < taps; k++) {
        kernel[k] /= sum;
      }
    }

    this.cachedLowPass = { sourceSampleRate, kernel };

    return kernel;
  }

  private static readAscii(view: DataView, offset: number, length: number): string {
    let result = '';

    for (let i = 0; i < length; i++) {
      result += String.fromCharCode(view.getUint8(offset + i));
    }

    return result;
  }

  private static clampInt16(value: number): number {
    if (value > PcmResampler.INT16_MAX) {
      return PcmResampler.INT16_MAX;
    }
    if (value < PcmResampler.INT16_MIN) {
      return PcmResampler.INT16_MIN;
    }

    return value;
  }
}
