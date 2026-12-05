// SPDX-License-Identifier: GPL-2.0-or-later
/** Type surface for the JavaScript Chat Drawer app used by TypeScript integration tests. */
export declare class DrawerApp {
  static readonly DEFAULT_TAB: string;

  constructor(client: unknown, doc: Document, time?: unknown);

  start(): void;
  dispose(): void;
}
