// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Main-process bridge for invalidating the first-run AI connection status cache. */
export class FirstRunAiConnectionStatusRegistry {
  private cache: { invalidate(): void } | null = null;

  register(cache: { invalidate(): void }): void {
    this.cache = cache;
  }

  invalidate(): void {
    this.cache?.invalidate();
  }
}

export const firstRunAiConnectionStatusRegistry = new FirstRunAiConnectionStatusRegistry();
