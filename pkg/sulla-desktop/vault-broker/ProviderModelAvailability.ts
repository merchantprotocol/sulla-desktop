// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** A provider refusal that names a model the connected account cannot use. */
export interface ModelUnavailableMatch {
  /** The refused model id, when the provider named one that is safe to show. */
  model?: string;
}

/**
 * Recognises "this model is not on your account" refusals. OpenAI answers a
 * Codex request for a model outside the ChatGPT account's catalog with HTTP
 * 400 `{"error":{"code":"model_not_in_accessible_catalog","message":"The
 * 'gpt-x' model is not supported when using Codex with a ChatGPT account."}}`.
 * That is a permanent, account-level answer: retrying the same model can only
 * fail the same way, and it is not an outage of the provider or the bridge.
 */
export class ProviderModelAvailability {
  static readonly CATALOG_CODE = 'model_not_in_accessible_catalog';

  private static readonly TEXT_PATTERNS: readonly RegExp[] = [
    /\bmodel_not_in_accessible_catalog\b/i,
    /model is not supported when using codex with a chatgpt account/i,
  ];

  private static readonly MODEL_PATTERNS: readonly RegExp[] = [
    /\bthe\s+\\?['"`]([^'"`\\\s]{1,80})\\?['"`]\s+model is not supported/i,
    /\bmodel\s+\\?['"`]([^'"`\\\s]{1,80})\\?['"`]\s+is not supported/i,
  ];

  private static readonly SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,79}$/;

  /** Structured provider error body: `error.code` decides, the message is a fallback. */
  static fromProviderError(code: unknown, message: unknown): ModelUnavailableMatch | undefined {
    const text = typeof message === 'string' ? message : '';
    if (code === this.CATALOG_CODE) return this.match(text);
    return this.fromText(text);
  }

  /** Free text such as a CLI error line or an error's cause chain message. */
  static fromText(text: string): ModelUnavailableMatch | undefined {
    if (!text || !this.TEXT_PATTERNS.some(pattern => pattern.test(text))) return undefined;
    return this.match(text);
  }

  /** Walk an error's cause chain (CLI faults wrap the provider text). */
  static fromError(error: unknown): ModelUnavailableMatch | undefined {
    let current: any = error;
    for (let depth = 0; current && depth < 8; depth++) {
      const text = typeof current === 'string' ? current : String(current?.message ?? '');
      const found = this.fromText(text);
      if (found) return found;
      current = typeof current === 'object' ? current.cause : undefined;
    }
    return undefined;
  }

  private static match(text: string): ModelUnavailableMatch {
    for (const pattern of this.MODEL_PATTERNS) {
      const model = text.match(pattern)?.[1];
      if (model && this.SAFE_MODEL.test(model)) return { model };
    }
    return {};
  }
}
