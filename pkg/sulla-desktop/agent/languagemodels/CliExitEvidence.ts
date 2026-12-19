// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * What a failed provider CLI process left behind when it exited: its exit
 * code, signal and the last few stderr lines. Attached to the run's
 * [ModelCliError] line so an exit like "process_exit reason=unknown" carries
 * its real cause (for example Claude Code refusing to run as root).
 *
 * The stderr tail is bounded and secret-shaped values are masked before it
 * can reach a log line.
 */
export class CliExitEvidence {
  static readonly MAX_LINES = 3;
  static readonly MAX_CHARS = 300;

  private static readonly SECRET_PATTERNS: readonly RegExp[] = [
    /\bsk-[A-Za-z0-9_-]{8,}/g,
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    /\b([A-Z][A-Z0-9_]*(?:TOKEN|KEY|SECRET|PASSWORD|AUTH)[A-Z0-9_]*)=("[^"]*"|'[^']*'|\S+)/g,
    /\b[A-Za-z0-9+/_-]{40,}={0,2}/g,
  ];

  private constructor(
    readonly exitCode: number | undefined,
    readonly signal: string | undefined,
    readonly stderrTail: string | undefined,
  ) {}

  static from(code: number | null | undefined, signal: string | null | undefined, stderr: string | undefined): CliExitEvidence {
    const exitCode = typeof code === 'number' && Number.isInteger(code) ? code : undefined;
    const safeSignal = typeof signal === 'string' && /^SIG[A-Z0-9]{1,12}$/.test(signal) ? signal : undefined;

    return new CliExitEvidence(exitCode, safeSignal, CliExitEvidence.tail(stderr));
  }

  /** Fields for the diagnostic record; empty values are left out. */
  fields(): { exitCode?: number; signal?: string; stderrTail?: string } {
    return {
      ...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
      ...(this.signal ? { signal: this.signal } : {}),
      ...(this.stderrTail ? { stderrTail: this.stderrTail } : {}),
    };
  }

  private static tail(stderr: string | undefined): string | undefined {
    if (typeof stderr !== 'string' || !stderr.trim()) return undefined;
    const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean).slice(-CliExitEvidence.MAX_LINES);
    let text = lines.join(' | ');
    for (const pattern of CliExitEvidence.SECRET_PATTERNS) {
      text = text.replace(pattern, (match, name?: string) => (typeof name === 'string' && /^[A-Z]/.test(name) && match.includes('=') ? `${ name }=***` : '***'));
    }
    if (text.length > CliExitEvidence.MAX_CHARS) text = `…${ text.slice(-(CliExitEvidence.MAX_CHARS - 1)) }`;

    return text || undefined;
  }
}
