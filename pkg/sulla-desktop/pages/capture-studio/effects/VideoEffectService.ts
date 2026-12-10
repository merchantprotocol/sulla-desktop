// SPDX-License-Identifier: GPL-2.0-or-later
import { FrameCompositor, PersonFraming, type EffectOptions } from './FrameCompositor';
import type { PersonInference, PersonMask } from './PersonInference';
import { FrameProcessorSurface } from './FrameProcessorSurface';

export interface FrameSurface {
  readonly video: HTMLVideoElement;
  readonly canvas: HTMLCanvasElement;
  readonly frameSource?: HTMLVideoElement | HTMLCanvasElement;
  readonly frameDriven?: boolean;
  open(raw: MediaStream): Promise<MediaStream>;
  startFrames?(compose: (timestampMilliseconds: number) => Promise<void>, onFailure: (error: unknown) => void): Promise<void>;
  stopFrames?(): Promise<void>;
  defer?(callback: () => void): number;
  schedule(callback: (timestamp: number) => void): number;
  cancel(handle: number): void;
  drawRaw(): void;
  /** Monotonic clock on the same timebase as scheduled frame timestamps. */
  now(): number;
  /** Push the canvas's current content to the output track now, without waiting for a repaint. */
  emitFrame(): void;
  close(): void | Promise<void>;
}

/** Video-only output. Caller owns raw video AND audio; later recorder integration must preserve audio separately. */
export class BrowserFrameSurface implements FrameSurface {
  readonly video: HTMLVideoElement;
  readonly canvas: HTMLCanvasElement;
  private readonly input: HTMLCanvasElement;
  private output?: MediaStream;
  private processor?: FrameProcessorSurface;

  constructor(private readonly document: Document, private readonly window: Window) {
    this.video = document.createElement('video');
    this.canvas = document.createElement('canvas');
    this.input = document.createElement('canvas');
    // Camera video is opaque. Avoid a lossy VP9 alpha plane on captureStream recordings.
    if (!this.canvas.getContext('2d', { alpha: false })) throw new Error('Canvas unavailable');
    if (!this.input.getContext('2d', { alpha: false })) throw new Error('Camera frame surface unavailable');
  }

  get frameSource(): HTMLVideoElement | HTMLCanvasElement { return this.processor ? this.input : this.video; }
  get frameDriven(): boolean { return !!this.processor; }

  async open(raw: MediaStream): Promise<MediaStream> {
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = raw;
    await this.video.play();
    if (!this.video.videoWidth || !this.video.videoHeight) throw new Error('Camera frame is not ready');
    // The compositor and its input mirror the camera's native frame size; the mask remains low-res.
    this.canvas.width = this.video.videoWidth;
    this.canvas.height = this.video.videoHeight;
    this.input.width = this.video.videoWidth;
    this.input.height = this.video.videoHeight;
    const track = raw.getVideoTracks()[0];
    if (!track) throw new Error('Camera capture returned no video track');
    const candidate = new FrameProcessorSurface(this.window, track, this.input, this.canvas);
    this.output = candidate.open();
    if (this.output) this.processor = candidate;
    else {
      await candidate.close();
      // Compatibility fallback for Chromium builds without TrackProcessor/Generator.
      this.output = this.canvas.captureStream(30);
    }
    if (!this.output) throw new Error('Camera effect output stream unavailable');
    return this.output;
  }

  startFrames(compose: (timestampMilliseconds: number) => Promise<void>, onFailure: (error: unknown) => void): Promise<void> {
    if (!this.processor) return Promise.reject(new Error('Camera frame processor is unavailable'));
    return this.processor.start(compose, onFailure);
  }

  stopFrames(): Promise<void> { return this.processor?.stop() ?? Promise.resolve(); }

  now(): number { return this.window.performance.now(); }

  emitFrame(): void {
    // Chromium's CanvasCaptureMediaStreamTrack; absent elsewhere, where the 30fps capture still runs.
    const track = this.output?.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined;
    track?.requestFrame?.();
  }

  /** Timer fallback only: requestAnimationFrame pauses when the window is hidden or minimized. */
  schedule(callback: (timestamp: number) => void): number {
    return this.window.setTimeout(() => callback(this.now()), 1000 / 30);
  }

  cancel(handle: number): void { this.window.clearTimeout(handle); }

  defer(callback: () => void): number { return this.window.setTimeout(callback, 0); }

  drawRaw(): void {
    const context = this.canvas.getContext('2d');
    if (!context) throw new Error('Canvas unavailable');
    context.resetTransform();
    context.filter = 'none';
    context.globalAlpha = 1;
    context.globalCompositeOperation = 'copy';
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = 'high';
    context.drawImage(this.frameSource, 0, 0, this.canvas.width, this.canvas.height);
    context.globalCompositeOperation = 'source-over';
  }

