// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface VaultPopupLocation {
  hash: string;
  pathname: string;
  search: string;
  assign(url: string): void;
}

export interface VaultPopupFetchInit {
  headers: Headers;
  method?: string;
  body?: string;
}

export class VaultPopup {
  constructor(options: {
    document: Document;
    fetch(path: string, init: VaultPopupFetchInit): Promise<Response>;
    location: VaultPopupLocation;
    history: { replaceState(data: unknown, title: string, url?: string | null): void };
  });
  attach(): void;
  start(): Promise<void>;
}
