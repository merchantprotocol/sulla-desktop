// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export declare class LoadContainerRuntime {
  constructor(
    prefix: string,
    runTool?: (name: string, input: Record<string, unknown>) => string,
    anchor?: string,
    runDocker?: (args: string[]) => string,
  );
  readonly prefix: string;
  readonly anchor: string;
  tool(name: string, input: Record<string, unknown>): unknown;
  options(args: string[]): string;
  ensureImage(image: string): Promise<void>;
  hasImage(image: string): boolean;
  assertNoImageCollision(image: string): void;
  buildImage(path: string, image: string): void;
  ensurePostgresImage(): void;
  networkArgs(): string[];
  startAnchor(name: string, args: string[], image: string): void;
  startDetached(name: string, args: string[], image: string, command?: string[]): void;
  runOnce(args: string[], image: string, command: string[]): string;
  name(suffix: string): string;
  assertOwnedName(name: string): void;
  containerNames(): Set<string>;
  prefixedContainerNames(): string[];
  containerState(name: string): string[] | null;
  logs(name: string): string;
  inspectHealth(name: string): string;
  stats(name: string): string;
  stop(name: string): void;
  remove(name: string): void;
  cleanupCommandList(image: string): string[];
  assertNoPrefixedResourceCollision(): void;
  cleanupOwnedResources(image: string): { containersRemoved: boolean; networksRemoved: boolean; volumesRemoved: boolean; imageRemoved: boolean };
}
