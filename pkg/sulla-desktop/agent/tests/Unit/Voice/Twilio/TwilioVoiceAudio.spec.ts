// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import {
  G711MulawCodec,
  PcmResampler,
  SileroFrameBuffer,
  SpokenTextSanitizer,
  TwilioAudioFrameChunker,
} from '@pkg/main/voice/twilio/audio';

function buildWavBuffer(options: {
  sampleRate: number;
  channels: number;
  bitsPerSample?: number;
  audioFormat?: number;
  samples: Int16Array;
  prependJunk?: Uint8Array;
  dataBeforeFmt?: boolean;
}): Buffer {
  const bitsPerSample = options.bitsPerSample ?? 16;
  const audioFormat = options.audioFormat ?? 1;
  const blockAlign = options.channels * (bitsPerSample / 8);
  const byteRate = options.sampleRate * blockAlign;

  const fmtPayload = Buffer.alloc(16);
  fmtPayload.writeUInt16LE(audioFormat, 0);
  fmtPayload.writeUInt16LE(options.channels, 2);
  fmtPayload.writeUInt32LE(options.sampleRate, 4);
  fmtPayload.writeUInt32LE(byteRate, 8);
  fmtPayload.writeUInt16LE(blockAlign, 12);
  fmtPayload.writeUInt16LE(bitsPerSample, 14);

  const fmtChunk = makeRiffChunk('fmt ', fmtPayload);

  const dataPayload = Buffer.alloc(options.samples.length * 2);
  for (let i = 0; i < options.samples.length; i++) {
    dataPayload.writeInt16LE(options.samples[i], i * 2);
  }
  const dataChunk = makeRiffChunk('data', dataPayload);

  const chunks: Buffer[] = [];
  if (options.prependJunk) {
    chunks.push(makeRiffChunk('JUNK', Buffer.from(options.prependJunk)));
  }
  if (options.dataBeforeFmt) {
    chunks.push(dataChunk, fmtChunk);
  } else {
    chunks.push(fmtChunk, dataChunk);
  }

  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 4, 'ascii');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WAVE', 8, 4, 'ascii');

  return Buffer.concat([header, body]);
}

function makeRiffChunk(id: string, payload: Buffer): Buffer {
  const pad = payload.length & 1;
  const chunk = Buffer.alloc(8 + payload.length + pad);
  chunk.write(id, 0, 4, 'ascii');
  chunk.writeUInt32LE(payload.length, 4);
  payload.copy(chunk, 8);
  return chunk;
}

function generateSinePcm(sampleRate: number, frequencyHz: number, numSamples: number, amplitude = 20_000): Int16Array {
  const pcm = new Int16Array(numSamples);
  for (let i = 0; i < numSamples; i++) {
    pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * frequencyHz * i) / sampleRate));
  }
  return pcm;
}

function computeRms(pcm: Int16Array, skipEdges = 0): number {
  const start = Math.min(skipEdges, pcm.length);
  const end = Math.max(start, pcm.length - skipEdges);
  if (end <= start) return 0;
  let sumSq = 0;
  for (let i = start; i < end; i++) {
    sumSq += pcm[i] * pcm[i];
  }
  return Math.sqrt(sumSq / (end - start));
}

