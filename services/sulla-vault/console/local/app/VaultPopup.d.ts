// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface VaultPopupOptions {
  document: Document;
  fetch(path: string, init: { headers: Headers }): Promise<Response>;
  location: {
    hash: string;
    pathname: string;
    search: string;
    assign(url: string): void;
  };
  history: {
    replaceState(data: unknown, title: string, url?: string): void;
  };
}

export class VaultPopup {
  constructor(options: VaultPopupOptions);
  attach(): void;
  start(): Promise<void>;
}
