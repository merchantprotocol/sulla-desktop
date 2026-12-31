// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';

/** RFC 4122 UUIDv5 identities for durable job-channel retries across restarts. */
export class RemoteJobEnvelopeId {
  private static readonly NAMESPACE = Buffer.from('aa36b6b57d8d4a96a6bf341cefb7e002', 'hex');

  create(name: string): string {
    const digest = createHash('sha1').update(RemoteJobEnvelopeId.NAMESPACE).update(name, 'utf8').digest();
    const bytes = Buffer.from(digest.subarray(0, 16));
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = bytes.toString('hex');
    return `${ hex.slice(0, 8) }-${ hex.slice(8, 12) }-${ hex.slice(12, 16) }-${ hex.slice(16, 20) }-${ hex.slice(20) }`;
  }

  result(remoteJobId: string, taskIndex: number, partIndex?: number): string {
    const name = `${ remoteJobId }:${ taskIndex }:result${ partIndex === undefined ? '' : `:${ partIndex }` }`;
    return this.create(name);
  }

  checkin(remoteJobId: string, taskIndex: number, checkinId: string): string {
    return this.create(`${ remoteJobId }:${ taskIndex }:checkin:${ checkinId }`);
  }
}
