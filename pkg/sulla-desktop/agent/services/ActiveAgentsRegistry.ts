// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// ActiveAgentsRegistry.ts
// Redis-backed registry of all active agents and the channels they run on.
// Every agent registers itself when it starts and deregisters when it stops.
// The human is also tracked here (via HumanPresenceTracker).
// Any agent can read this registry to know who's running where.

import { redisClient } from '../database/RedisClient';
import { HeartbeatThreadIdentity } from './HeartbeatThreadIdentity';

// ============================================================================
// TYPES
// ============================================================================

export interface ActiveAgent {
  agentId:      string;
  name:         string;
  role:         string;
  channel:      string;
  type:         'heartbeat' | 'frontend' | 'agent' | 'human';
  status:       'running' | 'idle' | 'offline';
  startedAt:    number;
  lastActiveAt: number;
  description:  string;
  statusNote?:  string;
}

// ============================================================================
// REDIS KEY
// ============================================================================

const REGISTRY_HASH = 'sulla:active_agents';

// ============================================================================
// SERVICE
// ============================================================================

let registryInstance: ActiveAgentsRegistry | null = null;

export function getActiveAgentsRegistry(): ActiveAgentsRegistry {
  if (!registryInstance) {
    registryInstance = new ActiveAgentsRegistry();
  }
  return registryInstance;
}

export class ActiveAgentsRegistry {
  constructor(private readonly heartbeatThreadIdentity = new HeartbeatThreadIdentity()) {}

  private normalizeStatusNote(note: string): string {
    return String(note || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240);
  }

  async register(agent: ActiveAgent): Promise<void> {
    await redisClient.hset(REGISTRY_HASH, agent.agentId, JSON.stringify(agent));
  }

  async deregister(agentId: string): Promise<void> {
    const client = redisClient.getClient();
    await client.hdel(REGISTRY_HASH, agentId);
  }

  async updateStatus(agentId: string, status: ActiveAgent['status']): Promise<void> {
    const existing = await this.getAgent(agentId);
    if (!existing) return;
    existing.status = status;
    existing.lastActiveAt = Date.now();
    await redisClient.hset(REGISTRY_HASH, agentId, JSON.stringify(existing));
  }

  async heartbeat(agentId: string): Promise<void> {
    const existing = await this.getAgent(agentId);
    if (!existing) return;
    existing.lastActiveAt = Date.now();
    await redisClient.hset(REGISTRY_HASH, agentId, JSON.stringify(existing));
  }

  async updateStatusNote(agentId: string, statusNote: string): Promise<void> {
    const existing = await this.getAgent(agentId);
    if (!existing) return;

    const normalized = this.normalizeStatusNote(statusNote);
    if (!normalized) return;

    existing.statusNote = normalized;
    existing.lastActiveAt = Date.now();
    await redisClient.hset(REGISTRY_HASH, agentId, JSON.stringify(existing));
  }

  async updateStatusNoteByChannel(channel: string, statusNote: string): Promise<void> {
    const agent = await this.getAgentOnChannel(channel);
    if (!agent) return;
    await this.updateStatusNote(agent.agentId, statusNote);
  }

