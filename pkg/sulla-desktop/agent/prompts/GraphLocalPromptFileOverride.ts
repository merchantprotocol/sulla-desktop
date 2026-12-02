// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface GraphLocalPromptFileOverrideValue {
  readonly agentId: 'coding-manager';
  readonly fileName: 'prompt.md';
  readonly content: string;
  readonly fileId: string;
  readonly versionId: string;
  readonly decisionId: string;
  readonly requestId: string;
  readonly activeOccurrenceId: string;
}

const GRAPH_LOCAL_PROMPT_OVERRIDE: unique symbol = Symbol('graph-local-prompt-file-override');
type PromptOverrideState = object & { [GRAPH_LOCAL_PROMPT_OVERRIDE]?: GraphLocalPromptFileOverrideValue };

/** Keeps an approved prompt snapshot on one live graph state without serializing it. */
export class GraphLocalPromptFileOverride {
  attach(state: object, value: GraphLocalPromptFileOverrideValue): void {
    this.clear(state);
    Object.defineProperty(state, GRAPH_LOCAL_PROMPT_OVERRIDE, {
      configurable: true,
      enumerable: false,
      writable: false,
      value: Object.freeze({ ...value }),
    });
  }

  read(state: object | undefined, agentId: string): GraphLocalPromptFileOverrideValue | undefined {
    if (!state) return undefined;
    const value = (state as PromptOverrideState)[GRAPH_LOCAL_PROMPT_OVERRIDE];
    return value?.agentId === agentId && value.fileName === 'prompt.md' ? value : undefined;
  }

  clear(state: object | undefined): void {
    if (!state) return;
    delete (state as PromptOverrideState)[GRAPH_LOCAL_PROMPT_OVERRIDE];
  }

  /** Replaces only prompt.md; every other published/local prompt file is untouched. */
  applyToPromptFiles(
    agentId: string,
    promptFiles: Array<[string, string]>,
    override?: GraphLocalPromptFileOverrideValue,
  ): Array<[string, string]> {
    const files = promptFiles.map(([name, content]) => [name, content] as [string, string]);
    if (!override || override.agentId !== agentId || override.fileName !== 'prompt.md') return files;
    const index = files.findIndex(([name]) => name === 'prompt.md');
    if (index >= 0) files[index] = ['prompt.md', override.content];
    else files.push(['prompt.md', override.content]);
    return files;
  }
}
