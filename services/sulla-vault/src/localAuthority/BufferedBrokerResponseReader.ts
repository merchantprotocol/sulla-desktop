// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';

import { LocalVaultError } from './LocalVaultError.js';

/** Retain at most one bounded buffer, even if upstream sends tiny chunks. */
class BufferedGitHubJson {
  private buffer = Buffer.alloc(0);
  private length = 0;

  constructor(private readonly limit: number) {}

  push(chunk: Buffer): void {
    const needed = this.length + chunk.byteLength;
    if (needed > this.limit) throw new LocalVaultError('response_too_large', 502, 'Broker response exceeded the size limit');
    if (needed > this.buffer.byteLength) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(needed, this.buffer.byteLength * 2, 64 * 1024)));
      this.buffer.copy(next, 0, 0, this.length);
      this.buffer = next;
    }
    chunk.copy(this.buffer, this.length);
    this.length = needed;
  }

  bytes(): Buffer { return this.buffer.subarray(0, this.length); }
}

/** Collects a single response without releasing unverified or incomplete GitHub JSON. */
export class BufferedBrokerResponseReader {
  read(response: IncomingMessage, method: string, limit: number, githubJson: boolean, hooks: {
    onBody(bytes: Buffer): void;
    onError(error: Error, incomplete?: boolean): void;
  }): void {
    const coalesced = githubJson ? new BufferedGitHubJson(limit) : undefined;
    const chunks: Buffer[] = [];
    let size = 0;
    let completed = false;
    let failed = false;
    const failIncomplete = () => {
      if (completed || failed) return;
      failed = true;
      hooks.onError(new LocalVaultError('invalid_upstream_response', 502, 'Upstream JSON response ended before completion', 'upstream_response_incomplete'), true);
    };
    if (coalesced) {
      response.on('error', failIncomplete);
      response.once('close', failIncomplete);
    }
    response.on('data', (chunk: Buffer) => {
      if (failed) return;
      if (coalesced) {
        try { coalesced.push(chunk); }
        catch (error) {
          failed = true;
          hooks.onError(error as Error);
        }
        return;
      }
      size += chunk.byteLength;
      if (size > limit) hooks.onError(new LocalVaultError('response_too_large', 502, 'Broker response exceeded the size limit'));
      else chunks.push(chunk);
    });
    response.on('end', () => {
      if (failed) return;
      const body = coalesced?.bytes();
      if (body && !this.isComplete(response, method, body.byteLength)) {
        failIncomplete();
        return;
      }
      completed = true;
      hooks.onBody(body ?? Buffer.concat(chunks));
    });
  }

  private isComplete(response: IncomingMessage, method: string, actualLength: number): boolean {
    if (response.complete === false) return false;
    if (method === 'HEAD' || response.statusCode === 204 || response.statusCode === 304) return true;
    const announced = response.headers['content-length'];
    return typeof announced !== 'string' || Number(announced) === actualLength;
  }
}
