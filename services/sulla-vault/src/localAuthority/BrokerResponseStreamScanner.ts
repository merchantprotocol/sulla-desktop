// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type { BrokerStreamSink } from './LocalAuthorityTypes.js';
import { LocalVaultError } from './LocalVaultError.js';
import type { CredentialResponseChunkGuard } from './CredentialByteStreamGuard.js';

export interface BrokerResponseStreamScanOptions {
  response: IncomingMessage;
  sink: BrokerStreamSink;
  status: number;
  headers: Record<string, string>;
  guard?: CredentialResponseChunkGuard;
  /** Framed credential streams are inspected one whole record at a time. */
  recordFormat?: 'event-stream' | 'ndjson';
  signal: AbortSignal;
  maxBytes: number;
  /** Whole-body inspectors may impose a smaller cap than the streaming response limit. */
  maxBufferedBytes?: number;
  /** Produces the classification used when a whole-body inspection bound is crossed. */
  inspectionLimitError?(): Error;
  /** Reports cumulative raw upstream bytes without retaining or exposing response contents. */
  onBytesSeen?(bytes: number): void;
  /** Lets whole-body inspectors reserve for each raw chunk before they retain it. */
  onBufferedBytes?(bytesBuffered: number): void;
  /** Delay response headers until a whole-body inspector has approved its bounded output. */
  bufferUntilComplete?: boolean;
  /** A whole-body guard owns the raw buffer and emits only approved output at finish. */
  guardBuffersUntilComplete?: boolean;
  beforeFinish?(): void;
  onStarted(): void;
}

/** Bounded response scanner/relay: inspections are pluggable and downstream backpressure reaches upstream. */
export class BrokerResponseStreamScanner {
  async pipe(options: BrokerResponseStreamScanOptions): Promise<void> {
    let receivedBytes = 0;
    let bufferedBytes = 0;
    const bufferedChunks: Buffer[] = [];
    const buffered = options.bufferUntilComplete ?? false;
    const maxBufferedBytes = options.maxBufferedBytes ?? options.maxBytes;
    const start = () => {
      options.onStarted();
      options.sink.start(options.status, options.headers);
    };
    if (!buffered) start();

    const collect = (chunks: readonly Buffer[]): Error | undefined => {
      for (const chunk of chunks) {
        bufferedBytes += chunk.byteLength;
        if (bufferedBytes > maxBufferedBytes) {
          return options.inspectionLimitError?.() ?? new LocalVaultError('response_too_large', 502, 'Broker response exceeded the inspection limit');
        }
        bufferedChunks.push(chunk);
      }
      return undefined;
    };

    const output = new Writable({
      highWaterMark: 16 * 1024,
      write: (chunk: Buffer, _encoding, callback) => {
        receivedBytes += chunk.byteLength;
        options.onBytesSeen?.(receivedBytes);
        if (receivedBytes > options.maxBytes) {
          callback(new LocalVaultError('response_too_large', 502, 'Broker stream exceeded the size limit'));
          return;
        }
        if (buffered && receivedBytes > maxBufferedBytes) {
          callback(options.inspectionLimitError?.() ?? new LocalVaultError('response_too_large', 502, 'Broker response exceeded the inspection limit'));
          return;
        }
        try { options.onBufferedBytes?.(receivedBytes); }
        catch (error) { callback(error as Error); return; }
        const safeChunks: Buffer[] = [];
        let guardFailure: Error | undefined;
        const records = options.guard && options.recordFormat
          ? this.splitRecords(chunk, options.recordFormat)
          : [chunk];
        for (const record of records) {
          try { safeChunks.push(...(options.guard ? options.guard.push(record) : [record])); }
          catch (error) {
            guardFailure = options.guard ? LocalVaultError.asGuardRejection(error) : error as Error;
            break;
          }
        }
        if (guardFailure) {
          if (buffered || !safeChunks.length) { callback(guardFailure); return; }
          this.writeChunks(safeChunks, options.sink, options.signal, error => callback(error ?? guardFailure));
          return;
        }
        if (buffered) {
          if (options.guardBuffersUntilComplete) {
            if (safeChunks.length) {
              callback(new Error('A whole-body response guard emitted data before inspection completed'));
              return;
            }
            callback();
            return;
          }
          callback(collect(safeChunks));
          return;
        }
        this.writeChunks(safeChunks, options.sink, options.signal, callback);
      },
      final: callback => {
        let safeChunks: Buffer[];
        try {
          options.beforeFinish?.();
        } catch (error) { callback(error as Error); return; }
        try { safeChunks = options.guard?.finish() ?? []; }
        catch (error) {
          callback(options.guard ? LocalVaultError.asGuardRejection(error) : error as Error);
          return;
        }
        if (buffered) {
          let output: readonly Buffer[];
          let outputBytes: number;
          if (options.guardBuffersUntilComplete) {
            output = safeChunks;
            outputBytes = safeChunks.reduce((total, chunk) => total + chunk.byteLength, 0);
            if (outputBytes > maxBufferedBytes) {
              callback(new LocalVaultError('response_too_large', 502, 'Broker response exceeded the inspection limit'));
              return;
            }
          } else {
            const tooLarge = collect(safeChunks);
            if (tooLarge) { callback(tooLarge); return; }
            output = bufferedChunks;
            outputBytes = bufferedBytes;
          }
          options.headers['content-length'] = String(outputBytes);
          start();
          this.writeChunks(output, options.sink, options.signal, error => {
            if (error) { callback(error); return; }
            options.sink.end();
            callback();
          });
          return;
        }
        this.writeChunks(safeChunks, options.sink, options.signal, error => {
          if (error) { callback(error); return; }
          options.sink.end();
          callback();
        });
      },
    });

    await pipeline(options.response, output, { signal: options.signal });
  }

