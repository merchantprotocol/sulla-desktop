// SPDX-License-Identifier: GPL-2.0-or-later
import { mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { extractIndexText, IndexTextExtractor, MAX_DOCUMENT_BYTES, OcrExecutionGate } from '../src/extractor.js';

const temporaryDirectories:string[] = [];
afterEach(async() => {
  await Promise.all(temporaryDirectories.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

async function createTemporaryFile(name:string, contents = 'fixture'):Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'files-index-extractor-'));
  temporaryDirectories.push(directory);
  const path = join(directory, name);
  await writeFile(path, contents);
  return path;
}

describe('extractIndexText', () => {
  it('rejects files above the indexing byte budget before invoking an extractor', async() => {
    // risk: native-memory — prevents oversized user files from expanding into extractor Buffers/WASM.
    const directory = await mkdtemp(join(tmpdir(), 'files-index-cap-'));
    temporaryDirectories.push(directory);
    const path = join(directory, 'large.txt');
    const file = await open(path, 'w');
    await file.truncate(MAX_DOCUMENT_BYTES + 1);
    await file.close();

    const result = await extractIndexText(path, 'text/plain');
    expect(result.status).toBe('unsupported');
    expect(result.text).toBeNull();
    expect(result.reasonCode).toBe('document_too_large');
  });

  it.each([undefined, '4'])('limits image Tesseract to one OpenMP thread when the inherited limit is %s', async inheritedLimit => {
    // risk: resource-exhaustion — prevent per-process OpenMP fan-out on screenshot bursts.
    const originalLimit = process.env.OMP_THREAD_LIMIT;
    if (inheritedLimit === undefined) delete process.env.OMP_THREAD_LIMIT;
    else process.env.OMP_THREAD_LIMIT = inheritedLimit;
    try {
      const path = await createTemporaryFile('image.png');
      const invocations:Array<{ binary:string; args:string[]; env:NodeJS.ProcessEnv | undefined }> = [];
      const extractor = new IndexTextExtractor({
        commandRunner: async(binary, args, options) => {
          invocations.push({ binary, args, env: options.env });
          return { stdout: 'image OCR text' };
        },
        ocrGate: new OcrExecutionGate()
      });

      const result = await extractor.extract(path, 'image/png');

      expect(result.text).toBe('image OCR text');
      expect(invocations).toHaveLength(1);
      expect(invocations[0]).toMatchObject({ binary: 'tesseract', args: [path, 'stdout', '-l', 'eng'] });
      expect(invocations[0].env?.OMP_THREAD_LIMIT).toBe('1');
    } finally {
      if (originalLimit === undefined) delete process.env.OMP_THREAD_LIMIT;
      else process.env.OMP_THREAD_LIMIT = originalLimit;
    }
  });

  it('limits scanned-PDF fallback Tesseract to one OpenMP thread', async() => {
    // risk: resource-exhaustion — scanned PDFs must use the same bounded OCR path as images.
    const path = await createTemporaryFile('scanned.pdf');
    const invocations:Array<{ binary:string; args:string[]; env:NodeJS.ProcessEnv | undefined }> = [];
    const extractor = new IndexTextExtractor({
      commandRunner: async(binary, args, options) => {
        invocations.push({ binary, args, env: options.env });
        if (binary === 'pdftotext') return { stdout: 'short' };
        if (binary === 'pdftoppm') {
          await writeFile(`${ args[args.length - 1] }-1.png`, 'fake rendered page');
          return { stdout: '' };
        }
        if (binary === 'tesseract') return { stdout: 'scanned OCR text' };
        throw new Error(`Unexpected command: ${ binary }`);
      },
      ocrGate: new OcrExecutionGate()
    });

    const result = await extractor.extract(path, 'application/pdf');
    const tesseract = invocations.find(invocation => invocation.binary === 'tesseract');

    expect(result.text).toBe('scanned OCR text');
    expect(invocations.map(invocation => invocation.binary)).toEqual(['pdftotext', 'pdftoppm', 'tesseract']);
    expect(tesseract?.args).toEqual([expect.stringMatching(/page-1[.]png$/), 'stdout', '-l', 'eng']);
    expect(tesseract?.env?.OMP_THREAD_LIMIT).toBe('1');
  });

  it('serializes image OCR across extractor instances and resolves every image', async() => {
    // risk: resource-exhaustion — indexing workers must not start overlapping Tesseract processes.
    const paths = await Promise.all(Array.from({ length: 4 }, (_value, index) => createTemporaryFile(`image-${ index }.png`)));
    let active = 0;
    let peak = 0;
    const extractorRunner = async(binary:string, args:string[]) => {
      if (binary !== 'tesseract') throw new Error(`Unexpected command: ${ binary }`);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise(resolve => setTimeout(resolve, 10));
      active -= 1;
      return { stdout: basename(args[0]) };
    };
    const extractors = paths.map(() => new IndexTextExtractor({ commandRunner: extractorRunner }));

    const results = await Promise.all(paths.map((path, index) => extractors[index].extract(path, 'image/png')));

    expect(peak).toBe(1);
    expect(results.map(result => result.text)).toEqual(paths.map(path => basename(path)));
    expect(results.every(result => result.status === 'indexed')).toBe(true);
  });

  it('releases the OCR gate after a Tesseract failure so queued OCR can proceed', async() => {
    // risk: availability — a failed native command must not strand subsequent OCR jobs.
    const firstPath = await createTemporaryFile('first.png');
    const secondPath = await createTemporaryFile('second.png');
    let signalStarted!:() => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    let releaseFirst!:() => void;
    const firstCommand = new Promise<void>(resolve => { releaseFirst = resolve; });
    let calls = 0;
    const extractor = new IndexTextExtractor({
      commandRunner: async() => {
        calls += 1;
        if (calls === 1) {
          signalStarted();
          await firstCommand;
          throw new Error('simulated Tesseract failure');
        }
        return { stdout: 'recovered OCR text' };
      },
      ocrGate: new OcrExecutionGate()
    });

    const first = extractor.extract(firstPath, 'image/png');
    await started;
    const second = extractor.extract(secondPath, 'image/png');
    await new Promise<void>(resolve => setImmediate(resolve));
    releaseFirst();
    const results = await Promise.all([first, second]);

    expect(calls).toBe(2);
    expect(results[0].status).toBe('failed');
    expect(results[1].text).toBe('recovered OCR text');
  });

  it('keeps text extraction available while an image OCR command holds the gate', async() => {
    // risk: throughput — one slow native OCR job must not block pure text indexing.
    const imagePath = await createTemporaryFile('slow.png');
    const textPath = await createTemporaryFile('plain.txt', 'plain text finishes promptly');
    let signalStarted!:() => void;
    const started = new Promise<void>(resolve => { signalStarted = resolve; });
    let releaseOcr!:() => void;
    const slowOcr = new Promise<void>(resolve => { releaseOcr = resolve; });
    const extractor = new IndexTextExtractor({
      commandRunner: async(binary) => {
        signalStarted();
        await slowOcr;
        return { stdout: `${ binary } OCR text` };
      },
      ocrGate: new OcrExecutionGate()
    });

    const image = extractor.extract(imagePath, 'image/png');
    await started;
    const text = extractor.extract(textPath, 'text/plain');
    const textResult = await Promise.race([
      text,
      new Promise<null>(resolve => setTimeout(() => resolve(null), 100))
    ]);
    releaseOcr();
    await image;

    expect(textResult?.text).toBe('plain text finishes promptly');
  });
});
