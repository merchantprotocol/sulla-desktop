// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare class SullaToolRuntime {
  readonly name: string;
  readonly anchor: string;
  tool(name: string, input: Record<string, unknown>): string;
  options(args: string[]): string;
  pull(image: string): void;
  hasImage(image: string): boolean;
  ensureImage(image: string): void;
  startAnchor(name: string, args: string[], image: string): void;
  networkArgs(): string[];
  runDetached(name: string, args: string[], image: string): void;
  runOnce(args: string[], image: string, command: string[]): string;
  vaultHostPort(): number;
  stop(name: string): void;
  remove(name: string): void;
  logs(name: string): string;
}
