// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import Logging from '@pkg/utils/logging';

export interface DesktopTabAuditEntry {
  action:   'list' | 'focus' | 'restore' | 'close' | 'read';
  callerId: string;
  tabId?:   string;
  reason?:  string;
  outcome:  string;
  detail?:  Record<string, unknown>;
}

export interface DesktopTabAuditSink {
  write(line: string, entry: DesktopTabAuditEntry): void;
}

export class SullaLogDesktopTabAuditSink implements DesktopTabAuditSink {
  write(line: string, entry: DesktopTabAuditEntry): void {
    Logging.sulla.info(line, entry);
  }
}

/** Logs every focus, restore, close and read with the caller and reason. Never logs page content. */
export class DesktopTabAuditLog {
  constructor(private readonly sink: DesktopTabAuditSink = new SullaLogDesktopTabAuditSink()) {}

  record(entry: DesktopTabAuditEntry): void {
    this.sink.write(`[DesktopTabs] ${ entry.action } ${ entry.outcome } caller=${ entry.callerId }${ entry.tabId ? ` tab=${ entry.tabId }` : '' }${ entry.reason ? ` reason=${ JSON.stringify(entry.reason) }` : '' }`, entry);
  }
}
