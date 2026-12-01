// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginBridgeRequest } from '@pkg/shared/plugins/PluginBridgeProtocol';

export type ParsedBridgeRequest =
  | { kind: 'ok'; request: Required<PluginBridgeRequest> }
  | { kind: 'invalid'; id: string; message: string }
  | { kind: 'drop' };

/** Largest accepted request (storage values are capped at 1 MB per plugin). */
const MAX_REQUEST_BYTES = 1024 * 1024 + 16 * 1024;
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
    if (this.byteSize(params) > MAX_REQUEST_BYTES) return { kind: 'invalid', id, message: 'request is too large' };

    return { kind: 'ok', request: { id, method, params: (params ?? {}) as Record<string, unknown> } };
  }

  private isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);

    return proto === Object.prototype || proto === null;
  }

  private byteSize(value: unknown): number {
    if (value === undefined) return 0;
    try {
      return Buffer.byteLength(JSON.stringify(value) ?? '', 'utf8');
    } catch {
      return Number.POSITIVE_INFINITY;
    }
  }
}
