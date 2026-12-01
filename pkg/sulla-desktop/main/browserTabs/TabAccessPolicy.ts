// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { TabCaller } from './TabCaller';

export interface TabAccessSubject {
  origin: 'user' | 'agent';
  owner?: { kind: 'graph'; sessionId: string };
}

/** Central policy for agent access to tabs held by the main-process registry. */
export class TabAccessPolicy {
  static readonly refusalMessage = 'Browser tab is not available to this caller.';

  canAccess(subject: TabAccessSubject | undefined, caller: TabCaller | undefined, openerKeys: ReadonlySet<string>): boolean {
    if (!subject || !caller || subject.origin === 'user') return false;

    if (subject.owner) {
      return caller.owner?.kind === subject.owner.kind && caller.owner.sessionId === subject.owner.sessionId;
    }

    // Unowned agent tabs are private to the thread/call that created them.
    // A caller without a stable thread identity gets a fresh key per invocation.
    return openerKeys.has(caller.key);
  }

  assertCanAccess(subject: TabAccessSubject | undefined, caller: TabCaller | undefined, openerKeys: ReadonlySet<string>): void {
    if (!this.canAccess(subject, caller, openerKeys)) {
      throw new Error(TabAccessPolicy.refusalMessage);
    }
  }
}
