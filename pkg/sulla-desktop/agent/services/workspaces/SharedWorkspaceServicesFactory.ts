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
import { LauncherWorkspaceContainerHooks, type WorkspaceContainerHooks } from './LauncherWorkspaceContainerHooks';
import { PresentAgentImageProvider } from './PresentAgentImageProvider';
import { SharedWorkspaceLaunch } from './SharedWorkspaceLaunch';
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
   * session launches use `launch()`, which requires the labelled image.
   */
  image?:      AgentImageProvider;
  /** Default: JobRegistryLiveness over the agent job registry. */
  liveness?:   JobLivenessProbe;
  /** Default: the app's token-free VM git mirror (GitMirrorCache). */
  mirror?:     WorkspaceMirrorSource;
  instanceId?: string;
  /**
   * SharedWorkspaceContainerSpec args. Default: the launcher's
   * (LauncherWorkspaceContainerHooks), so a workspace container gets the
   * session parent binds, egress and limits whether a launch or a tool
   * creates it first.
   */
  extraCreateArgs?: (layout: SharedWorkspaceLayout) => Promise<string[]>;
  /** Service network + workspace Files actor. Default: the launcher's (LauncherWorkspaceContainerHooks). */
  afterStart?: (layout: SharedWorkspaceLayout) => Promise<void>;
  /** Default create/afterStart hooks when `extraCreateArgs`/`afterStart` are not given. Default: LauncherWorkspaceContainerHooks. */
  hooks?: WorkspaceContainerHooks;
  /** Labelled image for session launches. Default: EnsuredAgentImageProvider over the launcher's ensure. */
  sessionImage?: AgentImageProvider;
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
 * The launcher takes its SharedWorkspaceLaunch from here too (`launch()`),
 * so launches and the workspace tools share one reset gate, one ensure
 * single-flight and one origin-fetch TTL. Session launches never use the
 * tools' present-image fallback: `launch()` requires the labelled image.
 */
export class SharedWorkspaceServicesFactory {
  private built?: { services: SharedWorkspaceServices; testRunner: BranchTestRunner; launch: SharedWorkspaceLaunch };

  constructor(private readonly inputs: SharedWorkspaceServicesFactoryInputs = {}) {}

  services(): SharedWorkspaceServices {
    return this.build().services;
  }

  testRunner(): BranchTestRunner {
    return this.build().testRunner;
  }

  /** The launcher's join/leave over the same services. */
  launch(): SharedWorkspaceLaunch {
    return this.build().launch;
  }

  private build(): { services: SharedWorkspaceServices; testRunner: BranchTestRunner; launch: SharedWorkspaceLaunch } {
    if (this.built) return this.built;
    const guest = new GuestRuntimeWorkspaceCommands();
    const liveness = this.inputs.liveness ?? new JobRegistryLiveness(this.jobLookup());
    const launcherImage = new LauncherAgentImageEnsure();
    const labelledImage = new EnsuredAgentImageProvider(() => launcherImage.ensure(), guest);
    const hooks = this.inputs.hooks ?? new LauncherWorkspaceContainerHooks();
    const services = new SharedWorkspaceServices({
      image:           this.inputs.image ?? new FallbackAgentImageProvider(labelledImage, new PresentAgentImageProvider(guest)),
      liveness,
      instanceId:      this.inputs.instanceId ?? `desktop-${ process.pid }`,
      mirror:          this.inputs.mirror ?? new GitMirrorCache(),
      guest,
      identity:        guest,
      extraCreateArgs: this.inputs.extraCreateArgs ?? (layout => hooks.extraCreateArgs(layout)),
      afterStart:      this.inputs.afterStart ?? (layout => hooks.afterStart(layout)),
      sessionSweeper:  this.inputs.sessionSweeper === null
        ? undefined
        : this.inputs.sessionSweeper ?? new SharedWorkspaceSessionSweeper({ guest, liveness }),
    });
    this.built = {
      services,
      testRunner: new BranchTestRunner({ registry: services.registry, worktrees: services.worktrees, store: services.store, gate: services.gate }),
      launch:     new SharedWorkspaceLaunch({ services, labelledImage: this.inputs.sessionImage ?? labelledImage, guest, identity: guest }),
    };
    return this.built;
  }

  /** Loaded lazily: the job registry pulls in the agent job service, which must not load with this module. */
  private jobLookup(): LivenessJobLookup {
    return jobId => import('../../tools/agents/jobRegistry').then(registry => registry.getJob(jobId));
  }
}

/** The app's one factory; the workspace tools and the launcher share it. */
export const sharedWorkspaceServicesFactory = new SharedWorkspaceServicesFactory();
