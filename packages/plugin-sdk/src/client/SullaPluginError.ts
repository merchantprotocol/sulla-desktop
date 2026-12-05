// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_BRIDGE_ERROR_CODES, type PluginBridgeErrorCode } from '../protocol/v1.js';

/** A failed bridge call. `code` is always one of the six protocol v1 error codes. */
export class SullaPluginError extends Error {
  constructor(readonly code: PluginBridgeErrorCode, message: string, readonly method?: string) {
    super(message);
    this.name = 'SullaPluginError';
  }
}

/**
 * Turns whatever the bridge rejected with into a SullaPluginError.
 *
 * The host may reject with a `{code, message}` object, an Error carrying `code`,
 * or (after crossing contextBridge, which drops custom Error fields) an Error whose
 * message starts with `<code>:`. Anything unrecognised maps to `unavailable` so a
 * plugin never has to handle codes outside the v1 list.
 */
export class SullaPluginErrorMapper {
  private static readonly CODES: ReadonlySet<string> = new Set<string>(PLUGIN_BRIDGE_ERROR_CODES);
  private static readonly PREFIX = /^\s*(?:Error invoking remote method '[^']*':\s*(?:Error:\s*)?)?([a-z_]+)\s*:\s*(.*)$/s;

  map(raw: unknown, method?: string): SullaPluginError {
    if (raw instanceof SullaPluginError) return raw;
    const record = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const message = typeof record.message === 'string' ? record.message : typeof raw === 'string' ? raw : '';

    if (this.isCode(record.code)) return new SullaPluginError(record.code, message || record.code, method);

    const prefixed = SullaPluginErrorMapper.PREFIX.exec(message);
    if (prefixed && this.isCode(prefixed[1])) return new SullaPluginError(prefixed[1], prefixed[2].trim() || prefixed[1], method);

    return new SullaPluginError('unavailable', message || 'The Sulla plugin host did not answer.', method);
  }

  private isCode(value: unknown): value is PluginBridgeErrorCode {
    return typeof value === 'string' && SullaPluginErrorMapper.CODES.has(value);
  }
}
