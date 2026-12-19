// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { IncomingMessage } from 'node:http';

import type { BrokerStreamSink } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';

export interface BrokerResponseStreamRelayOptions {
  response: IncomingMessage;
  sink: BrokerStreamSink;
  status: number;
  headers: Record<string, string | string[]>;
  signal: AbortSignal;
  beforeStart?(): void;
  beforeChunk?(): void;
  beforeFinish?(): void;
  onStarted(): void;
}

/** Relays every upstream response byte as it arrives, preserving downstream backpressure. */
export class BrokerResponseStreamRelay {
  async pipe(options: BrokerResponseStreamRelayOptions): Promise<void> {
    options.beforeStart?.();
    options.onStarted();
    options.sink.start(options.status, options.headers);
    const output = new Writable({
      highWaterMark: 16 * 1024,
      write: (chunk: Buffer, _encoding, callback) => this.writeChunk(chunk, options.sink, options.signal, options.beforeChunk, callback),
      final: callback => {
        try {
          options.beforeFinish?.();
          options.sink.end();
          callback();
        } catch (error) {
          callback(error as Error);
        }
      },
    });

    await pipeline(options.response, output, { signal: options.signal });
  }

  private writeChunk(
    chunk: Buffer,
    sink: BrokerStreamSink,
    signal: AbortSignal,
    beforeChunk: (() => void) | undefined,
    done: (error?: Error | null) => void,
  ): void {
    if (signal.aborted) { done(this.abortError()); return; }
    let accepted: boolean;
    try {
      beforeChunk?.();
      accepted = sink.write(chunk);
    }
    catch (error) { done(error instanceof Error ? error : new Error('Client response stream failed')); return; }
    if (accepted) { done(); return; }

    let settled = false;
    let removeDrainListener: (() => void) | void;
    const finishWait = (failure?: Error) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', abortWait);
      removeDrainListener?.();
      done(failure ?? (signal.aborted ? this.abortError() : undefined));
    };
    const abortWait = () => finishWait(this.abortError());
    signal.addEventListener('abort', abortWait, { once: true });
    const removeDrain = sink.onceDrain(() => finishWait());
    if (settled) removeDrain?.();
    else removeDrainListener = removeDrain;
    if (signal.aborted) abortWait();
  }

  private abortError(): LocalVaultError {
    return new LocalVaultError('upstream_failed', 499, 'Broker client disconnected');
  }
}
