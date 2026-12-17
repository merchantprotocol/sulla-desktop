// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Fail-closed activation policy for skills.
 *
 * Skills marked explicit-only (`explicit_only: true`, `explicitOnly: true`,
 * `auto_inject: false`, or `autoInject: false`) must never be surfaced by
 * automatic suggestion, subconscious recall, or default skill summaries — even
 * when a prompt or worker brief mentions their slug literally. They remain
 * accessible only through explicit skill lookup (`skill_get`, `skill_list`, or
 * explicit `skill_refs`).
 */
export class SkillActivationPolicy {
  isExplicitOnly(frontmatter: Record<string, unknown> | null | undefined): boolean {
    return SkillActivationPolicy.isExplicitOnly(frontmatter);
  }

  isEligibleForAutoInjection(frontmatter: Record<string, unknown> | null | undefined): boolean {
    return !this.isExplicitOnly(frontmatter);
  }

  static isExplicitOnly(frontmatter: Record<string, unknown> | null | undefined): boolean {
    if (!frontmatter || typeof frontmatter !== 'object' || Array.isArray(frontmatter)) {
      return false;
    }

    return (
      SkillActivationPolicy.isTrueFlag(frontmatter.explicit_only) ||
      SkillActivationPolicy.isTrueFlag(frontmatter.explicitOnly) ||
      SkillActivationPolicy.isFalseFlag(frontmatter.auto_inject) ||
      SkillActivationPolicy.isFalseFlag(frontmatter.autoInject)
    );
  }

  static isEligibleForAutoInjection(frontmatter: Record<string, unknown> | null | undefined): boolean {
    return !SkillActivationPolicy.isExplicitOnly(frontmatter);
  }

  private static isTrueFlag(value: unknown): boolean {
    return value === true || (typeof value === 'string' && value.trim().toLowerCase() === 'true');
  }

  private static isFalseFlag(value: unknown): boolean {
    return value === false || (typeof value === 'string' && value.trim().toLowerCase() === 'false');
  }
}