  async close(): Promise<void> {
    const processor = this.processor;
    this.processor = undefined;
    await processor?.close();
    this.output?.getTracks().forEach(track => track.stop());
    this.output = undefined;
    this.video.pause();
    this.video.srcObject = null;
    this.canvas.width = 0;
    this.canvas.height = 0;
    this.input.width = 0;
    this.input.height = 0;
  }
}

/** One session = one model, one output stream for both future preview and recorder consumers. */
export class CameraEffectSession {
  private closed = false;
  private started = false;
  private failed = false;
  private handle?: number;
  private active?: Promise<void>;
  private inferenceTask?: Promise<void>;
  private inferenceHandle?: number;
  private inferenceScheduled = false;
  private initializing?: Promise<void>;
  private closing?: Promise<void>;
  private releaseTask?: Promise<void>;
  private lastFrame = -1;
  private lastInference = -Infinity;
  private latestMask?: PersonMask;
  private hasFirstFrame = false;
  private currentOutput?: MediaStream;
  private options: EffectOptions;

  constructor(
    private readonly raw: MediaStream,
    options: EffectOptions,
    private readonly inference: PersonInference,
    private readonly compositor: FrameCompositor,
    private readonly surface: FrameSurface,
    private readonly onFailure: (error: unknown) => void,
  ) {
    this.options = this.validate(options);
  }

  get stream(): MediaStream { return this.currentOutput ?? this.raw; }

  async start(): Promise<void> {
    if (this.started || this.closed) throw new Error('Session already started or closed');
    this.started = true;
    if (!this.enabled()) return;
    this.initializing = this.initialize();
    await this.initializing;
  }

  private async initialize(): Promise<void> {
    try {
      const output = await this.surface.open(this.raw);
      if (this.closed) return;
      await this.inference.initialize();
      if (this.closed) return;
      // A generated track remains private until its first fully processed camera frame is written.
      if (this.surface.frameDriven === true) {
        if (!this.surface.startFrames) throw new Error('Camera frame processor is unavailable');
        await this.surface.startFrames(timestamp => this.processFrame(timestamp), error => this.failPipeline(error));
      } else {
        await this.render(this.surface.now());
        if (this.closed) return;
        this.surface.emitFrame();
      }
      if (this.closed || this.failed) return;
      this.currentOutput = output;
      if (this.surface.frameDriven !== true) this.schedule();
    } catch (error) {
      if (this.closed) return;
      this.failed = true;
      this.currentOutput = undefined;
      this.notify(error);
    } finally {
      if (this.closed || (this.failed && !this.currentOutput)) await this.release();
    }
  }

  update(options: EffectOptions): void {
    const next = this.validate(options);
    if (!this.currentOutput && (next.autoFrame || next.soften > 0 || next.backgroundBlur > 0)) {
      throw new Error('Reopen disabled or failed session to enable effects');
    }
    this.options = next;
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.currentOutput = undefined;
    if (this.handle !== undefined) {
      try { this.surface.cancel(this.handle); } catch (error) { this.notify(error); }
      this.handle = undefined;
    }
    this.cancelInferenceSchedule();
    this.closing = this.finishClose(this.stopFramePump());
    return this.closing;
  }

  private async finishClose(stoppingFrames: Promise<void>): Promise<void> {
    try {
      // Startup owns allocation until it settles; never race close against model creation.
      await stoppingFrames;
      await this.initializing;
      await this.active;
      await this.inferenceTask;
    } finally {
      await this.release();
    }
  }

  private release(): Promise<void> {
    if (this.releaseTask) return this.releaseTask;
    this.currentOutput = undefined;
    this.releaseTask = (async() => {
      await this.inferenceTask;
      try { this.inference.close(); } catch (error) { this.notify(error); }
      try { await this.surface.close(); } catch (error) { this.notify(error); }
      try { this.compositor.close(); } catch (error) { this.notify(error); }
    })();
    return this.releaseTask;
  }

  private schedule(): void {
    this.handle = this.surface.schedule(timestamp => {
      this.handle = undefined;
      this.active = this.frame(timestamp);
    });
  }

  private async frame(timestamp: number): Promise<void> {
    try {
      if (this.closed) return;
      if (!this.enabled() || this.failed) {
        this.surface.drawRaw();
      } else if (this.surface.video.currentTime !== this.lastFrame && timestamp - this.lastInference >= 66) {
        await this.render(timestamp);
      }
    } catch (error) {
      this.failed = true;
      this.notify(error);
      // Keep the shared canvas stream alive; never swap recording tracks mid-recording.
      try { if (!this.closed) this.surface.drawRaw(); } catch { this.stopOutput(); }
    } finally {
      if (!this.closed) this.schedule();
    }
  }

