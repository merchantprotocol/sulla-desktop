// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface AgentJobTerminalError {
  errorClass: string;
  output: string;
}

export class AgentJobTerminalErrorFormatter {
  static readonly MAX_ERROR_CLASS_LENGTH = 80;

  describe(error: unknown): AgentJobTerminalError {
    const value = error as { name?: unknown; message?: unknown } | null;
    const suppliedName = value && typeof value.name === 'string' ? value.name.trim() : '';
    const errorClass = (suppliedName || (error instanceof Error ? 'Error' : typeof error))
      .slice(0, AgentJobTerminalErrorFormatter.MAX_ERROR_CLASS_LENGTH);
    const message = error instanceof Error
      ? error.message
      : value && typeof value.message === 'string' ? value.message : String(error);

    return { errorClass, output: `${ errorClass }: ${ message }` };
  }
}
