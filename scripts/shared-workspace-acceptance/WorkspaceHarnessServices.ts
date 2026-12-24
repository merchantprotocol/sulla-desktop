// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { VM_GIT_CACHE_ROOT } from '../../pkg/sulla-desktop/agent/services/gitCache/GitCachePaths';
import { SharedWorkspaceLayout } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceLayout';
import { SharedWorkspaceServices } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceServices';
import type {
  AgentImageProvider, JobLivenessProbe, SharedWorkspace, WorkspaceGuestCommands, WorkspaceMirrorSource,
} from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

import type { LocalGuestCommands } from './LocalGuestCommands';

/**
 * The VM mirror as it already is. In production WorkspaceOriginRefresher
 * calls GitMirrorCache.ensure (a GitHub fetch at most every 15 minutes) and
 * then fetches the main checkout from the mirror. The harness never fetches
 * from GitHub (no token in the VM shell), so a join pays the real
 * workspace-from-mirror fetch but not the GitHub refresh, and the report says so.
 */
export class ExistingVmMirror implements WorkspaceMirrorSource {
  constructor(private readonly guest: WorkspaceGuestCommands) {}

  async ensure(owner: string, repo: string): Promise<string> {
    const mirror = `${ VM_GIT_CACHE_ROOT }/${ owner.toLowerCase() }/${ repo.toLowerCase() }.git`;
    const found = (await this.guest.run(['sh', '-c', '[ -d "$1" ] && echo yes || echo no', 'sulla-acceptance-mirror', mirror])).trim();
    if (found !== 'yes') throw new Error(`No VM git mirror at ${ mirror }; open the repo once in Sulla (any git_clone) so the mirror exists`);
    return mirror;
  }
}

/** `--image`, else the image of the existing workspace container, else the newest local sulla-agent image. */
export class LocalAgentImage implements AgentImageProvider {
  constructor(private readonly guest: WorkspaceGuestCommands, private readonly explicit: string | null, private readonly containerName: string) {}

  async image(): Promise<string> {
    if (this.explicit) return this.explicit;
    const current = (await this.guest.run(['docker', 'inspect', '-f', '{{.Config.Image}}', this.containerName]).catch(() => '')).trim();
    if (current) return current;
    const listed = (await this.guest.run(['docker', 'images', 'ghcr.io/merchantprotocol/sulla-agent', '--format', '{{.Repository}}:{{.Tag}}'])).trim().split('\n')[0];
    if (!listed) throw new Error('No local ghcr.io/merchantprotocol/sulla-agent image; pass --image');
    return listed;
  }
}

/** Harness jobs are alive while the harness runs; any other job's lease is never taken over (always "alive"). */
export class HarnessJobLiveness implements JobLivenessProbe {
  async isJobAlive(): Promise<boolean> { return true }
}

/**
 * Builds the real S1 composition root (`SharedWorkspaceServices`) around the
 * VM-local guest port. A fresh instance per W2 join, so neither the
 * registry's in-memory "verified" cache nor the origin refresher's TTL hides
 * the fast-path probe and mirror fetch a new agent's join can pay (the
 * pessimistic case: in the app one instance shares them across agents).
 */
export class WorkspaceHarnessServices {
  readonly layout: SharedWorkspaceLayout;

  constructor(private readonly guest: LocalGuestCommands, readonly repo: string, private readonly image: string | null) {
    this.layout = SharedWorkspaceLayout.forRepo(repo);
  }

  create(): SharedWorkspaceServices {
    return new SharedWorkspaceServices({
      image:      new LocalAgentImage(this.guest, this.image, this.layout.containerName),
      liveness:   new HarnessJobLiveness(),
      instanceId: 'sulla-acceptance-harness',
      mirror:     new ExistingVmMirror(this.guest),
      guest:      this.guest,
      identity:   this.guest,
    });
  }

  /** Is the workspace warm (container running, checkout present, install marker present)? Read-only. */
  async isWarm(): Promise<{ warm: boolean; detail: string }> {
    const out = (await this.guest.run(['sh', '-c', [
      'running=$(docker inspect -f "{{.State.Running}}" "$1" 2>/dev/null || echo missing)',
      '[ -d "$2/.git" ] && co=yes || co=no',
      '[ -s "$3" ] && marker=yes || marker=no',
      'echo "$running $co $marker"',
    ].join('; '), 'sulla-acceptance-warm', this.layout.containerName, this.layout.checkoutPath, this.layout.installMarker])).trim();
    const [running, checkout, marker] = out.split(/\s+/);
    return { warm: running === 'true' && checkout === 'yes' && marker === 'yes', detail: `container running=${ running }, checkout=${ checkout }, install marker=${ marker }` };
  }

  describe(services: SharedWorkspaceServices): SharedWorkspace {
    return services.registry.describe(this.repo);
  }
}
