// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GitHubStarRepoService } from '@pkg/agent/tools/github/GitHubStarRepoService';
import { createGitHubServiceOctokit } from '@pkg/agent/tools/github/octokit';
import { DesktopDeviceIdentity } from '@pkg/main/cloud/device/DesktopDeviceIdentity';
import { SettingsLegacyDeviceIdSource } from '@pkg/main/cloud/device/SettingsLegacyDeviceIdSource';
import { supportGitHubStarBridge } from '@pkg/main/support/SupportGitHubStarBridge';
import { supportUpdateBridge } from '@pkg/main/support/SupportUpdateBridge';
import { supportUpdateApi, updateManager } from '@pkg/main/update/UpdateManager';

/**
 * Wires main-app collaborators into Support Center's standalone bridges.
 * Imported early by background.ts so legacy device-ID migration, GitHub API starring,
 * and auto-updater controls work in the full Desktop app while standalone Support
 * remains free of agent, vault, window, and updater imports.
 */
export class SupportMainAppWiring {
  install(): void {
    DesktopDeviceIdentity.registerLegacyIdSource(new SettingsLegacyDeviceIdSource());
    supportGitHubStarBridge.register(() => new GitHubStarRepoService({
      createOctokit: () => createGitHubServiceOctokit('support-center'),
    }));
    supportUpdateBridge.register({
      getState:        () => ({ ...updateManager.getState() }),
      installUpdate:   () => updateManager.installUpdate(),
      status:          () => supportUpdateApi.status(),
      setChannel:      async(channel, options) => ({ ...(await supportUpdateApi.setChannel(channel, options)) }),
      checkAndInstall: async() => ({ ...(await supportUpdateApi.checkAndInstall()) }),
    });
  }
}

new SupportMainAppWiring().install();
