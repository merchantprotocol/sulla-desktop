// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool } from '../base';

import type { ToolResult } from '../../types';

export interface GitCheckoutErrorExplanation {
  explainIfMissing(absolutePath: string, genericExplanation?: boolean): Promise<string | undefined>;
}

export type GitCheckoutErrorExplainerLoader = () => Promise<GitCheckoutErrorExplanation>;

/** Runs the missing-checkout handoff only after a Git worker reports a missing repository. */
export abstract class GitToolBase extends BaseTool {
  constructor(private readonly loadCheckoutExplainer: GitCheckoutErrorExplainerLoader = GitToolBase.loadDefaultCheckoutExplainer) {
    super();
  }

  override async call(rawInput: unknown): Promise<ToolResult> {
    const result = await super.call(rawInput);
    const absolutePath = this.absolutePathFrom(rawInput);
    const cloneFailure = this.name === 'git_clone' && typeof result.result === 'string';
    if (result.success || !absolutePath || (!cloneFailure && !GitToolBase.isMissingCheckoutError(result))) return result;

    try {
      const explainer = await this.loadCheckoutExplainer();
      const explanation = await explainer.explainIfMissing(absolutePath, !cloneFailure);
      if (!explanation) return result;
      return {
        toolName: result.toolName,
        success:  false,
        error:    explanation,
        ...(result.errorCode ? { errorCode: result.errorCode } : {}),
        ...(result.toolCallId ? { toolCallId: result.toolCallId } : {}),
      };
    } catch {
      // The Git error remains authoritative if lookup cannot explain it.
      return result;
    }
  }

  private static async loadDefaultCheckoutExplainer(): Promise<GitCheckoutErrorExplanation> {
    const { MissingCheckoutExplainer } = await import('./MissingCheckoutExplainer');
    return new MissingCheckoutExplainer();
  }

  private static isMissingCheckoutError(result: ToolResult): boolean {
    const diagnostic = [result.error, result.result]
      .filter((value): value is string => typeof value === 'string')
      .join('\n');
    return /cannot change (?:to |directory to )|not a git repository|does not appear to be a git repository/i.test(diagnostic);
  }

  private absolutePathFrom(rawInput: unknown): string {
    let input = rawInput;
    if (typeof input === 'string') {
      try {
        input = JSON.parse(input);
      } catch {
        return '';
      }
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) return '';

    const value = input as Record<string, unknown>;
    const nested = value.input && typeof value.input === 'object' && !Array.isArray(value.input)
      ? value.input as Record<string, unknown>
      : undefined;
    const absolutePath = typeof value.absolutePath === 'string' ? value.absolutePath : nested?.absolutePath;
    return typeof absolutePath === 'string' ? absolutePath.trim() : '';
  }
}
