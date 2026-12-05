// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { LoadContainerRuntime } from './LoadContainerRuntime.mjs';

export class SyntheticPostgres {
  constructor(runtime: LoadContainerRuntime, name: string, workdir: string);
  readonly name: string;
  readonly url: string;
  start(): Promise<void>;
  query(sql: string): string;
}