describe('Epic F Story 4a & 5a — G711MulawCodec', () => {
  // Story: The caller hears clear telephony audio and Sulla receives accurate inbound speech via G.711 mu-law
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4, #5)
  // Catches: inverted bit polarity, wrong silence byte, or broken mu-law quantization corrupting phone audio
  it('roundtrips all 256 mu-law codewords, maps silence 0xff <-> 0, and clips PCM extremes cleanly', () => {
    const codec = new G711MulawCodec();

    // Silence maps cleanly between ITU-T mu-law 0xff and linear 0 PCM.
    expect(Array.from(codec.decode(new Uint8Array([G711MulawCodec.SILENCE_BYTE])))).toEqual([0]);
    expect(Array.from(codec.encode(new Int16Array([0])))).toEqual([G711MulawCodec.SILENCE_BYTE]);

    // Every decoded mu-law codeword re-encodes back to an equivalent codeword (0x7f is -0, canonicalizes to 0xff).
    const allBytes = new Uint8Array(256);
    for (let b = 0; b < 256; b++) allBytes[b] = b;
    const decoded = codec.decode(allBytes);
    const reencoded = codec.encode(decoded);

    for (let b = 0; b < 256; b++) {
      if (b === 0x7f) {
        expect(decoded[b]).toBe(0);
        expect(reencoded[b]).toBe(G711MulawCodec.SILENCE_BYTE);
      } else {
        expect(reencoded[b]).toBe(b);
      }
    }

    // Extreme signed 16-bit PCM samples clip symmetrically without overflow or sign inversion.
    const extremes = codec.decode(codec.encode(new Int16Array([-32768, -32635, 32635, 32767])));
    expect(extremes[0]).toBeLessThan(-31000);
    expect(extremes[0]).toBe(extremes[1]);
    expect(extremes[3]).toBeGreaterThan(31000);
    expect(extremes[3]).toBe(extremes[2]);

    // Empty inputs produce empty outputs.
    expect(codec.decode(new Uint8Array(0)).length).toBe(0);
    expect(codec.encode(new Int16Array(0)).length).toBe(0);
  });
});

