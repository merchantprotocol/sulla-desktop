// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MacLink } from './MacLinkContract';
import type { LinkUpgradeEndpoint } from './link/LinkRoute';
import { LoopbackMacLink } from './LoopbackMacLink';

/** Process-wide access point. Epic A swaps the stub for the real link at startup. */
export class MacLinkRegistry {
  private static current: MacLink | undefined;
  private static upgradeEndpoint: LinkUpgradeEndpoint | undefined;

  static instance(): MacLink {
    if (!MacLinkRegistry.current) MacLinkRegistry.current = new LoopbackMacLink('local');
    return MacLinkRegistry.current;
  }

  static install(link: MacLink): void {
    MacLinkRegistry.current = link;
  }

  /** Internal main-process seam used by RemoteAccessServer's existing listener. */
  static installUpgradeEndpoint(endpoint: LinkUpgradeEndpoint | undefined): void {
    MacLinkRegistry.upgradeEndpoint = endpoint;
  }

  static linkUpgradeEndpoint(): LinkUpgradeEndpoint | undefined {
    return MacLinkRegistry.upgradeEndpoint;
  }
}
