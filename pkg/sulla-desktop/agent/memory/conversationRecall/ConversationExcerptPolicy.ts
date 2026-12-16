// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** Hard ceilings are applied by the repository as well as passed to its source port. */
export class ConversationExcerptPolicy {
  static readonly maxWindowMilliseconds = 90 * 24 * 60 * 60 * 1000;
  static readonly maxConversationCount = 32;
  static readonly maxExcerptCount = 8;
  static readonly maxContentBytes = 12 * 1024;
  static readonly maxQueryBytes = 512;
  static readonly maxQueryCharacters = 512;
  static readonly maxSourceTimeMilliseconds = 250;
  static readonly maxIdentifierCharacters = 256;
  static readonly maxRevisionCharacters = 256;
}
