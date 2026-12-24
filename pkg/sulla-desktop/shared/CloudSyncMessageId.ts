// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Pure-JS, browser-safe deterministic ID minting for persisted chat rows that
 * must pass Cloud conversation-sync validation (`DeltaValidator` enforces
 * `/^[A-Za-z0-9][A-Za-z0-9._:~-]{0,199}$/` including any `t_<tab>:` prefix).
 */
export class CloudSyncMessageId {
  /** Leaves at least 40 chars of headroom for `t_<tab>:` prefixes under Cloud's 200-char cap. */
  static readonly MAX_BASE_ID_LENGTH = 160;
  static readonly BASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:~-]{0,159}$/;

  private static readonly DIGEST_LANES: readonly (readonly [number, number, number])[] = [
    [0x811c9dc5, 0x01000193, 0x85ebca6b],
    [0x9e3779b9, 0x85ebca6b, 0xc2b2ae35],
    [0x243f6a88, 0xc2b2ae35, 0x27d4eb2f],
    [0xb7e15162, 0x27d4eb2f, 0x165667b1],
  ];

  /** Computes a deterministic 128-bit lowercase hex digest with no Node builtins. */
  static digestHex(parts: readonly unknown[]): string {
    const input = JSON.stringify(parts) ?? '';
    let hex = '';

    for (const [seed, mulA, mulB] of CloudSyncMessageId.DIGEST_LANES) {
      let state = seed >>> 0;

      for (let index = 0; index < input.length; index++) {
        state ^= input.charCodeAt(index);
        state = Math.imul(state, mulA);
        state = (state << 13) | (state >>> 19);
      }
      state ^= input.length;
      state = Math.imul(state ^ (state >>> 16), mulA);
      state = Math.imul(state ^ (state >>> 13), mulB);
      state ^= state >>> 16;
      hex += (state >>> 0).toString(16).padStart(8, '0');
    }
    return hex;
  }

  /** Restricts a single ID segment to Cloud-safe characters and bounded length. */
  static sanitizeSegment(raw: string, maxLength: number, fallback = 'event'): string {
    if (maxLength <= 0) return '';
    let cleaned = String(raw ?? '')
      .replace(/[^A-Za-z0-9._:~-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLength);

    if (!cleaned) cleaned = fallback.slice(0, maxLength);
    if (!/^[A-Za-z0-9]/.test(cleaned)) {
      cleaned = `m${ cleaned }`.slice(0, maxLength);
    }
    return cleaned;
  }

  /** Mints a deterministic `ws_<kind>_<32-hex>` ID (max length 84, always Cloud-sync-safe). */
  static wsEventId(kind: string, parts: readonly unknown[]): string {
    const safeKind = CloudSyncMessageId.sanitizeSegment(kind, 48, 'event');

    return `ws_${ safeKind }_${ CloudSyncMessageId.digestHex(parts) }`;
  }

  /** Preserves valid `agent-tab-snapshot-<contractId>-<index>` IDs and sanitizes invalid/long ones. */
  static agentTabSnapshotId(contractId: string, index: number): string {
    const candidate = `agent-tab-snapshot-${ contractId }-${ index }`;

    if (CloudSyncMessageId.BASE_ID_PATTERN.test(candidate)) return candidate;
    const safeContract = CloudSyncMessageId.sanitizeSegment(contractId, 80, 'contract');
    const suffix = CloudSyncMessageId.digestHex([contractId, index]).slice(0, 16);

    return `agent-tab-snapshot-${ safeContract }_${ suffix }-${ index }`;
  }
}
