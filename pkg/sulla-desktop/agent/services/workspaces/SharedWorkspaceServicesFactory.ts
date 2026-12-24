// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GitMirrorCache } from '../gitCache/GitMirrorCache';

import { BranchTestRunner } from './BranchTestRunner';
import { EnsuredAgentImageProvider, LauncherAgentImageEnsure } from './EnsuredAgentImageProvider';
import { FallbackAgentImageProvider } from './FallbackAgentImageProvider';
import { GuestRuntimeWorkspaceCommands } from './GuestRuntimeWorkspaceCommands';
import { JobRegistryLiveness, type LivenessJobLookup } from './JobRegistryLiveness';
import { PresentAgentImageProvider } from './PresentAgentImageProvider';
import { SharedWorkspaceServices } from './SharedWorkspaceServices';
import { SharedWorkspaceSessionSweeper, type SharedWorkspaceSessionSweep } from './SharedWorkspaceSessionSweeper';
import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { AgentImageProvider, JobLivenessProbe, WorkspaceMirrorSource } from './SharedWorkspaceTypes';

export interface SharedWorkspaceServicesFactoryInputs {
  /**
   * Default (the workspace tools' provider): FallbackAgentImageProvider that
   * first tries EnsuredAgentImageProvider over the launcher's
   * `ensureAgentImageForWorkspace` (S2-c export; requires
   * `com.sulla.agent.shared-workspace=1`), then falls back to
   * PresentAgentImageProvider (the agent image already in the guest, no label
   * requirement). The tools never host a session CLI, so they need no label;
   * session launches (S2-c) must pass or check the labelled provider themselves.
   */
  image?:      AgentImageProvider;
  /** Default: JobRegistryLiveness over the agent job registry. */
  liveness?:   JobLivenessProbe;
  /** Default: the app's token-free VM git mirror (GitMirrorCache). */
  mirror?:     WorkspaceMirrorSource;
  instanceId?: string;
  /** Launcher wiring (S2-c): SharedWorkspaceContainerSpec args. Default none. */
  extraCreateArgs?: (layout: SharedWorkspaceLayout) => Promise<string[]>;
  /** Launcher wiring (S2-c): service network + workspace Files actor. Default none. */
  afterStart?: (layout: SharedWorkspaceLayout) => Promise<void>;
  /** Default: SharedWorkspaceSessionSweeper over the liveness probe; `null` turns sweeping off. */
  sessionSweeper?: SharedWorkspaceSessionSweep | null;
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
 * channel (guest commands and identity), GitMirrorCache, the launcher-ensured
 * agent image with a present-image fallback for the tools
 * (FallbackAgentImageProvider), job-registry liveness
 * (JobRegistryLiveness) and the dead-session sweeper.
 *
 * TODO(shared-workspaces S2-c, launcher wiring): when the launcher builds its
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
    const liveness = this.inputs.liveness ?? new JobRegistryLiveness(this.jobLookup());
    const launcherImage = new LauncherAgentImageEnsure();
    const services = new SharedWorkspaceServices({
      image:           this.inputs.image ?? new FallbackAgentImageProvider(
        new EnsuredAgentImageProvider(() => launcherImage.ensure(), guest),
        new PresentAgentImageProvider(guest),
      ),
      liveness,
      instanceId:      this.inputs.instanceId ?? `desktop-${ process.pid }`,
      mirror:          this.inputs.mirror ?? new GitMirrorCache(),
      guest,
      identity:        guest,
      extraCreateArgs: this.inputs.extraCreateArgs,
      afterStart:      this.inputs.afterStart,
      sessionSweeper:  this.inputs.sessionSweeper === null
        ? undefined
        : this.inputs.sessionSweeper ?? new SharedWorkspaceSessionSweeper({ guest, liveness }),
    });
    this.built = { services, testRunner: new BranchTestRunner({ registry: services.registry, worktrees: services.worktrees, store: services.store, gate: services.gate }) };
    return this.built;
  }

  /** Loaded lazily: the job registry pulls in the agent job service, which must not load with this module. */
  private jobLookup(): LivenessJobLookup {
    return jobId => import('../../tools/agents/jobRegistry').then(registry => registry.getJob(jobId));
  }
}

/** The app's one factory; the workspace tools share it. */
export const sharedWorkspaceServicesFactory = new SharedWorkspaceServicesFactory();
