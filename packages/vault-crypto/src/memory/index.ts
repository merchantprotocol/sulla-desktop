// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export { MemoryBlindIndex } from './MemoryBlindIndex.js';
export { MemoryCodecSuite, type MemoryCodecSuiteOptions } from './MemoryCodecSuite.js';
export { MemoryHeadSigner, type MemoryHeadEntry } from './MemoryHeadSigner.js';
export { MemoryKeyring, type MemoryKekProvider, type WrappedMemoryDataKey } from './MemoryKeyring.js';
export { MemoryRecordCodec, type MemoryRecord, type MemoryRecordEnvelope } from './MemoryRecordCodec.js';
export { MemoryTokenEstimator } from './MemoryTokenEstimator.js';
export { PortableBase64 } from './PortableBase64.js';
export { WebCryptoMemoryRandomSource, type MemoryRandomSource } from './MemoryRandomSource.js';

export const MEMORY_CODEC_VERSION = Object.freeze(2) as 2;
