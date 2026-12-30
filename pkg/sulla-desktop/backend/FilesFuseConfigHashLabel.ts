// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Reads the migrated legacy Docker label while writing only the Praxeic key. */
export class FilesFuseConfigHashLabel {
  static readonly KEY = 'com.praxeic.sulla.files-fuse-config-hash';
  static readonly LEGACY_KEY = 'com.merchantprotocol.sulla.files-fuse-config-hash';

  /** A nested `with` leaves the template output empty when neither label exists. */
  static inspectFormat(withStatus: boolean): string {
    const status = withStatus ? '{{.State.Status}} ' : '';

    return `${ status }{{with index .Config.Labels "${ this.KEY }"}}{{.}}{{else}}{{with index .Config.Labels "${ this.LEGACY_KEY }"}}{{.}}{{end}}{{end}}`;
  }

  static parse(output: string): { status: string; hash: string } {
    const normalized = output.replace(/<no value>/g, '').trim();

    if (!normalized) return { status: '', hash: '' };

    const [first = '', ...remaining] = normalized.split(/\s+/);

    if (remaining.length) return { status: first, hash: remaining.join(' ') };

    const isDockerState = /^(created|dead|exited|paused|removing|restarting|running)$/i.test(first);

    return isDockerState ? { status: first, hash: '' } : { status: '', hash: first };
  }

  static labelsFor(hash: string): Record<string, string> {
    return { [this.KEY]: hash };
  }
}
