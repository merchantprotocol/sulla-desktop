// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { GoalsRecordRepository } from '../../goals/GoalsRecordRepository';
import { HEARTBEAT_FORBIDDEN_PHRASES } from '../heartbeatInvariants';

import type { GoalsRecord } from '../../goals/GoalsRecord';
import type { PromptBuildContext, PromptSection } from '../SystemPromptBuilder';

/** Reads and safely renders shared Goals data for each Heartbeat prompt. */
export class GoalsSectionRenderer {
  static readonly MAX_BYTES = 12_000;
  static readonly MAX_PROJECT_GOALS = 8;
  private readonly repository: GoalsRecordRepository;

  constructor(repository: GoalsRecordRepository = new GoalsRecordRepository({ readTimeoutMs: 1_500 })) {
    this.repository = repository;
  }

  async render(ctx: PromptBuildContext): Promise<PromptSection | null> {
    if (!ctx.isHeartbeat || (ctx.mode !== 'full' && ctx.mode !== 'local')) return null;
    try {
      const loaded = await this.repository.read({ timeoutMs: 1_500 });
      if (loaded.status === 'unavailable') return this.unavailable(loaded.reason);
      return {
        id: 'heartbeat_goals',
        content: this.cap(this.renderRecord(loaded.record)),
        priority: 112,
        cacheStability: 'dynamic',
      };
    } catch {
      return this.unavailable('Files read failed');
    }
  }

  private renderRecord(record: GoalsRecord): string {
    const activeHuman = record.humanGoals.filter(goal => goal.status === 'active');
    const lifeGoals = activeHuman.filter(goal => goal.horizon === 'life');
    const projectGoals = activeHuman.filter(goal => goal.horizon === 'project')
      .sort((a, b) => this.latestEvidenceAt(b).localeCompare(this.latestEvidenceAt(a)));
    const visibleProjects = projectGoals.slice(0, GoalsSectionRenderer.MAX_PROJECT_GOALS);
    const activeHeartbeat = record.heartbeatGoals.filter(goal => goal.status === 'active');
    const lines = [
      '## Shared Goals',
      '',
      '### Your Human’s active goals',
      ...(lifeGoals.length ? lifeGoals.map(goal => this.humanGoalLine(goal)) : ['- No active life goals recorded.']),
      ...visibleProjects.map(goal => this.humanGoalLine(goal)),
      ...(projectGoals.length > visibleProjects.length
        ? [`- ${ projectGoals.length - visibleProjects.length } additional active project goal(s) not shown; prioritize the most recently evidenced above.`]
        : []),
      '',
      '### Heartbeat’s own active goals',
    ];
    if (activeHeartbeat.length) {
      for (const goal of activeHeartbeat) {
        const paused = goal.conflictCheckedAtRevision < record.meta.humanGoalsRevision;
        lines.push(`- ${ this.safe(goal.text) } — metric: ${ this.safe(goal.metric) }; current: ${ this.safe(goal.currentValue) }; next milestone: ${ this.safe(goal.nextMilestone) }; fit: ${ this.safe(goal.fitNote) }${ paused ? ` — paused pending conflict re-check (checked revision ${ goal.conflictCheckedAtRevision }, current revision ${ record.meta.humanGoalsRevision })` : '' }`);
      }
      if (activeHeartbeat.some(goal => goal.conflictCheckedAtRevision < record.meta.humanGoalsRevision)) {
        lines.push('Re-check each paused goal against the current human goals this wake; retire or reshape only a conflicting goal and record the reason.');
      }
    } else {
      lines.push('- No active Heartbeat goals recorded.');
      if (activeHuman.length) {
        lines.push('Before other work this wake, set 1–3 Heartbeat goals with `sulla goals/goals_set_heartbeat_goal`; each needs a metric, current value, next milestone, and a note explaining how it fits your Human. Check against the current human-goal revision first.');
      }
    }

    lines.push('', '### Do not re-propose (or near-equivalents)');
    lines.push(...(record.vetoed.length ? record.vetoed.map(goal => `- ${ this.safe(goal.text) }`) : ['- No vetoed goals recorded.']));
    const ambiguity = record.meta.ambiguityNote;
    if (ambiguity) {
      lines.push('', `Ambiguous ${ ambiguity.action } request: ${ ambiguity.candidateCount } possible goals. Ask your Human to confirm the target in the next human-facing message.`);
    }
    lines.push('', 'Change goals only through `sulla goals/*`. Never edit `Memory/sulla/goals/goals.json` by hand.');
    return lines.join('\n');
  }

  private humanGoalLine(goal: GoalsRecord['humanGoals'][number]): string {
    const horizon = goal.horizon === 'life' ? 'life' : `project${ goal.project ? ` · ${ this.safe(goal.project) }` : '' }`;
    const status = goal.projectStatus ? this.safe(goal.projectStatus) : goal.status;
    const milestone = goal.nextMilestone ? this.safe(goal.nextMilestone) : 'not recorded';
    return `- [${ horizon }] ${ this.safe(goal.text) } — status: ${ status }; next milestone: ${ milestone }`;
  }

  private latestEvidenceAt(goal: GoalsRecord['humanGoals'][number]): string {
    return goal.evidence.reduce((latest, evidence) => evidence.at > latest ? evidence.at : latest, '');
  }

  private safe(value: string): string {
    let sanitized = String(value).replace(/\s+/g, ' ').trim();
    for (const phrase of HEARTBEAT_FORBIDDEN_PHRASES) {
      if (!phrase) continue;
      const escaped = phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      sanitized = sanitized.replace(new RegExp(escaped, 'gi'), '[directive omitted]');
    }
    return sanitized || '[goal detail omitted]';
  }

  private unavailable(reason: string): PromptSection {
    const safeReason = ['timeout', 'Files unreachable', 'access denied', 'invalid JSON', 'invalid record', 'Files read failed'].includes(reason)
      ? reason
      : 'Files read failed';
    return { id: 'heartbeat_goals', content: `goals unavailable: ${ safeReason }`, priority: 112, cacheStability: 'dynamic' };
  }

  private cap(content: string): string {
    if (Buffer.byteLength(content, 'utf8') <= GoalsSectionRenderer.MAX_BYTES) return content;
    const notice = '\n[Shared Goals content truncated by the byte limit.]';
    return `${ this.truncateByBytes(content, GoalsSectionRenderer.MAX_BYTES - Buffer.byteLength(notice, 'utf8')) }${ notice }`;
  }

  private truncateByBytes(value: string, maximum: number): string {
    let result = '';
    let bytes = 0;
    for (const character of value) {
      const size = Buffer.byteLength(character, 'utf8');
      if (bytes + size > maximum) break;
      result += character;
      bytes += size;
    }
    return result;
  }
}

export function buildHeartbeatGoalsSection(ctx: PromptBuildContext): Promise<PromptSection | null> {
  return new GoalsSectionRenderer().render(ctx);
}
