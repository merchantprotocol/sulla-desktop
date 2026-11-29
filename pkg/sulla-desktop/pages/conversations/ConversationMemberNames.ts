// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** A person as one of the name sources reports them. `displayName` may be missing or just echo the id. */
export interface ConversationNamedPerson { userId: string; displayName?: string; role?: string }

/**
 * Resolves the name shown for a member. Sources are added best-first (org directory, membership names,
 * the signed-in profile); a later source never overwrites an earlier real name. A value that is empty or
 * only repeats the user id is not a name, so the UI falls back to "Member" instead of showing a raw id.
 */
export class ConversationMemberNames {
  static readonly FALLBACK = 'Member';
  private readonly names = new Map<string, string>();

  add(people: readonly ConversationNamedPerson[]): this {
    for (const person of people) {
      const name = this.clean(person.userId, person.displayName);
      if (name && !this.names.has(person.userId)) this.names.set(person.userId, name);
    }
    return this;
  }

  has(userId: string): boolean { return this.names.has(userId); }

  /** The real name, or "Member" when no source has one. Never the id. */
  nameOf(userId: string): string { return this.names.get(userId) ?? ConversationMemberNames.FALLBACK; }

  /** Only ids with a real name; the timeline's own fallback covers the rest. */
  toMap(): ReadonlyMap<string, string> { return new Map(this.names); }

  private clean(userId: string, value: string | undefined): string {
    const name = (value ?? '').trim();
    if (!name || name === userId || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(name)) return '';
    return name;
  }
}
