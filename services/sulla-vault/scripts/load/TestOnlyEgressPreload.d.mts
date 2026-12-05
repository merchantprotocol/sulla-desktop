// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare class TestOnlyEgressPreload {
  constructor(
    environment?: Record<string, string | undefined>,
    nodeRuntime?: { version: string },
    readText?: (path: string) => Promise<string>,
    registerLoader?: (specifier: string, parentUrl: string) => void,
    writeOutput?: (line: string) => unknown,
  );
  install(): Promise<void>;
  readMemoryLimitBytes(): Promise<number>;
}
