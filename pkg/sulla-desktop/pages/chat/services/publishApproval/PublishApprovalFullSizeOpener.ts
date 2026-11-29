// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { FilesNavigationPayload } from '@pkg/composables/useBrowserTabs';

export interface PublishFullSizeTarget { fileId: string; versionId: string; path: string; title: string }

/** Opens the exact draft version full size. The chat artifact pane plugs in here once it lands. */
export interface PublishApprovalFullSizeOpener {
  open(target: PublishFullSizeTarget): Promise<void>;
}

export type PublishWorkspaceTabOpener = (request: { mode: 'files'; title: string; filesNavigation: FilesNavigationPayload }) => Promise<void> | void;

/** Fallback until the chat artifact pane exists: a Files tab pinned to the draft version. Never Decide. */
export class TabPublishApprovalFullSizeOpener implements PublishApprovalFullSizeOpener {
  constructor(private readonly openTab: PublishWorkspaceTabOpener) {}

  async open(target: PublishFullSizeTarget): Promise<void> {
    await this.openTab({
      mode: 'files',
      title: target.title,
      filesNavigation: { fileId: target.fileId, versionId: target.versionId, path: target.path, section: 'detail', openKind: 'file' },
    });
  }
}
