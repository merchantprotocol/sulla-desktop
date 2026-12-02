// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface PopupLoginItem {
  id: string;
  type?: string;
  name?: string;
  username?: string;
  uris?: Array<{ uri?: string | null } | null>;
}

export class PopupLoginIndex {
  constructor(items?: readonly PopupLoginItem[] | null, targetOrigin?: string);
  readonly siteHost: string;
  groups(query?: string): { site: PopupLoginItem[]; others: PopupLoginItem[] };
  label(item: PopupLoginItem): string;
  matchesSite(item: PopupLoginItem): boolean;
  searchText(item: PopupLoginItem): string;
  hosts(item: PopupLoginItem): string[];
  webOrigin(value: unknown): string;
  origin(uri?: string | null): string | null;
  host(uri?: string | null): string;
}
