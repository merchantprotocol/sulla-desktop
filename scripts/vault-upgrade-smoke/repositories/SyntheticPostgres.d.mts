// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SullaToolRuntime } from '../runtime.mjs';

export declare const POSTGRES_IMAGE: string;

export declare class SyntheticPostgres {
  readonly runtime: SullaToolRuntime;
  readonly name: string;
  readonly sqlDir: string;
  readonly envFilePath: string;
  readonly password: string;
  readonly url: string;
  constructor(runtime: SullaToolRuntime, name: string, workdir: string);
  start(): Promise<void>;
  query(sql: string): string;
  itemRows(): string[];
  rewriteKeyRow(): void;
  keyRow(): string[];
}
