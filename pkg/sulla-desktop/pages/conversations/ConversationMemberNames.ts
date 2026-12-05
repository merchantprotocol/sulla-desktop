// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/** A person as one of the name sources reports them. `displayName` may be missing or just echo the id. */
export interface ConversationNamedPerson { userId: string; displayName?: string; role?: string }

/**
 * Resolves the name shown for a member. Precedence is a usable directory displayName/name, then the
 * current-org membership name keyed by exact userId, then the signed-in profile. A later source never
 * overwrites an earlier real name; email, blank values and id-shaped values resolve to neutral "Member".
 */
export class ConversationMemberNames {
  static readonly FALLBACK = 'Member';
  private static readonly UUID_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
  private static readonly HEX_ID_NAME = /^[0-9a-f]{16,}$/iu;
  private static readonly OPAQUE_AUTH_ID_NAME = /^(?:user|org)_[a-z0-9_-]{16,}$/iu;
  private static readonly EMAIL_NAME = /@/u;
  private readonly names = new Map<string, string>();

  /** Only a real name may be displayed: never an id-shaped value, email, or blank value. */
  static usableName(userId: string, value: unknown): string | undefined {
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name === userId.trim()
      || this.UUID_NAME.test(name) || this.HEX_ID_NAME.test(name)
      || this.OPAQUE_AUTH_ID_NAME.test(name) || this.EMAIL_NAME.test(name)) return undefined;
    return name;
  }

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
    return ConversationMemberNames.usableName(userId, value) ?? '';
  }
}
