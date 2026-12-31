// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { AgentJobTask } from '../../../tools/agents/jobRegistry';

/** A mirror is owned by another Mac; silence is not evidence that its runner died. */
export class RemoteMirrorLivenessProbe {
  isMirror(task: Pick<AgentJobTask, 'remote' | 'runLocation'>): boolean {
    return task.runLocation === 'remote' || task.remote !== undefined;
  }
}
