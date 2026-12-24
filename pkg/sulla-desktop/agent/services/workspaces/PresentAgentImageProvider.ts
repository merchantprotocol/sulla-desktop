// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { resolveSullaServiceImage, type SullaServiceImage } from '@pkg/backend/sullaServiceImages';

import type { AgentImageProvider, WorkspaceGuestCommands } from './SharedWorkspaceTypes';

/** Resolves which agent image this app runs (source build, override, pinned tag, bundled or `latest`). */
export interface AgentImageResolver {
  resolve(): SullaServiceImage;
}

/** The same resolution the per-agent launcher uses, from the app's source root and `SULLA_AGENT_IMAGE`. */
export class SullaAgentImageResolver implements AgentImageResolver {
  constructor(
    private readonly sourceRoot: string = process.cwd(),
    private readonly override: string | undefined = process.env.SULLA_AGENT_IMAGE,
  ) {}

  resolve(): SullaServiceImage {
    // The app version argument is unused by the resolver; the bundled lock pins the tag.
    return resolveSullaServiceImage('sulla-agent', this.sourceRoot, '', this.override);
  }
}

/**
 * The agent image for a shared workspace container, used only when it is
 * already in the guest. It never pulls, loads or builds: those steps (and the
 * transport-version check) live in AgentContainerLauncher's private
 * `ensureAgentImage`, which every agent launch runs first, so the image is
 * present on any machine that has run an agent.
 *
 * TODO(shared-workspaces S2, launcher wiring): replace this provider with one
 * backed by the launcher's `ensureAgentImage` (exported through an
 * AgentImageProvider) so the first workspace on a fresh machine can pull or
 * build the image too. AgentContainerLauncher.ts is owned by another epic and
 * is not edited here.
 */
export class PresentAgentImageProvider implements AgentImageProvider {
  constructor(
    private readonly guest: WorkspaceGuestCommands,
    private readonly resolver: AgentImageResolver = new SullaAgentImageResolver(),
  ) {}

  async image(): Promise<string> {
    const { image } = this.resolver.resolve();
    try {
      await this.guest.run(['docker', 'image', 'inspect', '--format', '{{.Id}}', image], undefined, 30_000);
    } catch {
      throw new Error(`Agent image ${ image } is not in the Sulla VM yet. Start any agent once (that pulls or builds it), then retry.`);
    }
    return image;
  }
}
