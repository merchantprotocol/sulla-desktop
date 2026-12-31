// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

/** The identity fields the alarm sees for one agent (a window row or a stored incident). */
export interface RunawayAgentIdentity {
  agentId:  string | null;
  jobId:    string | null;
  threadId: string | null;
}

/**
 * Agents the per-agent runaway alarm never flags, cards or stops.
 *
 * Subconscious domain memory writers wake on every human message, usually find
 * nothing to save and go back to sleep, so 20+ empty turns an hour is their
 * normal rhythm (Jonathon, 2026-12-31: "stop sending me these. just let the
 * writer do its thing"). A writer is recognised only by its full subconscious
 * identity: agent id `subconscious:memory-writer-<domain>` (the subconscious
 * graph's own channel namespace), no job, and its own
 * `memory-writer:<domain>:<epoch>` thread. A delegated or chat agent whose name
 * merely contains "memory-writer" is still alarmed.
 */
export class RunawayAlarmExemptionPolicy {
  static readonly WRITER_AGENT = /^subconscious:memory-writer-([a-z][a-z0-9_-]*)$/;

  isExempt(agent: RunawayAgentIdentity): boolean {
    if (agent.jobId) return false;
    const match = RunawayAlarmExemptionPolicy.WRITER_AGENT.exec(agent.agentId ?? '');
    if (!match) return false;
    return (agent.threadId ?? '').startsWith(`memory-writer:${ match[1] }:`);
  }
}
