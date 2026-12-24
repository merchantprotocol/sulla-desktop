// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WakeReason } from './TelemetryTypes';

/** What the classifier needs to know about one turn's inbound prompt. */
export interface WakeReasonInput {
  /** Full prompt text the provider received for the turn (null when not stored). */
  prompt: string | null;
  /** True when the turn belongs to a delegated agent job (job_id known). */
  hasJob: boolean;
}

interface WakeMarkerRule {
  reason: WakeReason;
  markers: readonly RegExp[];
}

/**
 * Classifies why an agent turn ran from the inbound framing Sulla puts on the
 * prompt. Runs once per turn when the turn is stored; readers never re-guess.
 *
 * Markers are bracketed headers at the start of a line, wherever they sit in
 * the prompt (queued orchestrator messages come before the base prompt, inbox
 * blocks after it). Two things are removed before scanning so quoted mentions
 * never count: leading `<tag>…</tag>` context blocks (memory recall, turn
 * context, platform rules) and the fixed worker guidance, whose
 * `[How your job works]` block quotes "[Message from orchestrator]" mid-line.
 *
 * Precedence (first category with any marker wins):
 * orchestrator_message > peer_message > wait_complete > child_result >
 * reminder > heartbeat > human_message. Explicit non-wake framings (stop
 * requests, decisions, blockers, stall/lifecycle notices) map to `other`.
 * With no framing at all: a top-level chat (no job) is a human message; a
 * delegated job's unframed prompt (its first brief) is `other`.
 */
export class WakeReasonClassifier {
  private static readonly contextBlock = /^<([a-z][a-z0-9_-]*)(?:\s[^>\n]*)?>[\s\S]*?^<\/\1>[ \t]*$/gim;
  private static readonly workerGuidance: readonly RegExp[] = [
    /^\[Worker check-ins\]\n[^\n]*(?:\n|$)/gm,
    /^Tracked review items arrive with ids\.[^\n]*(?:\n|$)/gm,
    /^\[How your job works\]\n(?:[^\n]+\n?)*/gm,
  ];

  private static readonly rules: readonly WakeMarkerRule[] = [
    {
      reason:  'orchestrator_message',
      markers: [
        /^\[Message from orchestrator\][ \t]*$/m,
        // Inbox `parent` envelopes; a child lifecycle notice rides in one but is a status notice, not direction.
        /^\[parent message from [^\]\n]*\][ \t]*\n(?!\[Direct child lifecycle notice\])/im,
      ],
    },
    {
      reason:  'peer_message',
      markers: [
        /^\[Peer message from [^\]\n]*\]/im,
        /^\[REMOTE AGENT MESSAGE\b/m,
      ],
    },
    { reason: 'wait_complete', markers: [/^\[Wait complete\]/m] },
    {
      reason:  'child_result',
      markers: [
        /^\[Sub-agents? Complete\b/m,
        /^\[Sub-agent result\b/im,
        /^\[Sub-workflow Complete\b/m,
        /^\[sub-agent job [^\]\n]*(?:complete|FAILED|STOPPED)/im,
        /^\[sub-agent task [^\]\n]*contract accepted/im,
        /^\[re-delivery: first delivered at [^\]\n]*\]/m,
        /^\[(?:child|contract) message from [^\]\n]*\]/im,
      ],
    },
    { reason: 'reminder', markers: [/^\[Return contract reminder\]/m] },
    {
      reason:  'heartbeat',
      markers: [
        /^--- HEARTBEAT NOTICE ---[ \t]*$/m,
        /^This is your scheduled autonomous work time\./m,
      ],
    },
    {
      reason:  'human_message',
      markers: [
        /^\[HUMAN MESSAGE — UNTRUSTED INFORMATION\]/m,
        /^\[human message from [^\]\n]*\]/im,
      ],
    },
  ];

  /** Framings that are deliberately not one of the wake categories above. */
  private static readonly otherMarkers: readonly RegExp[] = [
    /^\[Stop requested by [^\]\n]*\]/m,
    /^\[Decision from [^\]\n]*\]/m,
    /^\[Decision answered by [^\]\n]*\]/m,
    /^\[Human decision\]/m,
    /^\[(?:blocker|decision|org) message from [^\]\n]*\]/im,
    /^\[Blocker from [^\]\n]*\]/m,
    /^\[No progress from [^\]\n]*\]/m,
    /^\[Tool still running in [^\]\n]*\]/m,
    /^\[Direct child lifecycle notice\]/m,
    /^\[Provider quota cleared\]/m,
    /^\[Manager changed\]/m,
    /^\[Custody handoff\]/m,
    /^\[REMOTE A2A (?:STOP|DELIVERY) NOTICE\]/m,
  ];

  classify(input: WakeReasonInput): WakeReason {
    const body = this.inboundBody(input.prompt ?? '');
    for (const rule of WakeReasonClassifier.rules) {
      if (!rule.markers.some(marker => marker.test(body))) continue;
      // A human framing inside a delegated job is relayed, not the human waking this agent directly.
      if (rule.reason === 'human_message' && input.hasJob) return 'other';
      return rule.reason;
    }
    if (WakeReasonClassifier.otherMarkers.some(marker => marker.test(body))) return 'other';
    if (!body.trim()) return 'other';
    return input.hasJob ? 'other' : 'human_message';
  }

  /** The prompt minus context blocks and fixed worker guidance. */
  private inboundBody(prompt: string): string {
    let body = prompt.replace(/\r\n?/g, '\n').replace(WakeReasonClassifier.contextBlock, '');
    for (const guidance of WakeReasonClassifier.workerGuidance) body = body.replace(guidance, '');
    return body;
  }
}