describe('Epic F Story 4a & 5a — PcmResampler', () => {
  // Story: Inbound 8 kHz phone speech upsamples smoothly across 20 ms RTP frames to 16 kHz Float32 for Whisper/Silero
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4)
  // Catches: click/discontinuity glitches at 20 ms frame boundaries or leaked state after reset
  it('statefully upsamples 8 kHz Int16 to 16 kHz Float32 across frame boundaries and resets cleanly', () => {
    const resampler = new PcmResampler();

    const frame1 = resampler.upsample8kInt16To16kFloat32(new Int16Array([0, 16384]));
    expect(frame1.length).toBe(4);
    expect(frame1[0]).toBeCloseTo(0, 5);
    expect(frame1[1]).toBeCloseTo(0, 5);
    expect(frame1[2]).toBeCloseTo(0.25, 5);
    expect(frame1[3]).toBeCloseTo(0.5, 5);

    // Next frame starts with midpoint between previous frame's final sample (0.5) and new sample (1.0 -> 32767/32768).
    const frame2 = resampler.upsample8kInt16To16kFloat32(new Int16Array([32767]));
    expect(frame2.length).toBe(2);
    expect(frame2[0]).toBeCloseTo((0.5 + 32767 / 32768) / 2, 5);
    expect(frame2[1]).toBeCloseTo(32767 / 32768, 5);

    // Empty input does not disturb state; reset clears boundary carry-over.
    expect(resampler.upsample8kInt16To16kFloat32(new Int16Array(0)).length).toBe(0);
    resampler.reset();
    const afterReset = resampler.upsample8kInt16To16kFloat32(new Int16Array([-16384]));
    expect(afterReset[0]).toBeCloseTo(-0.5, 5);
    expect(afterReset[1]).toBeCloseTo(-0.5, 5);
  });

  // Story: Sulla's Kokoro WAV output parses reliably regardless of RIFF metadata chunks, channel layout, or slice offsets
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: broken WAV parsing when Kokoro/audio buffers include JUNK/LIST chunks, odd-sized chunks, stereo channels, or Buffer subarray offsets
  it('parses RIFF/WAVE with odd-padded JUNK chunks, data-before-fmt ordering, stereo downmix, and sliced Uint8Array offsets', () => {
    const resampler = new PcmResampler();

    // Odd-sized JUNK chunk (5 bytes + 1 pad byte) and data-before-fmt chunk ordering.
    const wav = buildWavBuffer({
      sampleRate: 24000,
      channels: 2,
      samples: new Int16Array([1000, 3000, -4000, 2000]),
      prependJunk: new Uint8Array([1, 2, 3, 4, 5]),
      dataBeforeFmt: true,
    });

    // Embed inside a larger buffer with non-zero byteOffset to verify DataView uses wav.byteOffset.
    const padded = Buffer.concat([Buffer.from([0xde, 0xad, 0xbe]), wav, Buffer.from([0xef])]);
    const sliced = new Uint8Array(padded.buffer, padded.byteOffset + 3, wav.byteLength);

    const parsed = resampler.parseWavToMonoInt16(sliced);
    expect(parsed.sampleRate).toBe(24000);
    expect(Array.from(parsed.pcm)).toEqual([2000, -1000]);
  });

  // Story: Corrupted or unsupported WAV buffers fail cleanly instead of reading garbage memory into telephony playback
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5, #8)
  // Catches: silent garbage audio or out-of-bounds reads on malformed WAV files
  it('rejects malformed, truncated, non-PCM, non-16-bit, and unaligned WAV buffers', () => {
    const resampler = new PcmResampler();

    expect(() => resampler.parseWavToMonoInt16(Buffer.from('short'))).toThrow(/Invalid WAV buffer/);
    expect(() => resampler.parseWavToMonoInt16(Buffer.from('NOTARIFFWAVE1234'))).toThrow(/Invalid WAV header/);

    const floatWav = buildWavBuffer({
      sampleRate: 24000,
      channels: 1,
      audioFormat: 3,
      samples: new Int16Array([100, 200]),
    });
    expect(() => resampler.parseWavToMonoInt16(floatWav)).toThrow(/Unsupported WAV audio format/);

    const bit24Wav = buildWavBuffer({
      sampleRate: 24000,
      channels: 1,
      bitsPerSample: 24,
      samples: new Int16Array([100, 200, 300]),
    });
    expect(() => resampler.parseWavToMonoInt16(bit24Wav)).toThrow(/Unsupported WAV bit depth/);

    const validWav = buildWavBuffer({
      sampleRate: 24000,
      channels: 1,
      samples: new Int16Array([100, 200, 300, 400]),
    });
    expect(() => resampler.parseWavToMonoInt16(validWav.subarray(0, validWav.length - 3))).toThrow(/exceeds buffer length/);
  });

  // Story: Kokoro's 24 kHz TTS downsamples cleanly to 8 kHz telephony PCM without harsh high-frequency aliasing
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: naive decimation aliasing frequencies > 4 kHz into audible phone distortion, or wrong output length
  it('downsamples 24 kHz WAV to 8 kHz preserving passband speech (1 kHz) and attenuating above-Nyquist aliasing (6 kHz)', () => {
    const resampler = new PcmResampler();

    const passband24k = generateSinePcm(24000, 1000, 2400, 20_000);
    const stopband24k = generateSinePcm(24000, 6000, 2400, 20_000);

    const passband8k = resampler.wavTo8kInt16(buildWavBuffer({ sampleRate: 24000, channels: 1, samples: passband24k }));
    const stopband8k = resampler.downsampleTo8kInt16(stopband24k, 24000);

    expect(passband8k.length).toBe(800);
    expect(stopband8k.length).toBe(800);

    const passRms = computeRms(passband8k, 40);
    const stopRms = computeRms(stopband8k, 40);

    // 1 kHz passband retains strong amplitude (~14,142 RMS); 6 kHz stopband is attenuated > 30 dB.
    expect(passRms).toBeGreaterThan(12_000);
    expect(stopRms).toBeLessThan(passRms * 0.03);

    // 8 kHz passthrough returns a copy with identical samples; invalid sample rate throws.
    const native8k = new Int16Array([10, -20, 30]);
    const copy = resampler.downsampleTo8kInt16(native8k, 8000);
    expect(Array.from(copy)).toEqual([10, -20, 30]);
    expect(copy).not.toBe(native8k);
    expect(() => resampler.downsampleTo8kInt16(native8k, 0)).toThrow(/Invalid source sample rate/);
  });
});

