// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface HiddenTaskParentContext {
  parentChannel: string;
  parentThreadId?: string;
  parentAgentId?: string;
  parentDepth: number;
}

export interface HiddenTaskLaunchRequest<TTask, TInput, TDecision> {
  tasks: TTask[];
  input: TInput;
  parent: HiddenTaskParentContext;
  decisions: TDecision[];
}

/** Stateless shared entry point for hidden task launching with explicit parent lineage. */
export class HiddenTaskLauncher {
  static launch<TTask, TInput, TDecision, TResult>(
    request: HiddenTaskLaunchRequest<TTask, TInput, TDecision>,
    delegate: (request: HiddenTaskLaunchRequest<TTask, TInput, TDecision>) => Promise<TResult>,
  ): Promise<TResult> {
    return delegate(request);
  }
}
