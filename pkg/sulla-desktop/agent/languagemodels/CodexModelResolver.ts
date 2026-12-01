// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * The model Sulla launches Codex with when no concrete model was selected.
 * Codex CLI 0.171 otherwise picks its own built-in default, which a ChatGPT
 * account may not be allowed to use (OpenAI answers 400
 * model_not_in_accessible_catalog). Neither the settings nor the shared model
 * catalog carry a Codex default model, so this constant is the default.
 */
export const CODEX_SAFE_DEFAULT_MODEL = 'gpt-5.6-luna';

/**
 * Turns a CodexService's selected model into the concrete `--model` value it
 * launches with. An explicit model is returned unchanged; the provider id
 * placeholder ('codex', used by the default singleton and by catalog entries
 * with selectionMode 'automatic') and an empty value resolve to the default.
 */
export class CodexModelResolver {
  private announcedDefault = false;

  constructor(
    private readonly defaultModel: string = CODEX_SAFE_DEFAULT_MODEL,
    private readonly logLine: (line: string) => void = () => {},
  ) {}

  /** True when `model` names a real Codex model rather than the provider placeholder. */
  static isExplicit(model: string | undefined): model is string {
    const trimmed = (model ?? '').trim();
    return !!trimmed && trimmed !== 'codex';
  }

  resolve(selected: string | undefined): string {
    if (CodexModelResolver.isExplicit(selected)) return selected.trim();
    if (!this.announcedDefault) {
      this.announcedDefault = true;
      this.logLine(`[CodexService] No Codex model selected; launching with the default model ${ this.defaultModel }.`);
    }
    return this.defaultModel;
  }
}