describe('Epic F Story 4a — SileroFrameBuffer', () => {
  // Story: Inbound 20 ms Twilio speech chunks (320 samples @ 16 kHz) frame into exact 512-sample Silero VAD frames with chronological pre-roll
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4)
  // Catches: mis-sized VAD frames crashing ONNX Silero or scrambled/clipped pre-roll losing the caller's opening syllables
  it('accumulates 320-sample chunks into exact 512-sample frames, wraps pre-roll chronologically, and flushes/resets cleanly', () => {
    const buffer = new SileroFrameBuffer({ preRollFrames: 3 });

    // Push 8 chunks of 320 samples = 2560 samples = exactly 5 frames of 512 samples.
    const emitted: Float32Array[] = [];
    let seq = 0;
    for (let c = 0; c < 8; c++) {
      const chunk = new Float32Array(320);
      for (let i = 0; i < 320; i++) chunk[i] = seq++;
      emitted.push(...buffer.push(chunk));
    }

    expect(emitted).toHaveLength(5);
    expect(buffer.bufferedSampleCount).toBe(0);
    for (let f = 0; f < 5; f++) {
      expect(emitted[f].length).toBe(512);
      expect(emitted[f][0]).toBe(f * 512);
      expect(emitted[f][511]).toBe(f * 512 + 511);
    }

    // Pre-roll ring capacity is 3 -> retains frames 2, 3, 4 in chronological order.
    expect(buffer.preRollFrameCount).toBe(3);
    const preRoll = buffer.getPreRollAudio();
    expect(preRoll.length).toBe(3 * 512);
    expect(preRoll[0]).toBe(2 * 512);
    expect(preRoll[512]).toBe(3 * 512);
    expect(preRoll[1024]).toBe(4 * 512);
    expect(preRoll[preRoll.length - 1]).toBe(5 * 512 - 1);

    // Partial remainder flushes zero-padded to 512 samples; second flush returns null.
    expect(buffer.push(new Float32Array([7, 8, 9]))).toEqual([]);
    expect(buffer.bufferedSampleCount).toBe(3);
    const flushed = buffer.flushZeroPadded();
    expect(flushed).not.toBeNull();
    expect(flushed!.length).toBe(512);
    expect(flushed![0]).toBe(7);
    expect(flushed![2]).toBe(9);
    expect(flushed![3]).toBe(0);
    expect(buffer.flushZeroPadded()).toBeNull();

    // Reset empties both partial buffer and pre-roll ring.
    buffer.reset();
    expect(buffer.bufferedSampleCount).toBe(0);
    expect(buffer.preRollFrameCount).toBe(0);
    expect(buffer.getPreRollAudio().length).toBe(0);

    // Zero pre-roll disables retention; invalid options throw.
    const noPreRoll = new SileroFrameBuffer({ preRollFrames: 0 });
    expect(noPreRoll.push(new Float32Array(512))).toHaveLength(1);
    expect(noPreRoll.preRollFrameCount).toBe(0);
    expect(() => new SileroFrameBuffer({ preRollFrames: -1 })).toThrow(RangeError);
    expect(() => new SileroFrameBuffer({ preRollFrames: 1.5 })).toThrow(RangeError);
  });
});

