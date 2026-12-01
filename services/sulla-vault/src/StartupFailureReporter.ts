// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { writeSync } from 'node:fs';

import { DesktopAccountKeyMaterialError } from './auth/DesktopAccountKeyMaterialError.js';
import { SafeErrorDetail } from './SafeErrorDetail.js';

/** Stable machine-readable startup failure codes; never derive these from error text. */
export enum StartupFailureCode {
  ConfigInvalid = 'VAULT_START_CONFIG_INVALID',
  DatabaseUnreachable = 'VAULT_START_DB_UNREACHABLE',
  MigrationFailed = 'VAULT_START_MIGRATION_FAILED',
  KeyMaterial = 'VAULT_START_KEY_MATERIAL',
  PortInUse = 'VAULT_START_PORT_IN_USE',
  Uncaught = 'VAULT_START_UNCAUGHT',
}

/** Stable code for a crash after the Vault is listening; distinct from every startup code. */
export const RUNTIME_FATAL_CODE = 'VAULT_RUNTIME_FATAL';

export type StartupFailureStage = 'config' | 'database' | 'migrations' | 'key-material' | 'listen' | 'startup';

export interface StartupFailureReporterOptions {
  /** Injectable ports keep the reporter testable without terminating the test process. */
  writeLine?: (line: string) => void;
  exit?: (code: number) => void;
  details?: SafeErrorDetail;
}

/**
 * Emits exactly one secret-free fatal event to Docker's stdout before exiting non-zero.
 *
 * Until markStarted() is called, fatals are startup failures with a stage-specific code.
 * After it, process-level fatals are runtime crashes: VAULT_RUNTIME_FATAL with the
 * reason, error name and stack frames, so post-listen crashes stay diagnosable.
 */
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
  private readonly details: SafeErrorDetail;
  private started = false;

  constructor(options: StartupFailureReporterOptions = {}) {
    this.writeLine = options.writeLine ?? (line => writeSync(1, `${ line }\n`));
    this.exit = options.exit ?? (code => process.exit(code));
    this.details = options.details ?? new SafeErrorDetail();
  }

  /** The Vault is listening: later process-level fatals are runtime crashes, not startup failures. */
  markStarted(): void {
    this.started = true;
  }

  /** A startup step failed at `stage`. */
  report(error: unknown, stage: StartupFailureStage): void {
    this.emit(() => this.startupEvent(error, stage));
  }

  /** An uncaught exception / unhandled rejection / unrecoverable dependency loss from ProcessGuard. */
  reportFatal(reason: string, error?: unknown): void {
    if (!this.started) {
      this.emit(() => ({ ...this.startupEvent(error, 'startup'), reason }));
      return;
    }
    this.emit(() => ({
      level: 'fatal',
      code: RUNTIME_FATAL_CODE,
      message: 'Vault crashed after startup.',
      reason,
      ...this.details.runtime(error),
      detail: this.details.code(error),
    }));
  }

  private emit(event: () => Record<string, unknown>): void {
    try {
      this.writeLine(JSON.stringify(event()));
    } finally {
      this.exit(1);
    }
  }

  private startupEvent(error: unknown, stage: StartupFailureStage): Record<string, unknown> {
    const code = this.codeFor(error, stage);
    return {
      level: 'fatal',
      code,
      message: StartupFailureReporter.messages[code],
      stage,
      detail: this.detailFor(error, stage),
    };
  }

  /** Config errors are authored strings naming variables; every other stage gets only machine codes. */
  private detailFor(error: unknown, stage: StartupFailureStage): Record<string, unknown> {
    if (stage === 'config') {
      const message = this.details.redactedMessage(error);
      return message === undefined ? {} : { message };
    }
    return { ...this.details.code(error) };
  }

  private codeFor(error: unknown, stage: StartupFailureStage): StartupFailureCode {
    switch (stage) {
      case 'config': return StartupFailureCode.ConfigInvalid;
      case 'database': return error instanceof DesktopAccountKeyMaterialError
        ? StartupFailureCode.KeyMaterial
        : StartupFailureCode.DatabaseUnreachable;
      case 'migrations': return StartupFailureCode.MigrationFailed;
      case 'key-material': return StartupFailureCode.KeyMaterial;
      case 'listen': return this.details.code(error).code === 'EADDRINUSE'
        ? StartupFailureCode.PortInUse
        : StartupFailureCode.Uncaught;
      case 'startup': return StartupFailureCode.Uncaught;
    }
  }
}
