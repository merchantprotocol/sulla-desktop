// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Story: condition and loop answers are read strictly, so a banner or garbage never picks a branch (W3, S4)
// Asked: 2026-12-28 · Source: Workflow Engine Stability BRIEF W3 · PRs #4682, #4690
// Catches: "76h50m34s" read as 765034 iterations, "no-op" read as false, and a verdict followed by a reason rejected.

import { describe, expect, it } from 'vitest';

import { DecisionAnswerParser } from './DecisionAnswerParser.js';

const parser = new DecisionAnswerParser();

describe('DecisionAnswerParser.parseBoolean', () => {
  it.each([
    ['true', true], ['Yes.', true], ['**false**', false], ['no — nothing changed', false],
    // S4 #4690: a verdict followed by a newline, punctuation or " because" parses.
    ['true\nThe repo changed', true],
    ['false because nothing moved', false],
  ])('parses %j as %s', (answer, expected) => {
    // risk: data accuracy — the branch follows the agent's actual verdict.
    expect(parser.parseBoolean(answer)).toBe(expected);
  });

  it.each(['no-op', 'No new items', 'I cannot evaluate that', 'maybe', ''])('rejects %j', answer => {
    // risk: data accuracy — an ambiguous answer must fail the node, not take the false branch.
    expect(parser.parseBoolean(answer)).toBeUndefined();
  });
});

describe('DecisionAnswerParser.parseIterationCount', () => {
  it.each([['3', 3], ['0', 0], ['Run 5 times', 5]])('parses %j as %d', (answer, expected) => {
    expect(parser.parseIterationCount(answer)).toBe(expected);
  });

  it.each(['76h50m34s', 'Resets in 76h50m34s', '1001', '2 or 3', 'three'])('rejects %j', answer => {
    // risk: cost — a reset timer must never become hundreds of thousands of loop iterations.
    expect(parser.parseIterationCount(answer)).toBeUndefined();
  });
});
