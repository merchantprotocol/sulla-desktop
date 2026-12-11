// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { antigravityToolProtocol } from '../../../languagemodels/antigravityToolProtocol';
import { NativeSubagentToolClassifier } from '../../../languagemodels/NativeSubagentToolClassifier';

describe('native sub-agent provider hooks', () => {
  it('passes classifiable input with Antigravity tool-call start events', () => {
    const protocol = antigravityToolProtocol({} as any, 'synthetic prompt', () => {}, () => {});
    const result = protocol.receive({ method: 'session/update', params: { sessionId: 'session', update: {
      sessionUpdate: 'tool_call', toolCallId: 'call-1', status: 'in_progress',
      rawInput: { ToolName: 'invoke_subagent', subagent_type: 'Explore', description: 'Inspect code', prompt: 'SYNTHETIC_SECRET' },
    } } });

    expect(result.toolState).toMatchObject({ toolUseId: 'call-1', toolName: 'invoke_subagent', status: 'started', input: { subagent_type: 'Explore', description: 'Inspect code' } });
    expect(new NativeSubagentToolClassifier().classify('antigravity', result.toolState!.toolName, result.toolState!.input))
      .toMatchObject({ role: 'Explore', label: 'Inspect code' });
    expect(JSON.stringify(result.toolState)).not.toContain('SYNTHETIC_SECRET');
  });
});
