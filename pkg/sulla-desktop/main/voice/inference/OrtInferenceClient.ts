// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { utilityProcess } from 'electron';

export interface OrtRequest {
  id: number;
  operation: 'vad' | 'vad-chunk' | 'smart-turn' | 'stt' | 'cancel';
  modelPath: string;
  decoderPath?: string;
  tokenizerPath?: string;
  targetId?: number;
  sequenceId?: number;
  audio: Float32Array;
  state?: Float32Array;
  threads: number;
}

export interface OrtResponse {
  id: number;
  ok: boolean;
  probability?: number;
  probabilities?: number[];
  state?: Float32Array;
  error?: string;
  text?: string;
}

interface Child {
  postMessage(message: OrtRequest): void;
  on(event: 'message', callback: (message: OrtResponse) => void): void;
  on(event: 'exit', callback: (code: number) => void): void;
  kill?(): boolean | void;
}

/** Process boundary for CPU-only ONNX inference; pending calls are isolated by request id. */
export class OrtInferenceClient {
  private child: Child | null = null;
  private nextId = 0;
  private hasSpawned = false;
  private disposed = false;
  private readonly pending = new Map<
    number,
    {
      child: Child;
      resolve: (value: OrtResponse) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly restarts: number[] = [];
  constructor(
    private readonly entryPath: string,
    private readonly timeoutMs = 5_000,
    private readonly maxRestartsPerMinute = 3,
    private readonly threads = 1,
    private readonly spawn: (entry: string) => Child = entry =>
      utilityProcess.fork(entry, [], { serviceName: 'sulla-voice-ort' }) as unknown as Child,
    private readonly log: (level: 'info' | 'warn', message: string, data?: Record<string, unknown>) => void = () => undefined,
  ) {}

  dispose(): void {
    this.disposed = true;
    const child = this.child;
    this.child = null;
    const entries = Array.from(this.pending.values());
    this.pending.clear();
    const error = new Error('OrtInferenceClient disposed');
    for (const entry of entries) {
      clearTimeout(entry.timer);
      entry.reject(error);
    }
    try {
      child?.kill?.();
    } catch (killError) {
      this.log('warn', 'ORT utility process kill failed during dispose', { entryPath: this.entryPath, error: String(killError) });
    }
  }

  async infer(
    request: Omit<OrtRequest, 'id' | 'threads'>,
    signal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<OrtResponse> {
    if (this.disposed) {
      throw new Error('OrtInferenceClient disposed');
    }
    let child: Child;
    try {
      child = this.getChild();
    } catch (error) {
      this.log('warn', 'ORT utility process fork failed', { entryPath: this.entryPath, error: String(error) });
      throw error;
    }
    const id = ++this.nextId;
    if (signal?.aborted) throw new Error('ONNX inference aborted');
    return new Promise((resolve, reject) => {
      const abort = () => {
        if (this.disposed) return;
        child.postMessage({ id: ++this.nextId, operation: 'cancel', targetId: id, modelPath: '', audio: new Float32Array(), threads: this.threads });
        const entry = this.pending.get(id);
        if (entry) {
          clearTimeout(entry.timer);
          this.pending.delete(id);
          reject(new Error('ONNX inference aborted'));
        }
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener('abort', abort);
        this.log('warn', 'ORT inference timed out', { id, operation: request.operation, timeoutMs, entryPath: this.entryPath });
        reject(new Error('ONNX inference timed out'));
      }, timeoutMs);
      this.pending.set(id, { child, resolve: value => { signal?.removeEventListener('abort', abort); resolve(value); }, reject: error => { signal?.removeEventListener('abort', abort); reject(error); }, timer });
      signal?.addEventListener('abort', abort, { once: true });
      try {
        child.postMessage({ ...request, id, threads: this.threads });
      } catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        this.pending.delete(id);
        reject(error as Error);
      }
    });
  }

  private getChild(): Child {
    if (this.disposed) {
      throw new Error('OrtInferenceClient disposed');
    }
    if (this.child) return this.child;
    const now = Date.now();
    while (this.restarts.length && now - this.restarts[0] > 60_000) this.restarts.shift();
    if (this.hasSpawned && this.restarts.length >= this.maxRestartsPerMinute) {
      throw new Error('ONNX utility process restart limit reached');
    }
    const proc = this.spawn(this.entryPath);
    this.log('info', 'ORT utility process forked', { entryPath: this.entryPath });
    if (this.hasSpawned) this.restarts.push(now);
    this.hasSpawned = true;
    this.child = proc;
    proc.on('message', message => {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(message.id);
      if (message.ok) entry.resolve(message);
      else entry.reject(new Error(message.error || 'ONNX inference failed'));
    });
    proc.on('exit', code => {
      this.log(code === 0 ? 'info' : 'warn', 'ORT utility process exited', { code, entryPath: this.entryPath });
      if (this.child === proc) this.child = null;
      for (const [id, entry] of this.pending) {
        if (entry.child !== proc) continue;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        entry.reject(new Error(`ONNX utility process exited (${code})`));
      }
    });
    return proc;
  }
}
