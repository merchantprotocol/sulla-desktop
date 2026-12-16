// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export type RuntimeDraftExportResult = 'exported' | 'unchanged' | 'failed';

interface SummaryLogger {
  info(message: string): void;
}

const MAX_REASON_LENGTH = 120;
const MAX_LISTED_FAILURES = 5;

/**
 * Tallies runtime draft exports for one Use Cases scan and logs one summary line per scan, only when
 * the counts or slug sets differ from the last line logged. Repeated identical scans stay silent.
 */
export class RuntimeDraftExportSummary {
  private readonly current = new Map<string, { result: RuntimeDraftExportResult; reason?: string }>();
  private lastLogged = '';

  constructor(private readonly logger: SummaryLogger) {}

  record(slug: string, result: RuntimeDraftExportResult, reason?: string): void {
    this.current.set(slug, { result, reason });
  }

  /** Close the scan: log its summary if anything was exported/checked and it changed since the last line. */
  endScan(): void {
    if (!this.current.size) return;
    const slugs = (result: RuntimeDraftExportResult) => [...this.current].filter(([, entry]) => entry.result === result).map(([slug]) => slug).sort();
    const [exported, unchanged, failed] = (['exported', 'unchanged', 'failed'] as const).map(slugs);
    const signature = JSON.stringify([exported, unchanged, failed]);
    const failures = failed.slice(0, MAX_LISTED_FAILURES).map(slug => `${ slug }: ${ this.shortReason(this.current.get(slug)?.reason) }`);
    if (failed.length > MAX_LISTED_FAILURES) failures.push(`${ failed.length - MAX_LISTED_FAILURES } more`);
    this.current.clear();
    if (signature === this.lastLogged) return;
    this.lastLogged = signature;
    this.logger.info(`[UseCases] runtime draft export: exported ${ exported.length }, unchanged ${ unchanged.length }, `
      + `failed ${ failed.length }${ failed.length ? ` (${ failures.join('; ') })` : '' }`);
  }

  private shortReason(reason: string | undefined): string {
    const line = (reason ?? 'unknown error').split(/\r?\n/, 1)[0].replace(/\s+/g, ' ').trim();
    return line.length <= MAX_REASON_LENGTH ? line : `${ line.slice(0, MAX_REASON_LENGTH - 1) }…`;
  }
}
