// SPDX-License-Identifier: GPL-2.0-or-later
import type { AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

/** Orders current revision tokens while remaining compatible with version-only peers. */
export class AgentStateSnapshotRevisionOrder {
  static compare(left: AgentStateSnapshot, right: AgentStateSnapshot): number {
    const leftRevision = this.revision(left);
    const rightRevision = this.revision(right);
    if (leftRevision.sourceGeneration !== rightRevision.sourceGeneration) {
      return leftRevision.sourceGeneration < rightRevision.sourceGeneration ? -1 : 1;
    }
    if (leftRevision.sequence === rightRevision.sequence) return 0;
    return leftRevision.sequence < rightRevision.sequence ? -1 : 1;
  }

  static key(snapshot: AgentStateSnapshot): string {
    const revision = this.revision(snapshot);
    return `${ revision.sourceGeneration }:${ revision.sequence }`;
  }

  static sourceGeneration(snapshot: AgentStateSnapshot): number { return this.revision(snapshot).sourceGeneration; }

  private static revision(snapshot: AgentStateSnapshot): { sourceGeneration: number; sequence: number } {
    const revision = snapshot.revision;
    if (revision && Number.isSafeInteger(revision.sourceGeneration) && Number.isSafeInteger(revision.sequence)) {
      return revision;
    }
    return { sourceGeneration: snapshot.version, sequence: 0 };
  }
}