  /** One effect pass: infer the person mask for the current video frame and composite it. */
  private async render(timestamp: number): Promise<void> {
    this.lastFrame = this.surface.video.currentTime;
    this.lastInference = timestamp;
    const source = this.source();
    const mask = await this.inference.infer(source, timestamp);
    if (!this.closed) {
      this.compositor.draw(source, this.surface.canvas, mask, this.options, timestamp);
      this.latestMask = mask;
      this.hasFirstFrame = true;
    }
  }

  /** Draws each processor frame immediately; later masks refresh asynchronously at most ~15 fps. */
  private async processFrame(timestamp: number): Promise<void> {
    if (this.closed) return;
    const first = !this.hasFirstFrame;
    try {
      if (!this.enabled() || this.failed) {
        this.surface.drawRaw();
        return;
      }
      let mask = this.latestMask;
      const source = this.source();
      if (first) {
        mask = await this.inference.infer(source, timestamp);
        this.lastInference = timestamp;
      } else this.requestMask(timestamp);
      if (this.closed) return;
      this.compositor.draw(source, this.surface.canvas, mask, this.options, timestamp);
      if (first) {
        this.latestMask = mask;
        this.hasFirstFrame = true;
      }
    } catch (error) {
      // Before the first completed pass the generator is private; fail open to the original raw stream.
      if (first && !this.currentOutput) throw error;
      this.failed = true;
      this.notify(error);
      try { if (!this.closed) this.surface.drawRaw(); } catch { this.stopOutput(); }
    }
  }

  private requestMask(timestamp: number): void {
    if (this.inferenceTask || this.inferenceScheduled || timestamp - this.lastInference < 66) return;
    this.lastInference = timestamp;
    this.inferenceScheduled = true;
    const run = () => {
      this.inferenceHandle = undefined;
      this.inferenceScheduled = false;
      if (this.closed || this.failed) return;
      const source = this.source();
      let pending: Promise<void>;
      pending = Promise.resolve().then(() => this.inference.infer(source, timestamp)).then(mask => {
        if (!this.closed && !this.failed) this.latestMask = mask;
      }).catch(error => {
        if (!this.closed) {
          this.failed = true;
          this.notify(error);
        }
      }).finally(() => {
        if (this.inferenceTask === pending) this.inferenceTask = undefined;
      });
      this.inferenceTask = pending;
    };
    if (this.surface.defer) this.inferenceHandle = this.surface.defer(run);
    else void Promise.resolve().then(run);
  }

  private cancelInferenceSchedule(): void {
    if (this.inferenceHandle !== undefined) {
      try { this.surface.cancel(this.inferenceHandle); } catch (error) { this.notify(error); }
      this.inferenceHandle = undefined;
    }
    this.inferenceScheduled = false;
  }

  private failPipeline(error: unknown): void {
    if (this.closed) return;
    this.failed = true;
    this.notify(error);
    this.cancelInferenceSchedule();
    void this.stopFramePump();
  }

  private stopFramePump(): Promise<void> {
    return Promise.resolve().then(async() => { await this.surface.stopFrames?.(); }).catch(error => { this.notify(error); });
  }

  private source(): HTMLVideoElement | HTMLCanvasElement {
    return this.surface.frameSource ?? this.surface.video;
  }

  private stopOutput(): void {
    this.closed = true;
    this.cancelInferenceSchedule();
    void this.stopFramePump();
    void this.release();
  }

  private enabled(): boolean { return this.options.autoFrame || this.options.soften > 0 || this.options.backgroundBlur > 0; }

  private validate(options: EffectOptions): EffectOptions {
    if (![options.soften, options.backgroundBlur].every(value => Number.isFinite(value) && value >= 0 && value <= 1)) {
      throw new Error('Effect strengths must be between zero and one');
    }
    return { ...options };
  }

  private notify(error: unknown): void {
    try { this.onFailure(error); } catch { /* Consumer reporting must not break cleanup. */ }
  }
}

/** Dependency factories ensure independent lifecycle state for each caller-owned raw stream. */
export class VideoEffectService {
  constructor(
    private readonly createInference: () => PersonInference,
    private readonly createSurface: () => FrameSurface,
    private readonly createCanvas: () => HTMLCanvasElement,
    private readonly onFailure: (error: unknown) => void,
  ) {}

  async open(raw: MediaStream, options: EffectOptions, report?: (error: unknown) => void): Promise<CameraEffectSession> {
    const session = new CameraEffectSession(
      raw, options, this.createInference(),
      new FrameCompositor(new PersonFraming(), this.createCanvas), this.createSurface(), error => { try { this.onFailure(error); } finally { report?.(error); } },
    );
    await session.start();
    return session;
  }
}
