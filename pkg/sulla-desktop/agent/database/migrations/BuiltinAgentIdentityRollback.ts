// SPDX-License-Identifier: GPL-2.0-or-later

import os from 'node:os';

import { BuiltinAgentHasher, getBuiltinAgentSpecs, readGitIdentity, renderBuiltinAgent } from '../../builtinAgents';

import type { AgentDefinition } from '../models/AgentDefinitionModel';

export type BuiltinAgentIdentityState = {
  id: string;
  slug: string;
  name: string;
  is_builtin: boolean;
  can_call: string[];
  builtin_hash: string | null;
};

/** Hash/state checks shared by 0174's migration and rollback paths. */
export class BuiltinAgentIdentityRollback {
  static definitionState(row: AgentDefinition): BuiltinAgentIdentityState {
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      is_builtin: row.is_builtin,
      can_call: [...row.can_call],
      builtin_hash: row.builtin_hash,
    };
  }

  static sameDefinitionState(left: BuiltinAgentIdentityState, right: BuiltinAgentIdentityState): boolean {
    return left.id === right.id && left.slug === right.slug && left.name === right.name &&
      left.is_builtin === right.is_builtin && left.builtin_hash === right.builtin_hash &&
      JSON.stringify(left.can_call) === JSON.stringify(right.can_call);
  }

  /** Accept only an untouched, current-catalog refresh on the exact row 0174 moved. */
  static isCurrentShippedRefresh(row: AgentDefinition, originalId: string, expectedSlug: string): boolean {
    if (row.id !== originalId || row.slug !== expectedSlug || !row.is_builtin ||
      (row.use_case_file_id && row.use_case_version_id)) return false;
    const spec = getBuiltinAgentSpecs().find(candidate => candidate.slug === expectedSlug);
    if (!spec) return false;
    const contentHash = BuiltinAgentHasher.hashManagedContent(renderBuiltinAgent(spec, os.homedir(), readGitIdentity()));
    return row.builtin_hash === contentHash && BuiltinAgentHasher.hashManagedContent(row) === contentHash;
  }

  /** Keep a startup-refreshed row refreshable by the old bundle after its identity is restored. */
  static hashUnderPreviousIdentity(row: AgentDefinition, previous: Pick<BuiltinAgentIdentityState, 'name' | 'can_call'>): string {
    return BuiltinAgentHasher.hashManagedContent({ ...row, name: previous.name, can_call: previous.can_call });
  }
}