  async getAgent(agentId: string): Promise<ActiveAgent | null> {
    const raw = await redisClient.hget(REGISTRY_HASH, agentId);
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async getAllAgents(): Promise<ActiveAgent[]> {
    const raw = await redisClient.hgetall(REGISTRY_HASH);
    if (!raw) return [];
    const agents: ActiveAgent[] = [];
    for (const value of Object.values(raw)) {
      try {
        agents.push(JSON.parse(value));
      } catch {
        // skip malformed
      }
    }
    return agents;
  }

  async getChannelForAgent(agentId: string): Promise<string | null> {
    const agent = await this.getAgent(agentId);
    return agent?.channel || null;
  }

  async getAgentOnChannel(channel: string): Promise<ActiveAgent | null> {
    const agents = await this.getAllAgents();
    return agents.find(a => a.channel === channel) || null;
  }

  // ------------------------------------------------------------------
  // CONTEXT BUILDER — produces the environmental context block
  // ------------------------------------------------------------------

  async buildContextBlock(): Promise<string> {
    const agents = await this.getAllAgents();

    if (agents.length === 0) {
      return `## Active Agents & Channels\nNo agents currently registered.`;
    }

    // Also pull human presence summary
    let humanLine = '';
    try {
      const { getHumanHeartbeatBridge } = await import('./HumanHeartbeatBridge');
      const bridge = getHumanHeartbeatBridge();
      humanLine = await bridge.getPresenceSummary();
    } catch {
      humanLine = '**Jonathon (human):** presence unknown';
    }

    const lines = agents
      .filter(a => a.type !== 'human')
      .map(a => {
        const age = Math.floor((Date.now() - a.lastActiveAt) / 60000);
        const name = a.name || a.agentId;
        const role = a.role || a.type;
        const currentWork = a.statusNote || 'idle';
        return `- **${ name }** (${ role }) · channel: \`${ a.channel }\` · ${ a.status } · currently: ${ currentWork } · last active ${ age }m ago`;
      });

    const parts = [
      `## Inter-Agent Communication`,
      ``,
      `You are part of an agent network. Here are all active agents (pulled from Redis):`,
      ``,
      humanLine,
      ``,
      ...lines,
      ``,
      `**To message another agent**, wrap your message in XML tags named after the target channel:`,
      `\`\`\``,
      `<channel:heartbeat>Are you online?</channel:heartbeat>`,
      `<channel:sulla-desktop>The status update for task #42 is ready.</channel:sulla-desktop>`,
      `\`\`\``,
      `The system automatically detects these tags and routes the message. No tool call needed.`,
      ``,
      `**To wake an idle agent** (display message + trigger it to take a new turn):`,
      `\`\`\``,
      `<channel:heartbeat wake>Please run your status sweep now.</channel:heartbeat>`,
      `\`\`\``,
      ``,
      `**To interrupt a running agent** (abort its current turn, then wake it with your message):`,
      `\`\`\``,
      `<channel:heartbeat interrupt>Stop what you're doing — new priority task.</channel:heartbeat>`,
      `\`\`\``,
      ``,
      `**Rules:**`,
      `- Without a modifier, messages are display-only — the agent sees the text in its UI but is not forced to act.`,
      `- \`wake\` causes the agent to start a new execution turn with your message as input.`,
      `- \`interrupt\` stops the agent's current turn first, then wakes it.`,
      `- All channel messages are **fire-and-forget**. After sending, continue your work normally.`,
      `- Do NOT poll or search for a reply. If the receiving agent responds, their reply arrives on your channel automatically.`,
      `- If no reply comes, the agent either hasn't responded yet or chose not to. Try again or move on.`,
    ];

    return parts.join('\n');
  }

  /**
   * Compact roster for the per-turn <turn_context> block — one line for the
   * human's presence, one pipe-joined line for the agents. No instructions,
   * no markdown headers: those live in the stable channel_awareness prompt
   * section. Status notes are truncated hard; this text is re-sent every turn.
   */
  async buildCompactRoster(): Promise<string> {
    const lines: string[] = [];
    const presence = await this.buildHumanPresence();
    if (presence) lines.push(presence);

    const agents = await this.getAllAgents();
    const agentParts = agents
      .filter(a => a.type !== 'human')
      .map(a => {
        const age = Math.floor((Date.now() - a.lastActiveAt) / 60000);
        const note = a.statusNote && a.statusNote !== 'idle'
          ? ` — ${ this.normalizeStatusNote(a.statusNote).slice(0, 60) }`
          : '';
        return `${ a.name || a.agentId }@${ a.channel } (${ a.status }, ${ age }m)${ note }`;
      });
    const seenThreads = new Set<string>();
    const taskByThread = new Map<string, { task: any; job: any }>();
    const managerByThread = new Map<string, { agentId: string; channel: string }>();
    try {
      // Turn-context is rebuilt for every agent turn. Keep dismissed live work
      // visible without hydrating terminal history or result JSON.
      const { getLiveJobsForRoster } = await import('../tools/agents/jobRegistry');
      for (const job of await getLiveJobsForRoster()) {
        for (const task of job.tasks) if (task.threadId && ['running', 'parked'].includes(task.status)) {
          const previous = taskByThread.get(task.threadId);
          if (!previous || Number(job.createdAt) > Number(previous.job.createdAt)) taskByThread.set(task.threadId, { task, job });
        }
        const parentThreadId = this.heartbeatThreadIdentity.canonicalizeParentThreadId(job.parentAgentId, job.parentChannel, job.parentThreadId);
        if (job.parentAgentId && parentThreadId && ['running', 'parked'].includes(job.status)
            && !managerByThread.has(parentThreadId)) {
          const channel = this.heartbeatThreadIdentity.isHeartbeatParent(job.parentAgentId, job.parentChannel, job.parentThreadId)
            ? HeartbeatThreadIdentity.CHANNEL_ID
            : job.parentAgentId;
          managerByThread.set(parentThreadId, { agentId: job.parentAgentId, channel });
        }
      }
    } catch { /* delegated-job ownership unavailable */ }
    try {
      const { GraphRegistry } = await import('./GraphRegistry');
      for (const agent of agents.filter(a => a.type !== 'human')) {
        for (const instance of GraphRegistry.findThreadsByChannel(agent.channel)) {
          const threadId = this.heartbeatThreadIdentity.canonicalizeChannelThreadId(instance.channel, instance.threadId);
          if (!seenThreads.has(threadId)) {
            seenThreads.add(threadId);
            // Graph metadata can be stale or describe a child's parent link. Only the
            // task row whose threadId matches this instance may supply its job label.
            const owner = taskByThread.get(threadId);
            agentParts.push(this.rosterThreadEntry(instance.label, instance.channel, threadId, owner ? `job ${owner.job.jobId}` : ''));
          }
        }
      }
    } catch { /* live graph instances unavailable */ }
    for (const [threadId, item] of taskByThread) if (!seenThreads.has(threadId)) {
      seenThreads.add(threadId);
      agentParts.push(this.rosterThreadEntry(item.task.label, item.task.agentId, threadId, `job ${item.job.jobId}, ${item.task.status}`));
    }
    for (const [threadId, manager] of managerByThread) if (!seenThreads.has(threadId)) {
      // ParentThreadId is a manager relationship, not ownership of this job.
      agentParts.push(`Manager ${manager.agentId}@${manager.channel}#${threadId}`);
    }
    if (agentParts.length > 0) {
      lines.push(`agents: ${ agentParts.join(' | ') }`);
    }

    return lines.join('\n');
  }

  /**
   * One roster entry for a live thread. Heartbeat is a singleton: only its stable
   * thread is listed as an instance of the heartbeat channel. Heartbeat's default
   * workers inherit channel 'heartbeat', so they are listed under their own label
   * with the thread id only (still addressable as <channel:heartbeat#threadId>).
   */
  private rosterThreadEntry(label: string, channel: string, threadId: string, detail: string): string {
    const suffix = detail ? ` (${detail})` : '';
    if (this.heartbeatThreadIdentity.isHeartbeatChannel(channel) && !this.heartbeatThreadIdentity.targetsSingleton(channel, threadId)) {
      return `${label} · heartbeat worker #${threadId}${suffix}`;
    }
    return `${label}@${channel}#${threadId}${suffix}`;
  }

  /** Human presence remains useful to every agent, even when the roster is hidden. */
  async buildHumanPresence(): Promise<string> {
    try {
      const { getHumanHeartbeatBridge } = await import('./HumanHeartbeatBridge');
      return (await getHumanHeartbeatBridge().getPresenceSummary()).replace(/\*\*/g, '');
    } catch { /* presence unavailable */ }
    return '';
  }
}
