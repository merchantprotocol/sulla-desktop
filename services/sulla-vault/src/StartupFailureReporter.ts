// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { writeSync } from 'node:fs';

/** Stable machine-readable startup failure codes; never derive these from error text. */
export enum StartupFailureCode {
  ConfigInvalid = 'VAULT_START_CONFIG_INVALID',
  DatabaseUnreachable = 'VAULT_START_DB_UNREACHABLE',
  MigrationFailed = 'VAULT_START_MIGRATION_FAILED',
  KeyMaterial = 'VAULT_START_KEY_MATERIAL',
  PortInUse = 'VAULT_START_PORT_IN_USE',
  Uncaught = 'VAULT_START_UNCAUGHT',
}

export type StartupFailureStage = 'config' | 'database' | 'migrations' | 'key-material' | 'listen' | 'startup';

export interface StartupFailureReporterOptions {
  /** Injectable ports keep the reporter testable without terminating the test process. */
  writeLine?: (line: string) => void;
  exit?: (code: number) => void;
}

/** Emits exactly one secret-free fatal event to Docker's stdout before exiting non-zero. */
export class StartupFailureReporter {
  private static readonly messages: Readonly<Record<StartupFailureCode, string>> = Object.freeze({
    [StartupFailureCode.ConfigInvalid]: 'Vault startup configuration is invalid.',
    [StartupFailureCode.DatabaseUnreachable]: 'Vault startup could not reach its database.',
    [StartupFailureCode.MigrationFailed]: 'Vault database migrations failed.',
    [StartupFailureCode.KeyMaterial]: 'Vault startup key material is missing or invalid.',
    [StartupFailureCode.PortInUse]: 'Vault startup could not bind its configured port.',
    [StartupFailureCode.Uncaught]: 'Vault startup failed unexpectedly.',
  });

  private readonly writeLine: (line: string) => void;
  private readonly exit: (code: number) => void;

  constructor(options: StartupFailureReporterOptions = {}) {
    this.writeLine = options.writeLine ?? (line => writeSync(1, `${ line }\n`));
    this.exit = options.exit ?? (code => process.exit(code));
  }

  report(error: unknown, stage: StartupFailureStage): void {
    const code = this.codeFor(error, stage);
    try {
      this.writeLine(JSON.stringify({
        level: 'fatal',
        code,
        message: StartupFailureReporter.messages[code],
        stage,
      }));
    } finally {
      this.exit(1);
    }
  }

  private codeFor(error: unknown, stage: StartupFailureStage): StartupFailureCode {
    switch (stage) {
      case 'config': return StartupFailureCode.ConfigInvalid;
      case 'database': return StartupFailureCode.DatabaseUnreachable;
      case 'migrations': return StartupFailureCode.MigrationFailed;
      case 'key-material': return StartupFailureCode.KeyMaterial;
      case 'listen': return this.errorCode(error) === 'EADDRINUSE'
        ? StartupFailureCode.PortInUse
        : StartupFailureCode.Uncaught;
      case 'startup': return StartupFailureCode.Uncaught;
    }
  }

  /** The socket error code is used only for classification and is never emitted. */
  private errorCode(error: unknown): string | undefined {
    if (typeof error !== 'object' || error === null) return undefined;
    try {
      const code = (error as { code?: unknown }).code;
      return typeof code === 'string' ? code : undefined;
    } catch {
      return undefined;
    }
  }
}
