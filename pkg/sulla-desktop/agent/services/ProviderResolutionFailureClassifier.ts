// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** Recognizes only failures that can plausibly recover without changing user configuration. */
export class ProviderResolutionFailureClassifier {
  isTransient(error: unknown): boolean {
    const seen = new Set<object>();
    let current: unknown = error;
    while (current && typeof current === 'object' && !seen.has(current)) {
      seen.add(current);
      const value = current as Record<string, unknown>;
      const message = typeof value.message === 'string' ? value.message.trim() : '';
      if (!message) return false;
      if (value.providerQuotaWaitActive === true || value.waitKind === 'quota' || value.waitKind === 'rate_limit') return false;
      if (value.name === 'InheritedModelUnavailableError') return false;

      if (value.timedOut === true || value.name === 'LoopProviderStageTimeoutError' || value.name === 'TimeoutError') return true;
      if (value.name === 'WorkerCatalogUnavailable' || value.name === 'WorkerModelRoutingTimeoutError') return true;
      const code = typeof value.code === 'string' ? value.code.toUpperCase() : '';
      if (code === 'VAULT_LOCKED' || (code === '423' && /vault.*lock|lock.*vault/i.test(message))) return true;
      if (code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'EPIPE') return true;
      if (/^(57014|55P03|40P01|53300|08[A-Z0-9]{3})$/.test(code)) return true;

      if (/timeout exceeded when trying to connect|pool (?:checkout )?timeout|too many clients|connection (?:terminated|reset|closed|refused|timed out)|statement timeout|lock timeout|canceling statement due to statement timeout|timed out/i.test(message)) return true;
      if (/vault.{0,32}locked|locked.{0,32}vault/i.test(message) && (value.status === 423 || /temporary|during request|temporarily/i.test(message))) return true;
      current = value.cause;
    }
    return false;
  }
}
