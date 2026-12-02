// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** One agent registration a person can @mention in a channel (local or on another device). */
export interface ConversationServersMentionCandidate {
  registrationId: string;
  /** The registration's handle (its local agent id, e.g. `sulla`). */
  handle: string | null;
  displayName: string | null;
}

export type ConversationServersMentionMatch =
  | { kind: 'none' }
  | { kind: 'ambiguous'; name: string }
  | { kind: 'matched'; registrationIds: string[] };

/**
 * Finds which registrations a human message @mentions. A mention is `@` + a registration's handle or
 * display name (case-insensitive) on word boundaries; at each `@` only the longest matching name counts,
 * so `@Sulla Desktop` is not also `@Sulla`. When one mentioned name belongs to more than one registration
 * the whole message is ambiguous: Desktop never guesses which agent a person meant.
 */
export class ConversationServersMentionMatcher {
  match(body: string, candidates: readonly ConversationServersMentionCandidate[]): ConversationServersMentionMatch {
    const text = typeof body === 'string' ? body.toLowerCase() : '';
    if (!text.includes('@')) return { kind: 'none' };
    const names = this.namesByLength(candidates);
    const matched = new Set<string>();
    for (let index = text.indexOf('@'); index >= 0; index = text.indexOf('@', index + 1)) {
      if (index > 0 && this.isNameChar(text[index - 1])) continue;
      const hit = names.find(name => this.mentionsAt(text, index + 1, name.value));
      if (!hit) continue;
      if (hit.registrationIds.size > 1) return { kind: 'ambiguous', name: hit.value };
      matched.add([...hit.registrationIds][0]);
    }
    return matched.size ? { kind: 'matched', registrationIds: [...matched] } : { kind: 'none' };
  }

  /** Every distinct lower-cased name with the registrations it names, longest first. */
  private namesByLength(candidates: readonly ConversationServersMentionCandidate[]): Array<{ value: string; registrationIds: Set<string> }> {
    const byName = new Map<string, Set<string>>();
    for (const candidate of candidates) {
      if (!candidate?.registrationId) continue;
      for (const raw of [candidate.handle, candidate.displayName]) {
        const name = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
        if (!name) continue;
        const ids = byName.get(name) ?? new Set<string>();
        ids.add(candidate.registrationId);
        byName.set(name, ids);
      }
    }
    return [...byName.entries()]
      .map(([value, registrationIds]) => ({ value, registrationIds }))
      .sort((left, right) => right.value.length - left.value.length);
  }

  private mentionsAt(text: string, start: number, name: string): boolean {
    if (!text.startsWith(name, start)) return false;
    const after = text[start + name.length];
    return after === undefined || !this.isNameChar(after);
  }

  private isNameChar(value: string): boolean { return /[\p{L}\p{N}_-]/u.test(value) }
}
