// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** One registered tool, as emitted by scripts/gen-tool-placements.mjs. */
export interface ToolCatalogIndexEntry {
  /** Manifest category; the category Desktop verifies capabilities against. */
  readonly category:    string;
  /** Manifest name; the tool instance name Desktop verifies capabilities against. */
  readonly name:        string;
  /** Key Desktop's ToolRegistry registers the tool under (`<category>_<name>` for later colliding names). */
  readonly registryKey: string;
  /** tools/ folder whose manifests.ts declares the tool; workflows and CLIs often use it as a prefix. */
  readonly folder:      string;
}