  private writeChunks(
    chunks: readonly Buffer[],
    sink: BrokerStreamSink,
    signal: AbortSignal,
    done: (error?: Error | null) => void,
  ): void {
    let index = 0;
    let completed = false;
    const writeNext = (error?: Error | null) => {
      if (completed) return;
      if (error) { completed = true; done(error); return; }
      if (signal.aborted) { completed = true; done(this.abortError()); return; }
      while (index < chunks.length) {
        const chunk = chunks[index++];
        let accepted = true;
        try { if (chunk.byteLength) accepted = sink.write(chunk); }
        catch (writeError) {
          completed = true;
          done(writeError instanceof Error ? writeError : new Error('Client response stream failed'));
          return;
        }
        if (chunk.byteLength && !accepted) {
          let settled = false;
          let removeDrainListener: (() => void) | void;
          const finishWait = (failure?: Error) => {
            if (settled) return;
            settled = true;
            signal.removeEventListener('abort', abortWait);
            removeDrainListener?.();
            if (failure) writeNext(failure);
            else if (signal.aborted) writeNext(this.abortError());
            else writeNext();
          };
          const abortWait = () => finishWait(this.abortError());
          signal.addEventListener('abort', abortWait, { once: true });
          const removeDrain = sink.onceDrain(() => finishWait());
          if (settled) removeDrain?.();
          else removeDrainListener = removeDrain;
          if (signal.aborted) abortWait();
          return;
        }
      }
      completed = true;
      done();
    };
    writeNext();
  }

  private splitRecords(chunk: Buffer, format: 'event-stream' | 'ndjson'): Buffer[] {
    const raw = chunk.toString('latin1');
    const delimiter = format === 'event-stream' ? /\r?\n\r?\n/g : /\n/g;
    const records: Buffer[] = [];
    let start = 0;
    let match: RegExpExecArray | null;
    while ((match = delimiter.exec(raw)) !== null) {
      const end = match.index + match[0].length;
      records.push(chunk.subarray(start, end));
      start = end;
    }
    if (start < chunk.byteLength) records.push(chunk.subarray(start));
    return records.length ? records : [chunk];
  }

  private abortError(): LocalVaultError {
    return new LocalVaultError('upstream_failed', 499, 'Broker client disconnected');
  }
}
