// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BranchWorktreeManager } from './BranchWorktreeManager';
import { BranchWriterLeases } from './BranchWriterLeases';
import { GuestRuntimeWorkspaceCommands } from './GuestRuntimeWorkspaceCommands';
import { GuestWorkspaceLock } from './GuestWorkspaceLock';
import { SharedPackageStore } from './SharedPackageStore';
import { SharedWorkspaceRegistry } from './SharedWorkspaceRegistry';
import { WorkspaceResetGate } from './WorkspaceConcurrency';
import { WorkspaceContainerShell } from './WorkspaceContainerShell';
import { WorkspaceIsolationPolicy } from './WorkspaceIsolationPolicy';
import { WorkspaceOriginRefresher } from './WorkspaceOriginRefresher';
import { WorkspaceReset } from './WorkspaceReset';
import type {
  AgentImageProvider, GuestIdentityProvider, JobLivenessProbe, WorkspaceGuestCommands, WorkspaceMirrorSource,
} from './SharedWorkspaceTypes';
import type { SharedWorkspaceLayout } from './SharedWorkspaceLayout';
import type { SharedWorkspaceSessionSweep } from './SharedWorkspaceSessionSweeper';

export interface SharedWorkspaceServicesInputs {
  /** The launcher's agent image (already pulled/loaded in the guest). */
  image:      AgentImageProvider;
  liveness:   JobLivenessProbe;
  /** This Desktop main-process instance; written into writer leases. */
  instanceId: string;
  /** Usually the app's GitMirrorCache. */
  mirror:     WorkspaceMirrorSource;
  guest?:     WorkspaceGuestCommands;
  identity?:  GuestIdentityProvider;
  extraCreateArgs?: (layout: SharedWorkspaceLayout) => Promise<string[]>;
  /** See SharedWorkspaceRegistryDependencies.afterStart. */
  afterStart?:     (layout: SharedWorkspaceLayout) => Promise<void>;
  /** See SharedWorkspaceRegistryDependencies.sessionSweeper. */
  sessionSweeper?: SharedWorkspaceSessionSweep;
}

/**
 * Composition root for the shared-workspace core: one instance per app
 * process, bound by the launcher wiring (a later story). All pieces share one
 * reader/writer reset gate (ensures, attaches, detaches and installs are
 * readers; a reset is the writer) and one origin refresher.
 */
export class SharedWorkspaceServices {
  readonly gate = new WorkspaceResetGate();
  readonly store: SharedPackageStore;
  readonly refresher: WorkspaceOriginRefresher;
  readonly registry: SharedWorkspaceRegistry;
  readonly leases: BranchWriterLeases;
  readonly worktrees: BranchWorktreeManager;
  readonly reset: WorkspaceReset;
  readonly isolation = new WorkspaceIsolationPolicy();

  constructor(inputs: SharedWorkspaceServicesInputs) {
    const adapter = new GuestRuntimeWorkspaceCommands();
    const guest = inputs.guest ?? adapter;
    const locks = new GuestWorkspaceLock();
    const shell = new WorkspaceContainerShell(guest, locks);
    this.store = new SharedPackageStore(guest, shell, locks, { gate: this.gate });
    this.refresher = new WorkspaceOriginRefresher(shell, inputs.mirror);
    this.registry = new SharedWorkspaceRegistry({
      guest, shell, identity: inputs.identity ?? adapter, image: inputs.image, mirror: inputs.mirror,
      store: this.store, refresher: this.refresher, gate: this.gate, extraCreateArgs: inputs.extraCreateArgs,
      afterStart: inputs.afterStart, sessionSweeper: inputs.sessionSweeper,
    });
    this.leases = new BranchWriterLeases(shell, inputs.liveness, inputs.instanceId);
    this.worktrees = new BranchWorktreeManager({
      shell, leases: this.leases, store: this.store, refresher: this.refresher, gate: this.gate, describe: this.registry,
    });
    this.reset = new WorkspaceReset({
      shell, registry: this.registry, worktrees: this.worktrees, leases: this.leases, gate: this.gate,
    });
  }
}
