// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentImageProvider, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/** Image label: the image's in-container `sulla` CLI accepts a per-session `SULLA_AGENT_SESSION_DIR`. */
export const SHARED_WORKSPACE_IMAGE_LABEL = 'com.sulla.agent.shared-workspace';

/**
 * The agent image cannot host shared sessions (too old, no capability label,
 * or the launcher cannot ensure it yet). Callers fall back to sandboxed.
 */
export class SharedWorkspaceImageUnsupportedError extends Error {
  constructor(readonly image: string | null, readonly detail: string) {
    super(`Agent image ${ image ?? '(unresolved)' } cannot host shared workspaces: ${ detail }`);
    this.name = 'SharedWorkspaceImageUnsupportedError';
  }
}

/** Pulls, loads or builds the agent image (the launcher's single-flighted `ensureAgentImage`). */
export type AgentImageEnsure = () => Promise<{ image: string }>;

/**
 * The agent image for a shared workspace container, ensured the same way
 * every per-agent launch ensures it (so the first workspace on a fresh
 * machine can pull or build it), and accepted only when it carries
 * `com.sulla.agent.shared-workspace=1` (S2 plan §3). Until an image with the
 * label is pinned, every shared decision falls back to sandboxed (W8).
 */
export class EnsuredAgentImageProvider implements AgentImageProvider {
  constructor(
    private readonly ensure: AgentImageEnsure,
    private readonly guest: WorkspaceGuestCommands,
    private readonly inspectTimeoutMs = 30_000,
  ) {}

  async image(): Promise<string> {
    const { image } = await this.ensure();
    if (typeof image !== 'string' || !image.trim()) throw new SharedWorkspaceImageUnsupportedError(null, 'the launcher returned no image');
    let label: string;
    try {
      label = (await this.guest.run(
        ['docker', 'image', 'inspect', '--format', `{{index .Config.Labels "${ SHARED_WORKSPACE_IMAGE_LABEL }"}}`, image],
        undefined, this.inspectTimeoutMs,
      )).trim();
    } catch (error) {
      throw new SharedWorkspaceImageUnsupportedError(image, `inspect failed: ${ (error as Error).message }`);
    }
    if (label !== '1') throw new SharedWorkspaceImageUnsupportedError(image, `label ${ SHARED_WORKSPACE_IMAGE_LABEL } is "${ label || '<no value>' }", not "1"`);
    return image;
  }
}

/** The launcher module surface the default ensure needs; `ensureAgentImageForWorkspace` arrives in S2-c. */
export type AgentLauncherModuleLoader = () => Promise<Record<string, unknown>>;

/**
 * Default `AgentImageEnsure`: loads AgentContainerLauncher lazily (breaking
 * the import cycle) and calls its `ensureAgentImageForWorkspace` export.
 * Before S2-c adds that export, it throws SharedWorkspaceImageUnsupportedError
 * so every caller falls back to sandboxed.
 */
export class LauncherAgentImageEnsure {
  constructor(private readonly load: AgentLauncherModuleLoader = () => import('../AgentContainerLauncher').then(module => module as unknown as Record<string, unknown>)) {}

  async ensure(): Promise<{ image: string }> {
    const launcher = await this.load();
    const ensure = launcher.ensureAgentImageForWorkspace;
    if (typeof ensure !== 'function') {
      throw new SharedWorkspaceImageUnsupportedError(null, 'AgentContainerLauncher does not export ensureAgentImageForWorkspace yet');
    }
    const result = await (ensure as () => Promise<{ image?: unknown }>)();
    if (!result || typeof result.image !== 'string') throw new SharedWorkspaceImageUnsupportedError(null, 'ensureAgentImageForWorkspace returned no image');
    return { image: result.image };
  }
}
