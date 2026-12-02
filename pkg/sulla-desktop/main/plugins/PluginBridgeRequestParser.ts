// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginBridgeRequest } from '@pkg/shared/plugins/PluginBridgeProtocol';

export type ParsedBridgeRequest =
  | { kind: 'ok'; request: Required<PluginBridgeRequest> }
  | { kind: 'invalid'; id: string; message: string }
  | { kind: 'drop' };

interface JsonWalkState {
  bytes: number;
  active: WeakSet<object>;
  frames: JsonWalkFrame[];
}

type JsonWalkFrame =
  | { kind: 'array'; value: unknown[]; depth: number; index: number }
  | { kind: 'object'; value: Record<string, unknown>; depth: number; keys: IterableIterator<string>; count: number };

/** Largest accepted request (storage values are capped at 1 MB per plugin). */
const MAX_REQUEST_BYTES = 1024 * 1024 + 16 * 1024;
const MAX_NESTING_DEPTH = 32;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const METHOD_PATTERN = /^[a-z][A-Za-z0-9]*(?:\.[A-Za-z0-9]+){0,4}$/;

/**
 * Shape-checks an untrusted `plugin-bridge:request` payload. A payload without
 * a usable id can't be answered and is dropped; one with an id but a bad
 * method/params is answered `invalid_params`.
 */
export class PluginBridgeRequestParser {
  parse(payload: unknown): ParsedBridgeRequest {
    if (!this.isPlainObject(payload)) return { kind: 'drop' };
    const { id, method, params } = payload as Record<string, unknown>;
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) return { kind: 'drop' };
    if (typeof method !== 'string' || method.length > 64 || !METHOD_PATTERN.test(method)) {
      return { kind: 'invalid', id, message: 'method must be a protocol method name' };
    }
    if (params !== undefined && !this.isPlainObject(params)) return { kind: 'invalid', id, message: 'params must be an object' };
    if (!this.withinBudget(params)) return { kind: 'invalid', id, message: 'request is too large' };

    return { kind: 'ok', request: { id, method, params: (params ?? {}) as Record<string, unknown> } };
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);

    return proto === Object.prototype || proto === null;
  }

  private withinBudget(value: unknown): boolean {
    if (value === undefined) return true;
    const state: JsonWalkState = { bytes: 0, active: new WeakSet(), frames: [] };
    try {
      if (!this.pushValue(value, 0, false, state)) return false;
      while (state.frames.length > 0) {
        const frame = state.frames[state.frames.length - 1];
        if (frame.kind === 'array') {
          if (frame.index >= frame.value.length) {
            if (!this.addBytes(state, 1)) return false;
            state.active.delete(frame.value);
            state.frames.pop();
            continue;
          }
          if (frame.index > 0 && !this.addBytes(state, 1)) return false;
          const descriptor = Object.getOwnPropertyDescriptor(frame.value, String(frame.index++));
          if (descriptor && !('value' in descriptor)) return false;
          if (!this.pushValue(descriptor?.value, frame.depth + 1, true, state)) return false;
          continue;
        }
        const next = frame.keys.next();
        if (next.done) {
          if (!this.addBytes(state, 1)) return false;
          state.active.delete(frame.value);
          state.frames.pop();
          continue;
        }
        const descriptor = Object.getOwnPropertyDescriptor(frame.value, next.value);
        if (!descriptor || !descriptor.enumerable) continue;
        if (!('value' in descriptor)) return false;
        if (descriptor.value === undefined || typeof descriptor.value === 'function' || typeof descriptor.value === 'symbol') continue;
        const keyBytes = this.jsonStringBytes(next.value, MAX_REQUEST_BYTES - state.bytes);
        if (keyBytes === null || !this.addBytes(state, keyBytes + 1 + (frame.count ? 1 : 0))) return false;
        frame.count++;
        if (!this.pushValue(descriptor.value, frame.depth + 1, false, state)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  private pushValue(value: unknown, depth: number, arraySlot: boolean, state: JsonWalkState): boolean {
    if (depth > MAX_NESTING_DEPTH) return false;
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return arraySlot ? this.addBytes(state, 4) : false;
    if (value === null) return this.addBytes(state, 4);
    if (typeof value === 'boolean') return this.addBytes(state, value ? 4 : 5);
    if (typeof value === 'number') return this.addBytes(state, Buffer.byteLength(Number.isFinite(value) ? String(value) : 'null', 'utf8'));
    if (typeof value === 'string') {
      const size = this.jsonStringBytes(value, MAX_REQUEST_BYTES - state.bytes);
      return size !== null && this.addBytes(state, size);
    }
    if (typeof value !== 'object' || state.active.has(value)) return false;
    state.active.add(value);
    if (Array.isArray(value)) {
      const minimum = value.length === 0 ? 2 : value.length * 2 + 1;
      if (minimum > MAX_REQUEST_BYTES - state.bytes || !this.addBytes(state, 1)) return false;
      state.frames.push({ kind: 'array', value, depth, index: 0 });
      return true;
    }
    if (!this.isPlainObject(value) || !this.addBytes(state, 1)) return false;
    state.frames.push({ kind: 'object', value, depth, keys: this.ownEnumerableKeys(value), count: 0 });
    return true;
  }

  private addBytes(state: JsonWalkState, amount: number): boolean {
    if (!Number.isSafeInteger(amount) || amount < 0 || amount > MAX_REQUEST_BYTES - state.bytes) return false;
    state.bytes += amount;
    return true;
  }

  private jsonStringBytes(value: string, remaining: number): number | null {
    let bytes = 2;
    if (bytes > remaining) return null;
    for (let index = 0; index < value.length; index++) {
      const code = value.charCodeAt(index);
      if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) bytes += 2;
      else if (code < 0x20) bytes += 6;
      else if (code >= 0xd800 && code <= 0xdbff) {
        const next = value.charCodeAt(index + 1);
        if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index++ }
        else bytes += 6;
      } else if (code >= 0xdc00 && code <= 0xdfff) bytes += 6;
      else if (code < 0x80) bytes++;
      else if (code < 0x800) bytes += 2;
      else bytes += 3;
      if (bytes > remaining) return null;
    }
    return bytes;
  }

  private *ownEnumerableKeys(value: Record<string, unknown>): IterableIterator<string> {
    for (const key in value) {
      if (Object.prototype.hasOwnProperty.call(value, key)) yield key;
    }
  }
}
