// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IncomingMessage } from 'node:http';

import { LocalVaultError } from './LocalVaultError.js';

/** Collects the response body required by the buffered broker API, optionally enforcing a byte cap. */
export class BufferedBrokerResponseReader {
  read(response: IncomingMessage, hooks: {
    onBody(bytes: Buffer): void;
    onError(error: Error): void;
    maxResponseBytes?: number;
  }): void {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const maxResponseBytes = hooks.maxResponseBytes;

    const failTooLarge = () => {
      settled = true;
      chunks.length = 0;
      const error = new LocalVaultError('response_too_large', 413, 'Upstream response exceeded the maximum allowed size.');
      response.destroy(error);
      hooks.onError(error);
    };

    response.once('error', error => {
      if (settled) return;
      settled = true;
      hooks.onError(error);
    });

    if (maxResponseBytes !== undefined) {
      const rawLength = response.headers?.['content-length'];
      const declared = typeof rawLength === 'string' && /^\d+$/.test(rawLength.trim())
        ? Number(rawLength.trim())
        : NaN;
      if (Number.isFinite(declared) && declared > maxResponseBytes) {
        failTooLarge();
        return;
      }
    }

    response.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.byteLength;
      if (maxResponseBytes !== undefined && totalBytes > maxResponseBytes) {
        failTooLarge();
        return;
      }
      chunks.push(chunk);
    });
    response.once('end', () => {
      if (settled) return;
      settled = true;
      hooks.onBody(Buffer.concat(chunks));
    });
  }
}
