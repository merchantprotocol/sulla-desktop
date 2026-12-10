// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Sulla Files sync envelope v1 (FILES-SYNC-DESIGN.md §3).
// 1:1 TypeScript port of FILES-SYNC-ENVELOPE-v1 (the reference ES module). Output must stay
// byte-identical to files-sync-v1-kat.json (pinned by tests/CloudSyncEnvelope.test.ts).
// The code lives in SyncCryptoPrimitives, SyncEnvelopeCodec and SyncEscrowCodec; this module
// keeps the long-standing named exports as stateless delegates for existing callers.
import { SyncCryptoPrimitives } from './SyncCryptoPrimitives.js';
import { SyncEnvelopeCodec } from './SyncEnvelopeCodec.js';
import { SyncEscrowCodec } from './SyncEscrowCodec.js';
export { SyncCryptoPrimitives } from './SyncCryptoPrimitives.js';
export { SyncEnvelopeCodec } from './SyncEnvelopeCodec.js';
export { SyncEscrowCodec } from './SyncEscrowCodec.js';
export const FLAG_DEFLATE_RAW = SyncEnvelopeCodec.flagDeflateRaw;
export const CHUNK_PLAIN_BYTES = SyncEnvelopeCodec.chunkPlainBytes;
const primitives = new SyncCryptoPrimitives();
const codec = new SyncEnvelopeCodec(primitives);
const escrow = new SyncEscrowCodec(primitives);
export const b64u = primitives.b64u.bind(primitives);
export const unb64u = primitives.unb64u.bind(primitives);
export const hex = primitives.hex.bind(primitives);
export const sha256Hex = primitives.sha256Hex.bind(primitives);
export const subkey = primitives.subkey.bind(primitives);
export const chunkId = codec.chunkId.bind(codec);
export const sealChunk = codec.sealChunk.bind(codec);
export const openChunk = codec.openChunk.bind(codec);
export const sealManifest = codec.sealManifest.bind(codec);
export const openManifest = codec.openManifest.bind(codec);
export const sealCollectionInfo = codec.sealCollectionInfo.bind(codec);
export const openCollectionInfo = codec.openCollectionInfo.bind(codec);
export const stateHash = codec.stateHash.bind(codec);
export const signHead = codec.signHead.bind(codec);
export const verifyHead = codec.verifyHead.bind(codec);
export const escrowKey = escrow.escrowKey.bind(escrow);
export const sealEscrow = escrow.sealEscrow.bind(escrow);
export const openEscrow = escrow.openEscrow.bind(escrow);
export const sealEscrowWithKey = escrow.sealEscrowWithKey.bind(escrow);
export const openEscrowWithKey = escrow.openEscrowWithKey.bind(escrow);
export const generateTransportKeyPair = escrow.generateTransportKeyPair.bind(escrow);
export const transportWrapBytes = escrow.transportWrapBytes.bind(escrow);
export const transportUnwrapBytes = escrow.transportUnwrapBytes.bind(escrow);
export const transportWrap = escrow.transportWrap.bind(escrow);
export const transportUnwrap = escrow.transportUnwrap.bind(escrow);
