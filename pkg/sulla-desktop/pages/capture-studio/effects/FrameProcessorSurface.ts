// SPDX-License-Identifier: GPL-2.0-or-later

type CameraFrame = CanvasImageSource & { timestamp: number; close(): void };

interface CameraFrameProcessor {
  readable: ReadableStream<CameraFrame>;
}

interface CameraFrameGenerator extends MediaStreamTrack {
  writable: WritableStream<CameraFrame>;
}

interface FrameApi {
  MediaStreamTrackProcessor?: new(options: { track: MediaStreamTrack; maxBufferSize?: number }) => CameraFrameProcessor;
  MediaStreamTrackGenerator?: new(options: { kind: 'video' }) => CameraFrameGenerator;
  VideoFrame?: new(source: CanvasImageSource, init: { timestamp: number }) => CameraFrame;
}

/** Reads raw camera VideoFrames and writes timestamp-matched composites to one stable output track. */
export class FrameProcessorSurface {
  private reader?: ReadableStreamDefaultReader<CameraFrame>;
  private writer?: WritableStreamDefaultWriter<CameraFrame>;
  private generator?: CameraFrameGenerator;
  private createFrame?: FrameApi['VideoFrame'];
  private framePump?: Promise<void>;
  private stopTask?: Promise<void>;
  private closeTask?: Promise<void>;
  private stopped = false;
  private pipelineFailure?: unknown;

  constructor(
    private readonly window: Window,
    private readonly track: MediaStreamTrack,
    private readonly input: HTMLCanvasElement,
    private readonly output: HTMLCanvasElement,
  ) {}

  open(): MediaStream | undefined {
    const api = this.window as unknown as FrameApi;
    const Processor = api.MediaStreamTrackProcessor;
    const Generator = api.MediaStreamTrackGenerator;
    const VideoFrameFactory = api.VideoFrame;
    if (!Processor || !Generator || !VideoFrameFactory) return undefined;

    let reader: ReadableStreamDefaultReader<CameraFrame> | undefined;
    let writer: WritableStreamDefaultWriter<CameraFrame> | undefined;
    let generator: CameraFrameGenerator | undefined;
    try {
      const processor = new Processor({ track: this.track, maxBufferSize: 2 });
      reader = processor.readable.getReader();
      generator = new Generator({ kind: 'video' });
      writer = generator.writable.getWriter();
      const context = this.input.getContext('2d');
      if (!context) throw new Error('Camera frame surface unavailable');

      this.reader = reader;
      this.writer = writer;
      this.generator = generator;
      this.createFrame = VideoFrameFactory;
      return new MediaStream([generator]);
    } catch {
      void reader?.cancel().catch(() => undefined);
      void writer?.abort().catch(() => undefined);
      generator?.stop();
      return undefined;
    }
  }

  get active(): boolean { return !!this.reader && !!this.writer && !!this.generator && !!this.createFrame; }

  start(
    compose: (timestampMilliseconds: number) => Promise<void>,
    onFailure: (error: unknown) => void,
  ): Promise<void> {
    if (!this.active || !this.reader || !this.writer || !this.createFrame) {
      return Promise.reject(new Error('Frame processor is unavailable'));
    }
    if (this.framePump) return Promise.reject(new Error('Frame processor already started'));

    let resolveReady!: () => void;
    let rejectReady!: (error: unknown) => void;
    let readySettled = false;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = () => { if (!readySettled) { readySettled = true; resolve(); } };
      rejectReady = error => { if (!readySettled) { readySettled = true; reject(error); } };
    });
    const framePump = this.pump(compose, resolveReady, rejectReady);
    this.framePump = framePump;
    void framePump.then(() => {
      const failure = this.pipelineFailure;
      if (failure !== undefined) {
        try { onFailure(failure); } catch { /* A pipeline reporter cannot break cleanup. */ }
      }
    }, error => {
      try { onFailure(error); } catch { /* A pipeline reporter cannot break cleanup. */ }
    });
    return ready;
  }

  stop(): Promise<void> {
    if (this.stopTask) return this.stopTask;
    this.stopped = true;
    this.stopTask = (async() => {
      try { await this.reader?.cancel(); } catch { /* Closing the reader is best-effort. */ }
      try { await this.writer?.abort(); } catch { /* The generator may already be closed. */ }
      try { await this.framePump; } catch { /* The read loop reports errors to its owner. */ }
    })();
    return this.stopTask;
  }

  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closeTask = (async() => {
      await this.stop();
      try { this.reader?.releaseLock(); } catch { /* A cancelled read may already release it. */ }
      try { this.writer?.releaseLock(); } catch { /* An aborted write may already release it. */ }
      this.generator?.stop();
      this.reader = undefined;
      this.writer = undefined;
      this.generator = undefined;
      this.createFrame = undefined;
    })();
    return this.closeTask;
  }

  /** Follow live camera size changes (applyConstraints while effects run) so output stays at native size. */
  private matchFrameSize(frame: CameraFrame): void {
    const sized = frame as unknown as { displayWidth?: number; displayHeight?: number };
    const width = sized.displayWidth ?? 0; const height = sized.displayHeight ?? 0;
    if (width <= 0 || height <= 0 || (width === this.input.width && height === this.input.height)) return;
    for (const canvas of [this.input, this.output]) {
      canvas.width = width;
      canvas.height = height;
    }
    const context = this.input.getContext('2d');
    if (context) { context.imageSmoothingEnabled = true; context.imageSmoothingQuality = 'high'; }
  }

  private async pump(
    compose: (timestampMilliseconds: number) => Promise<void>,
    resolveReady: () => void,
    rejectReady: (error: unknown) => void,
  ): Promise<void> {
    let firstFrame = true;
    const reader = this.reader;
    const writer = this.writer;
    const createFrame = this.createFrame;
    if (!reader || !writer || !createFrame) {
      rejectReady(new Error('Frame processor is unavailable'));
      return;
    }
    const context = this.input.getContext('2d');
    if (!context) {
      rejectReady(new Error('Camera frame surface unavailable'));
      return;
    }
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';

    try {
      while (!this.stopped) {
        const result = await reader.read();
        if (result.done) {
          if (firstFrame && !this.stopped) rejectReady(new Error('Camera frame stream ended before its first output frame'));
          return;
        }
        const inputFrame = result.value;
        let outputFrame: CameraFrame | undefined;
        try {
          this.matchFrameSize(inputFrame);
          context.drawImage(inputFrame, 0, 0, this.input.width, this.input.height);
          await compose(inputFrame.timestamp / 1000);
          if (this.stopped) return;
          outputFrame = new createFrame(this.output, { timestamp: inputFrame.timestamp });
          await writer.write(outputFrame);
          outputFrame.close();
          outputFrame = undefined;
          if (firstFrame) {
            firstFrame = false;
            resolveReady();
          }
        } catch (error) {
          if (firstFrame) rejectReady(error);
          else this.pipelineFailure = error;
          return;
        } finally {
          outputFrame?.close();
          inputFrame.close();
        }
      }
    } catch (error) {
      if (firstFrame) rejectReady(error);
      else this.pipelineFailure = error;
    } finally {
      if (firstFrame && this.stopped) rejectReady(new Error('Camera frame processing stopped before its first output frame'));
    }
  }
}
