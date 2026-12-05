// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface PopupLoginItem {
  id: string;
  type?: string;
  name?: string;
  username?: string;
  uris?: ({ uri?: string } | null)[];
  [key: string]: unknown;
}

export interface PopupLoginGroups {
  site: PopupLoginItem[];
  others: PopupLoginItem[];
}

export class PopupLoginIndex {
  constructor(items: unknown, targetOrigin?: string);
  readonly siteHost: string;
  groups(query?: string): PopupLoginGroups;
}
