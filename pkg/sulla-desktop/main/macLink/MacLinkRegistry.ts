// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MacLink } from './MacLinkContract';
import { LoopbackMacLink } from './LoopbackMacLink';

/** Process-wide access point. Epic A swaps the stub for the real link at startup. */
export class MacLinkRegistry {
  private static current: MacLink | undefined;

  static instance(): MacLink {
    if (!MacLinkRegistry.current) MacLinkRegistry.current = new LoopbackMacLink('local');
    return MacLinkRegistry.current;
  }

  static install(link: MacLink): void {
    MacLinkRegistry.current = link;
  }
}
