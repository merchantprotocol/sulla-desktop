// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs';

/** Adds shared Codex guidance without replacing caller or AGENTS.md instructions. */
export class CodexSystemInstructionComposer {
  constructor(
    private readonly sharedInstructionsPath: string,
    private readonly readFile: (path: string) => string = filePath => fs.readFileSync(filePath, 'utf8'),
  ) {}

  compose(roleInstructions: string): string {
    const sharedInstructions = this.readFile(this.sharedInstructionsPath).trim();
    const callerInstructions = roleInstructions.trim();
    if (!sharedInstructions) throw new Error('Shared Codex AGENTS.md instructions are unavailable');
    if (!callerInstructions) throw new Error('Codex role instructions are unavailable');
    return `${ sharedInstructions }\n\n${ callerInstructions }`;
  }
}
