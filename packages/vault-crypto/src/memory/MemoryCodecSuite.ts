// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { MemoryBlindIndex } from './MemoryBlindIndex.js';
import { MemoryHeadSigner } from './MemoryHeadSigner.js';
import { MemoryKeyring, type MemoryKekProvider } from './MemoryKeyring.js';
import { MemoryRecordCodec } from './MemoryRecordCodec.js';
import { MemoryTokenEstimator } from './MemoryTokenEstimator.js';
import { PortableBase64 } from './PortableBase64.js';
import { WebCryptoMemoryRandomSource, type MemoryRandomSource } from './MemoryRandomSource.js';

export interface MemoryCodecSuiteOptions {
  randomSource?: MemoryRandomSource;
  maxRecordBytes?: number;
  maxTokensPerRecord?: number;
}

/** Composes the portable v2 memory primitives without retaining per-user state. */
export class MemoryCodecSuite {
  readonly keyring: MemoryKeyring;
  readonly records: MemoryRecordCodec;
  readonly headSigner: MemoryHeadSigner;
  readonly tokenEstimator: MemoryTokenEstimator;
  private readonly base64 = new PortableBase64();
  private readonly maxTokensPerRecord: number;

  constructor(kekProvider: MemoryKekProvider, options: MemoryCodecSuiteOptions = {}) {
    const randomSource = options.randomSource ?? new WebCryptoMemoryRandomSource();
    this.maxTokensPerRecord = options.maxTokensPerRecord ?? 256;
    this.keyring = new MemoryKeyring(kekProvider, randomSource, this.base64);
    this.records = new MemoryRecordCodec(randomSource, options.maxRecordBytes ?? 16 * 1024, this.base64);
    this.headSigner = new MemoryHeadSigner(this.base64);
    this.tokenEstimator = new MemoryTokenEstimator();
  }

  async createBlindIndex(dataKey: Uint8Array): Promise<MemoryBlindIndex> {
    return new MemoryBlindIndex(await this.keyring.deriveIndexKey(dataKey), this.maxTokensPerRecord, this.base64);
  }
}
