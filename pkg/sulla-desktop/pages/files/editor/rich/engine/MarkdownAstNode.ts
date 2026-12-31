// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

export interface AstPosition {
  start: { offset?: number };
  end: { offset?: number };
}

export interface MarkdownAstNode {
  type: string;
  position?: AstPosition;
  children?: MarkdownAstNode[];
  value?: string;
  depth?: number;
  ordered?: boolean;
  start?: number | null;
  delimiter?: string;
  spread?: boolean;
  checked?: boolean | null;
  align?: Array<'left' | 'right' | 'center' | null>;
  identifier?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
}

