// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { LinkWireFrame } from './LinkRoute';

/** Shared strict shape check keeps direct and Cloud transports on the same frame grammar. */
export class LinkWireFrameValidator {
  isValid(value: unknown): value is LinkWireFrame {
    if (!value || typeof value !== 'object') return false;
    const frame = value as Record<string, unknown>;
    if (frame.kind === 'env') {
      const envelope = frame.envelope as Record<string, unknown> | null;
      return typeof frame.senderIncarnation === 'string' && frame.senderIncarnation.length > 0 && frame.senderIncarnation.length <= 256 &&
        (frame.expiresAt === undefined || (typeof frame.expiresAt === 'number' && Number.isFinite(frame.expiresAt))) &&
        !!envelope && typeof envelope === 'object' && typeof envelope.id === 'string' &&
        typeof envelope.channel === 'string' && typeof envelope.type === 'string' &&
        Number.isSafeInteger(envelope.seq) && Number(envelope.seq) > 0 &&
        typeof envelope.epoch === 'string' && envelope.epoch.length > 0 &&
        (envelope.urgent === undefined || typeof envelope.urgent === 'boolean') &&
        typeof envelope.from === 'string' && typeof envelope.to === 'string' &&
        typeof envelope.sentAt === 'number' && Object.prototype.hasOwnProperty.call(envelope, 'body');
    }
    if (frame.kind === 'ack') {
      return typeof frame.channel === 'string' && Number.isSafeInteger(frame.seq) && Number(frame.seq) > 0 &&
        typeof frame.id === 'string' && typeof frame.epoch === 'string' && frame.epoch.length > 0 &&
        (frame.urgent === undefined || typeof frame.urgent === 'boolean');
    }
    if (frame.kind === 'done') {
      return typeof frame.id === 'string' && typeof frame.channel === 'string' && typeof frame.epoch === 'string' &&
        frame.epoch.length > 0 && Number.isSafeInteger(frame.seq) && Number(frame.seq) > 0 &&
        (frame.urgent === undefined || typeof frame.urgent === 'boolean') &&
        (frame.deadLetter === undefined || typeof frame.deadLetter === 'string');
    }
    if (frame.kind === 'unpair') {
      return typeof frame.from === 'string' && typeof frame.to === 'string' && typeof frame.epoch === 'string' && frame.epoch.length > 0;
    }
    if (frame.kind === 'unpair-challenge') {
      return typeof frame.from === 'string' && typeof frame.to === 'string' && typeof frame.epoch === 'string' &&
        frame.epoch.length > 0 && typeof frame.nonce === 'string' && frame.nonce.length >= 16;
    }
    if (frame.kind === 'unpair-proof') {
      return typeof frame.from === 'string' && typeof frame.to === 'string' && typeof frame.epoch === 'string' &&
        frame.epoch.length > 0 && typeof frame.nonce === 'string' && frame.nonce.length >= 16 &&
        typeof frame.signature === 'string' && frame.signature.length > 0;
    }
    if (frame.kind === 'eph') {
      const ephemeral = frame.frame as Record<string, unknown> | null;
      const body = ephemeral?.body as Record<string, unknown> | null;
      return !!ephemeral && typeof ephemeral === 'object' && typeof ephemeral.channel === 'string' &&
        typeof ephemeral.type === 'string' && typeof ephemeral.from === 'string' && typeof ephemeral.to === 'string' &&
        typeof ephemeral.sentAt === 'number' && !!body && typeof body === 'object' && typeof body.streamId === 'string' &&
        Number.isSafeInteger(body.offset) && Number(body.offset) >= 0 && Object.prototype.hasOwnProperty.call(ephemeral, 'body');
    }
    if (frame.kind === 'ping' || frame.kind === 'pong') return typeof frame.id === 'string' && typeof frame.sentAt === 'number';
    if (frame.kind === 'resume') {
      if (typeof frame.id !== 'string' || !frame.id || frame.id.length > 128 ||
          (frame.replyTo !== undefined && (typeof frame.replyTo !== 'string' || !frame.replyTo || frame.replyTo.length > 128)) ||
          typeof frame.incarnation !== 'string' || !frame.incarnation || frame.incarnation.length > 256 ||
          !frame.stored || typeof frame.stored !== 'object' || Array.isArray(frame.stored)) return false;
      const stored = this.validWatermarks(frame.stored);
      const storedAhead = frame.storedAhead === undefined || this.validStoredAhead(frame.storedAhead);
      const consumed = frame.consumed === undefined || this.validWatermarks(frame.consumed);
      const deadLetters = frame.deadLetters === undefined || this.validDeadLetters(frame.deadLetters);
      return stored && storedAhead && consumed && deadLetters;
    }
    return false;
  }

  private validWatermarks(value: unknown): value is Record<string, number> {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
      Object.values(value as Record<string, unknown>).every(item => Number.isSafeInteger(item) && Number(item) >= 0);
  }

  private validStoredAhead(value: unknown): boolean {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    return Object.values(value as Record<string, unknown>).every(ranges => {
      if (!Array.isArray(ranges) || ranges.length > 8_192) return false;
      let previousEnd = 0;
      for (const value of ranges) {
        if (!value || typeof value !== 'object') return false;
        const range = value as Record<string, unknown>;
        if (typeof range.from !== 'number' || typeof range.to !== 'number' || !Number.isSafeInteger(range.from) ||
            !Number.isSafeInteger(range.to) || range.from < 1 || range.to < range.from || range.from <= previousEnd) return false;
        previousEnd = range.to;
      }
      return true;
    });
  }

  private validDeadLetters(value: unknown): boolean {
    return !!value && typeof value === 'object' && !Array.isArray(value) &&
      Object.values(value as Record<string, unknown>).every(items => Array.isArray(items) && items.every(item => !!item &&
        typeof item === 'object' && Number.isSafeInteger((item as Record<string, unknown>).seq) &&
        Number((item as Record<string, unknown>).seq) > 0 && typeof (item as Record<string, unknown>).error === 'string'));
  }
}
