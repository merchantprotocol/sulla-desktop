// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * ITU-T G.711 mu-law (PCMU) audio codec for 8 kHz mono telephony streams.
 *
 * Uses standard mu-law quantization (bias 0x84, clip 32635, bit-inverted wire
 * format where silence is 0xff) backed by precomputed static lookup tables.
 */
export class G711MulawCodec {
  /** Bit-inverted mu-law silence byte (+0 PCM). */
  public static readonly SILENCE_BYTE = 0xff;

  private static readonly BIAS = 0x84;
  private static readonly CLIP = 32635;
  private static readonly SIGN_BIT = 0x80;
  private static readonly SEGMENT_MASK = 0x70;
  private static readonly SEGMENT_SHIFT = 4;
  private static readonly QUANT_MASK = 0x0f;

  private static readonly DECODE_TABLE: Int16Array = G711MulawCodec.buildDecodeTable();
  private static readonly ENCODE_TABLE: Uint8Array = G711MulawCodec.buildEncodeTable();

  /** Decodes G.711 mu-law bytes into 16-bit signed linear PCM samples. */
  decode(mulaw: Uint8Array): Int16Array {
    const pcm = new Int16Array(mulaw.length);
    const table = G711MulawCodec.DECODE_TABLE;

    for (let i = 0; i < mulaw.length; i++) {
      pcm[i] = table[mulaw[i] & 0xff];
    }

    return pcm;
  }

  /** Encodes 16-bit signed linear PCM samples into G.711 mu-law bytes. */
  encode(pcm: Int16Array): Uint8Array {
    const mulaw = new Uint8Array(pcm.length);
    const table = G711MulawCodec.ENCODE_TABLE;

    for (let i = 0; i < pcm.length; i++) {
      mulaw[i] = table[pcm[i] & 0xffff];
    }

    return mulaw;
  }

  private static buildDecodeTable(): Int16Array {
    const table = new Int16Array(256);

    for (let byte = 0; byte < 256; byte++) {
      const inverted = (~byte) & 0xff;
      const sign = inverted & G711MulawCodec.SIGN_BIT;
      const exponent = (inverted & G711MulawCodec.SEGMENT_MASK) >> G711MulawCodec.SEGMENT_SHIFT;
      const mantissa = inverted & G711MulawCodec.QUANT_MASK;
      const magnitude = ((mantissa << 3) + G711MulawCodec.BIAS) << exponent;

      table[byte] = sign !== 0
        ? G711MulawCodec.BIAS - magnitude
        : magnitude - G711MulawCodec.BIAS;
    }

    return table;
  }

  private static buildEncodeTable(): Uint8Array {
    const table = new Uint8Array(65536);

    for (let sample = -32768; sample <= 32767; sample++) {
      table[sample & 0xffff] = G711MulawCodec.encodePcmSample(sample);
    }

    return table;
  }

  private static encodePcmSample(sample: number): number {
    let sign = 0;
    let magnitude = sample;

    if (magnitude < 0) {
      sign = G711MulawCodec.SIGN_BIT;
      magnitude = -magnitude;
    }

    if (magnitude > G711MulawCodec.CLIP) {
      magnitude = G711MulawCodec.CLIP;
    }

    magnitude += G711MulawCodec.BIAS;

    let exponent = 7;

    for (let mask = 0x4000; (magnitude & mask) === 0 && exponent > 0; mask >>= 1) {
      exponent -= 1;
    }

    const mantissa = (magnitude >> (exponent + 3)) & G711MulawCodec.QUANT_MASK;

    return (~(sign | (exponent << G711MulawCodec.SEGMENT_SHIFT) | mantissa)) & 0xff;
  }
}
