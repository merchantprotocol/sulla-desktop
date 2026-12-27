// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** `shared`: run inside the repo's shared workspace. `sandboxed`: today's per-agent container. */
export type WorkspaceIsolationMode = 'shared' | 'sandboxed';

export interface WorkspaceIsolationInputs {
  /** Per-launch override on a spawn_agent task (`sandboxed`), next to `runLocation`. */
  launchOverride?:         boolean | null;
  /** The agent definition's permanent `runSandboxed` flag. */
  definitionRunSandboxed?: boolean | null;
}

/**
 * Resolves how one agent run is isolated: launch override, then the agent
 * definition, then the default (shared). Pure: the caller passes the values;
 * spawn_agent, the agent definition schema and the launcher wire it later.
 */
export class WorkspaceIsolationPolicy {
  constructor(private readonly defaultMode: WorkspaceIsolationMode = 'shared') {}

  resolve(inputs: WorkspaceIsolationInputs = {}): WorkspaceIsolationMode {
    const sandboxed = this.flag(inputs.launchOverride) ?? this.flag(inputs.definitionRunSandboxed);
    if (sandboxed === undefined) return this.defaultMode;
    return sandboxed ? 'sandboxed' : 'shared';
  }

  isSandboxed(inputs: WorkspaceIsolationInputs = {}): boolean {
    return this.resolve(inputs) === 'sandboxed';
  }

  private flag(value: boolean | null | undefined): boolean | undefined {
    return typeof value === 'boolean' ? value : undefined;
  }
}
