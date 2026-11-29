// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type ChatPaneIconName = 'document' | 'browser' | 'pdf' | 'image' | 'media';

/** What a body reports to the pane header once it knows its content. */
export interface ChatPaneBodyMeta {
  name?:         string;
  location?:     string;
  updatedAt?:    string | null;
  icon?:         ChatPaneIconName;
  canOpenInTab?: boolean;
  /** Web pages: the current (credential-free) address, used by Open in tab. */
  address?:      string;
}
