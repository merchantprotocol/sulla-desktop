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
 * The agent image, used only when it is already in the guest, with no
 * `com.sulla.agent.shared-workspace` label requirement. It never pulls, loads
 * or builds: AgentContainerLauncher's `ensureAgentImage` does that on every
 * agent launch, so the image is present on any machine that has run an agent.
 *
 * Only the workspace tools (reset_workspace, run_branch_tests) may fall back
 * to it, through FallbackAgentImageProvider: they run git and test commands in
 * the workspace container and never host a session's `sulla` CLI. Session
 * launches (S2-c) must keep requiring the label (EnsuredAgentImageProvider).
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
