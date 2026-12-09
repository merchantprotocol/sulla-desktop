// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

const WALLET_ORIGIN = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):4777(?:[/:?#\s"'`]|$)/i;

export class WalletProvenanceFilter {
  private readonly targetKeys = new Set([
    'url', 'uri', 'href', 'origin', 'host', 'hostname', 'endpoint', 'address', 'target',
    'command', 'cmd', 'script', 'request', 'args', 'options',
  ]);

  shouldSkip(event: unknown): boolean {
    if (!event || typeof event !== 'object' || Array.isArray(event)) return false;
    const record = event as Record<string, unknown>;
    if (record.type !== 'tool_call') return false;
    return this.containsWalletOrigin(record.args);
  }

  shouldSkipMalformedLine(rawLine: string): boolean {
    // A malformed tool call cannot be parsed safely. Only exclude it when both
    // the tool-call marker and the wallet origin are plainly present.
    return /"type"\s*:\s*"tool_call"/i.test(rawLine) && WALLET_ORIGIN.test(rawLine);
  }

  private containsWalletOrigin(value: unknown): boolean {
    if (typeof value === 'string') return WALLET_ORIGIN.test(value);
    if (Array.isArray(value)) return value.some(item => this.containsWalletOrigin(item));
    if (!value || typeof value !== 'object') return false;
    const record = value as Record<string, unknown>;
    const host = typeof record.host === 'string' ? record.host : record.hostname;
    if ((host === 'localhost' || host === '127.0.0.1') && Number(record.port) === 4777) return true;
    return Object.entries(record).some(([key, item]) => this.targetKeys.has(key.toLowerCase()) && this.containsWalletOrigin(item));
  }
}
