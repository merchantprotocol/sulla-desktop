// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceLayout } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceLayout';
import type { WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

import type { HarnessClock } from './SampleStats';

/** State that a clone or an install would change. Equal before/after a join = no clone, no install. */
export interface WorkspaceStateFingerprint {
  installMarker:    string;
  mainHead:         string;
  /** inode of main/.git: a re-clone replaces it. (Object counts are not used: attach fetches from the mirror.) */
  gitDir:           string;
  /** inode + mtime of the main checkout's node_modules: an install replaces or rewrites it. */
  nodeModules:      string;
  /** A clone in progress lives in main.tmp/. */
  cloneInProgress:  boolean;
}

export interface ProcessEvidence {
  samples:   number;
  /** Commands seen inside the workspace container that clone or install. */
  offenders: string[];
}

const CLONE_OR_INSTALL = [
  /\bgit\b(?:\s+-\S+(?:\s+\S+)?)*\s+clone\b/,
  /\b(?:yarn|yarnpkg)(?:\.js)?\s*$/,
  /\b(?:yarn|yarnpkg|npm|pnpm|corepack)(?:\.c?js)?\b.*\s(?:install|ci|add|i)\b/,
];

/**
 * Evidence that a join did not clone or install, from two independent
 * sources: a state fingerprint (definitive: install marker, main HEAD, main/.git inode,
 * node_modules inode, main.tmp) and a process watch of the workspace
 * container during the join (`docker top`, so other agents' clones on the
 * same VM cannot cause false positives; very short processes can be missed,
 * which is why the fingerprint is the primary evidence).
 */
export class JoinEvidenceProbe {
  constructor(private readonly guest: WorkspaceGuestCommands, private readonly clock: HarnessClock, private readonly sampleMs = 150) {}

  async fingerprint(layout: SharedWorkspaceLayout): Promise<WorkspaceStateFingerprint> {
    const out = await this.guest.run(['sh', '-c', [
      'main="$1"; marker="$2"; tmp="$3"',
      'printf "%s\\n" "$(cat "$marker" 2>/dev/null || echo none)"',
      'printf "%s\\n" "$(git -C "$main" rev-parse HEAD 2>/dev/null || echo none)"',
      'printf "%s\\n" "$(stat -c %i "$main/.git" 2>/dev/null || echo none)"',
      'printf "%s\\n" "$(stat -c "%i %Y" "$main/node_modules" 2>/dev/null || echo none)"',
      '[ -e "$tmp" ] && echo yes || echo no',
    ].join('\n'), 'sulla-acceptance-fingerprint', layout.checkoutPath, layout.installMarker, `${ layout.root }/main.tmp`]);
    const [installMarker, mainHead, gitDir, nodeModules, tmp] = out.split('\n');
    return { installMarker, mainHead, gitDir, nodeModules, cloneInProgress: tmp === 'yes' };
  }

  differences(before: WorkspaceStateFingerprint, after: WorkspaceStateFingerprint): string[] {
    const changed: string[] = [];
    for (const key of Object.keys(before) as (keyof WorkspaceStateFingerprint)[]) {
      if (before[key] !== after[key]) changed.push(`${ key }: ${ String(before[key]) } -> ${ String(after[key]) }`);
    }
    if (after.cloneInProgress) changed.push('main.tmp/ exists (a clone ran)');
    return [...new Set(changed)];
  }

  /** Samples the workspace container's processes until `stop()`; resolves with every clone/install command seen. */
  watch(containerName: string): { stop: () => Promise<ProcessEvidence> } {
    let running = true;
    let samples = 0;
    const offenders = new Set<string>();
    const loop = (async() => {
      while (running) {
        const out = await this.guest.run(['docker', 'top', containerName, '-eo', 'args'], undefined, 5_000).catch(() => '');
        samples++;
        for (const line of out.split('\n').slice(1)) {
          const command = line.trim();
          if (command && CLONE_OR_INSTALL.some(pattern => pattern.test(command))) offenders.add(command.slice(0, 200));
        }
        if (running) await this.clock.pause(this.sampleMs);
      }
    })();
    return {
      stop: async() => {
        running = false;
        await loop;
        return { samples, offenders: [...offenders] };
      },
    };
  }
}
