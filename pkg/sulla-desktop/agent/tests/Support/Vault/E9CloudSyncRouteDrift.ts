// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Cloud-sync routes added on purpose after the E9 envelope freeze (ded3a70c, #2429). The legacy copy
// predates them; every legacy route must still be registered, in order, and answer exactly as before.

export class E9CloudSyncRouteDrift {
  /** 2235150c (#2585): remote long-poll, mounted right after pull. */
  private static readonly addedAfter: ReadonlyArray<readonly [after: string, added: string]> = [
    ['/v1/desktop/cloud-sync/pull', '/v1/desktop/cloud-sync/wait'],
  ];

  static get addedPaths(): string[] {
    return E9CloudSyncRouteDrift.addedAfter.map(([, added]) => added);
  }

  /** The current app's route list, derived from the legacy list. */
  static currentPaths(legacyPaths: string[]): string[] {
    const paths = [...legacyPaths];
    for (const [after, added] of E9CloudSyncRouteDrift.addedAfter) {
      const index = paths.indexOf(after);
      if (index < 0) throw new Error(`legacy cloud-sync routes no longer include ${ after }`);
      if (paths.includes(added)) throw new Error(`legacy cloud-sync routes already include ${ added }`);
      paths.splice(index + 1, 0, added);
    }
    return paths;
  }
}
