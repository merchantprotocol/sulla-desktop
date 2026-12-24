// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GitMirrorCache } from '../gitCache/GitMirrorCache';

import { BranchTestRunner } from './BranchTestRunner';
import { ConservativeJobLiveness } from './ConservativeJobLiveness';
import { GuestRuntimeWorkspaceCommands } from './GuestRuntimeWorkspaceCommands';
import { PresentAgentImageProvider } from './PresentAgentImageProvider';
import { SharedWorkspaceServices } from './SharedWorkspaceServices';
import type { AgentImageProvider, JobLivenessProbe, WorkspaceMirrorSource } from './SharedWorkspaceTypes';

export interface SharedWorkspaceServicesFactoryInputs {
  /** Default: the agent image already in the guest (see PresentAgentImageProvider's S2 TODO). */
  image?:      AgentImageProvider;
  /** Default: every job is alive (see ConservativeJobLiveness's S2 TODO). */
  liveness?:   JobLivenessProbe;
  /** Default: the app's token-free VM git mirror (GitMirrorCache). */
  mirror?:     WorkspaceMirrorSource;
  instanceId?: string;
}

/**
 * Builds the app's one `SharedWorkspaceServices` (the composition root)
 * lazily, on first use, and hands the same instance to every caller: the
 * reset gate, ensure single-flight and origin-fetch TTL only protect callers
 * that share it. Also owns the one `BranchTestRunner`, so concurrent test
 * runs on the same branch share one read-only tree.
 *
 * Wired the way scripts/shared-workspace-acceptance/WorkspaceHarnessServices
 * builds it, with production adapters: the `sulla-runtime exec` guest
 * channel (guest commands and identity), GitMirrorCache, the present agent
 * image and a conservative liveness probe.
 *
 * TODO(shared-workspaces S2, launcher wiring): when the launcher builds its
 * SharedWorkspaceServices, pass that same instance in here (or move this
 * factory into the launcher's service provider) so tools and launches share
 * one reset gate; until then only the workspace tools use it.
 */
export class SharedWorkspaceServicesFactory {
  private built?: { services: SharedWorkspaceServices; testRunner: BranchTestRunner };

  constructor(private readonly inputs: SharedWorkspaceServicesFactoryInputs = {}) {}

  services(): SharedWorkspaceServices {
    return this.build().services;
  }

  testRunner(): BranchTestRunner {
    return this.build().testRunner;
  }

  private build(): { services: SharedWorkspaceServices; testRunner: BranchTestRunner } {
    if (this.built) return this.built;
    const guest = new GuestRuntimeWorkspaceCommands();
    const services = new SharedWorkspaceServices({
      image:      this.inputs.image ?? new PresentAgentImageProvider(guest),
      liveness:   this.inputs.liveness ?? new ConservativeJobLiveness(),
      instanceId: this.inputs.instanceId ?? `desktop-${ process.pid }`,
      mirror:     this.inputs.mirror ?? new GitMirrorCache(),
      guest,
      identity:   guest,
    });
    this.built = { services, testRunner: new BranchTestRunner({ registry: services.registry, worktrees: services.worktrees, store: services.store }) };
    return this.built;
  }
}

/** The app's one factory; the workspace tools share it. */
export const sharedWorkspaceServicesFactory = new SharedWorkspaceServicesFactory();