describe('Epic F Story 5a — TwilioAudioFrameChunker', () => {
  // Story: Outbound mu-law TTS audio chunks into exact 20 ms (160-byte) base64 payloads with silence padding on trailing frames
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: non-160-byte frames causing Twilio playback jitter or zero-byte padding creating audible clicks instead of 0xff silence
  it('chunks one-shot and streaming mu-law audio into 160-byte base64 frames with 0xff silence padding', () => {
    const chunker = new TwilioAudioFrameChunker();
    const input = new Uint8Array(350);
    input.fill(0x55);

    // One-shot with default padding -> 3 frames of 160 bytes; tail padded with 0xff.
    const paddedFrames = chunker.chunkToBase64Frames(input);
    expect(paddedFrames).toHaveLength(3);
    const frame3 = Buffer.from(paddedFrames[2], 'base64');
    expect(frame3.length).toBe(160);
    expect(frame3[0]).toBe(0x55);
    expect(frame3[29]).toBe(0x55);
    expect(frame3[30]).toBe(G711MulawCodec.SILENCE_BYTE);
    expect(frame3[159]).toBe(G711MulawCodec.SILENCE_BYTE);

    // One-shot without padding preserves exact 30-byte remainder.
    const unpaddedFrames = chunker.chunkToBase64Frames(input, { padFinalFrame: false });
    expect(unpaddedFrames).toHaveLength(3);
    expect(Buffer.from(unpaddedFrames[2], 'base64').length).toBe(30);

    // Streaming push across unaligned boundaries + flush.
    expect(chunker.push(new Uint8Array(100).fill(0x11))).toEqual([]);
    expect(chunker.bufferedByteCount).toBe(100);
    const streamed = chunker.push(new Uint8Array(100).fill(0x22));
    expect(streamed).toHaveLength(1);
    const firstStreamed = Buffer.from(streamed[0], 'base64');
    expect(firstStreamed.length).toBe(160);
    expect(firstStreamed[99]).toBe(0x11);
    expect(firstStreamed[100]).toBe(0x22);
    expect(chunker.bufferedByteCount).toBe(40);

    const flushed = chunker.flush();
    expect(flushed).not.toBeNull();
    const flushedBuf = Buffer.from(flushed!, 'base64');
    expect(flushedBuf.length).toBe(160);
    expect(flushedBuf[39]).toBe(0x22);
    expect(flushedBuf[40]).toBe(G711MulawCodec.SILENCE_BYTE);
    expect(chunker.flush()).toBeNull();

    // Reset drops buffered remainder.
    chunker.push(new Uint8Array(25).fill(0x33));
    chunker.reset();
    expect(chunker.bufferedByteCount).toBe(0);
    expect(chunker.flush()).toBeNull();
    expect(chunker.chunkToBase64Frames(new Uint8Array(0))).toEqual([]);
  });
});

