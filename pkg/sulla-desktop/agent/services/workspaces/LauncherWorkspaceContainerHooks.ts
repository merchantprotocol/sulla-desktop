// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';

/** What AgentContainerLauncher exports as `sharedWorkspaceContainerHooks`. */
export interface WorkspaceContainerHooks {
  /** SharedWorkspaceContainerSpec args: egress, `--add-host`, limits, session parent binds, memory seed, Files anchor. */
  extraCreateArgs(layout: SharedWorkspaceLayout): Promise<string[]>;
  /** Joins the service network and registers the workspace Files actor. Idempotent. */
  afterStart(layout: SharedWorkspaceLayout): Promise<void>;
}

/** The launcher module surface these hooks need. */
export type WorkspaceHooksModuleLoader = () => Promise<Record<string, unknown>>;

/**
 * The default workspace container hooks of SharedWorkspaceServicesFactory:
 * loads AgentContainerLauncher lazily (breaking the import cycle) and
 * delegates to its `sharedWorkspaceContainerHooks`. With no such export
 * (an older launcher) create gets no extra args and afterStart does
 * nothing; the container then lacks the session parent binds and every
 * session launch falls back to sandboxed
 * (SharedWorkspaceContainerCompatibility), while the tools keep working.
 */
export class LauncherWorkspaceContainerHooks implements WorkspaceContainerHooks {
  constructor(private readonly load: WorkspaceHooksModuleLoader = () => import('../AgentContainerLauncher').then(module => module as unknown as Record<string, unknown>)) {}

  async extraCreateArgs(layout: SharedWorkspaceLayout): Promise<string[]> {
    return (await this.hooks())?.extraCreateArgs(layout) ?? [];
  }

  async afterStart(layout: SharedWorkspaceLayout): Promise<void> {
    await (await this.hooks())?.afterStart(layout);
  }

  private async hooks(): Promise<WorkspaceContainerHooks | undefined> {
    const candidate = (await this.load()).sharedWorkspaceContainerHooks as Partial<WorkspaceContainerHooks> | undefined;
    return typeof candidate?.extraCreateArgs === 'function' && typeof candidate.afterStart === 'function'
      ? candidate as WorkspaceContainerHooks
      : undefined;
  }
}
