// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface ConversationChannelRef {
  serverId: string;
  channelId: string;
}

/**
 * Checks a renderer-supplied { serverId, channelId } payload before it reaches Cloud. IDs must be
 * non-empty strings of printable characters with no surrounding whitespace and a bounded length.
 */
export class ConversationChannelRefValidator {
  constructor(private readonly maxIdLength = 128) {
    if (!Number.isInteger(maxIdLength) || maxIdLength < 1) throw new RangeError('maxIdLength must be a positive integer');
  }

  parse(input: unknown): ConversationChannelRef {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) {
      throw new TypeError('Expected { serverId, channelId }');
    }
    const record = input as Record<string, unknown>;
    return { serverId: this.id(record.serverId, 'serverId'), channelId: this.id(record.channelId, 'channelId') };
  }

  private id(value: unknown, field: string): string {
    if (typeof value !== 'string' || value.length === 0 || value.length > this.maxIdLength || value !== value.trim()) {
      throw new TypeError(`${field} must be a non-empty string of at most ${this.maxIdLength} characters`);
    }
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) throw new TypeError(`${field} contains control characters`);
    return value;
  }
}