describe('Epic F Story 4a & 5a — SpokenTextSanitizer', () => {
  // Story: Sulla never reads raw Visual Reply HTML, CSS, markdown, code blocks, or protocol wrappers aloud on the phone
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: ugly HTML tags, CSS rules, citations, <AGENT_DONE>, channel tags, or fenced code spoken aloud during a phone call
  it('strips Visual Reply HTML, CSS, protocol tags, fenced code, bare URLs, and markdown into natural speech', () => {
    const sanitizer = new SpokenTextSanitizer();

    const rawVisualReply = [
      '<html>',
      '<head><title>Ignored</title></head>',
      '<style>.card { color: #ff0000; padding: 22px; }</style>',
      '<article style="padding:22px;background:var(--surface-1)">',
      '  <h2>Calendar updated</h2>',
      '  <p>I moved your <strong>3 p.m.</strong> meeting with <a href="https://example.com/cal">Dr. Smith</a> &amp; sent a note &mdash; check [the link](https://example.com/x).</p>',
      '  <!-- internal comment -->',
      '  <script>alert("xss")</script>',
      '</article>',
      '```ts\nconst secret = () => { return 42; };\n```',
      'Visit https://sulladesktop.com/docs or run `sulla twilio/status` instead of `const longCode = (a, b) => { return [a, b].map(x => x + 1); };`.',
      '<citations><source num="1" title="Calendar" origin="local" /></citations>',
      '<channel:heartbeat>internal ping</channel:heartbeat>',
      '<overheard>private whisper</overheard>',
      '⟦SULLA_A2A:abc123⟧',
      '<AGENT_DONE>Completed task. Needs user input: no</AGENT_DONE>',
      '</html>',
    ].join('\n');

    const spoken = sanitizer.sanitize(rawVisualReply);
    expect(spoken).toContain('Calendar updated');
    expect(spoken).toContain('3 p.m.');
    expect(spoken).toContain('Dr. Smith & sent a note — check the link.');
    expect(spoken).toContain('sulla twilio/status');

    // None of the markup, CSS, scripts, code, URLs, or protocol wrappers may survive.
    expect(spoken).not.toMatch(/<[^>]+>/);
    expect(spoken).not.toContain('padding:22px');
    expect(spoken).not.toContain('#ff0000');
    expect(spoken).not.toContain('alert(');
    expect(spoken).not.toContain('const secret');
    expect(spoken).not.toContain('longCode');
    expect(spoken).not.toContain('https://');
    expect(spoken).not.toContain('internal ping');
    expect(spoken).not.toContain('private whisper');
    expect(spoken).not.toContain('SULLA_A2A');
    expect(spoken).not.toContain('Completed task');
    expect(spoken).not.toContain('Ignored');
  });

  // Story: Explicit <speak> blocks override surrounding agent prose so Sulla reads only the intended spoken script
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: non-spoken commentary outside <speak> leaking into phone audio
  it('prefers explicit <speak> blocks when present and strips markdown emphasis/lists/tables', () => {
    const sanitizer = new SpokenTextSanitizer();

    const withSpeak = 'Internal notes <speak>First **important** point.</speak> hidden <speak>Second _clear_ point.</speak>';
    expect(sanitizer.sanitize(withSpeak)).toBe('First important point. Second clear point.');

    const markdown = [
      '# Status',
      '- [x] Deployed **service**',
      '1. Checked ~~old~~ logs',
      '| Metric | Value |',
      '| --- | --- |',
      '| Latency | 120ms |',
    ].join('\n');
    const cleanMd = sanitizer.sanitize(markdown);
    expect(cleanMd).toBe('Status Deployed service Checked old logs Metric Value Latency 120ms');
  });

  // Story: Whisper non-speech noise artifacts never trigger phantom chat turns during a live call
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#4, #8)
  // Catches: "[BLANK_AUDIO]", "(silence)", music symbols, or punctuation-only output dispatching bogus Sulla turns
  it('detects blank and Whisper non-speech artifact transcripts while preserving real speech', () => {
    const sanitizer = new SpokenTextSanitizer();

    for (const blank of [
      '',
      '   ',
      '...',
      '?!',
      '[BLANK_AUDIO]',
      '(silence)',
      '[inaudible] (laughter)',
      '[music playing] ♪♫',
      '(background noise) [coughing]',
    ]) {
      expect(sanitizer.isBlankTranscript(blank), `expected blank: ${ blank }`).toBe(true);
    }

    for (const speech of ['Hi', 'Yes.', '[music] Hey Sulla, check my calendar', '42']) {
      expect(sanitizer.isBlankTranscript(speech), `expected speech: ${ speech }`).toBe(false);
    }
  });

  // Story: Sulla speaks its first sentence chunk quickly for low latency without mangling abbreviations
  // Asked: 2026-12-18 · Source: /mnt/sulla-files/Memory/sulla/twilio-voice-calls/ACCEPTANCE.md (#5)
  // Catches: awkward breaks on "Dr." or "p.m.", or oversized first chunk delaying time-to-first-audio
  it('splits spoken text into fast first chunk and natural subsequent sentences while keeping abbreviations intact', () => {
    const sanitizer = new SpokenTextSanitizer();

    const abbrevText = 'Dr. Smith confirmed the 3 p.m. call with Mrs. Jones. Everything is ready now!';
    const abbrevSentences = sanitizer.splitIntoSpokenSentences(abbrevText, { firstMaxChars: 80, maxChars: 180 });
    expect(abbrevSentences).toEqual([
      'Dr. Smith confirmed the 3 p.m. call with Mrs. Jones.',
      'Everything is ready now!',
    ]);

    // Long first sentence splits cleanly at clause punctuation within firstMaxChars=60.
    const longFirst = 'Your deployment finished cleanly on production, and all health checks are passing right now with zero errors across the cluster.';
    const chunks = sanitizer.splitIntoSpokenSentences(longFirst, { firstMaxChars: 60, maxChars: 120 });
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks[0].length).toBeLessThanOrEqual(60);
    expect(chunks[0]).toBe('Your deployment finished cleanly on production,');
    expect(chunks.join(' ')).toBe(longFirst);
  });
});
