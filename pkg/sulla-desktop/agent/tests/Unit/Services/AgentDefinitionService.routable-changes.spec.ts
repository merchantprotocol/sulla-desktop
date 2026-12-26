// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentDefinitionModel } from '../../../database/models/AgentDefinitionModel';
import { AgentDefinitionService } from '../../../services/AgentDefinitionService';

afterEach(() => vi.restoreAllMocks());

describe('AgentDefinitionService routable-agent change notifications', () => {
  it('notifies on create, name/enabled/status changes, setStatus, and delete but not prompt-only edits', async() => { // risk: delivery and authorization; registration scope must follow only routable-agent identity/eligibility changes
    const current = { id: 'agent-id', slug: 'worker', name: 'Worker', enabled: true, status: 'production', prompt_files: {} } as any;
    vi.spyOn(AgentDefinitionModel, 'create').mockResolvedValue(current);
    vi.spyOn(AgentDefinitionModel, 'get').mockResolvedValue(current);
    vi.spyOn(AgentDefinitionModel, 'update').mockResolvedValue(current);
    vi.spyOn(AgentDefinitionModel, 'setStatus').mockResolvedValue(current);
    vi.spyOn(AgentDefinitionModel, 'delete').mockResolvedValue(true);
    const service = new AgentDefinitionService();
    const changed = vi.fn();
    service.onRoutableAgentsChanged(changed);

    await service.create({ slug: 'worker', name: 'Worker' } as any);
    await service.update('agent-id', { enabled: false } as any);
    await service.update('agent-id', { status: 'archive' } as any);
    await service.update('agent-id', { name: 'Renamed Worker' } as any);
    await service.update('agent-id', { promptContent: 'changed instructions only' } as any);
    await service.setStatus('agent-id', 'archive');
    await service.delete('agent-id');

    expect(changed).toHaveBeenCalledTimes(6);
  });
});

// Story: Jonathon's Files agents become owner-edited only for substantive editor changes, not selector-only or system writes.
// Asked: 2026-12-23 · Source: A3 coding-manager scope add after PR #4514
// Catches: a front-door preference or background projection freezing published content, or a real editor edit being overwritten.
it('marks only substantive from-editor changes as owner edits', async() => {
  const current = {
    id: 'agent-id', slug: 'worker', name: 'Worker', enabled: true, status: 'production',
    prompt_content: 'Published prompt.', prompt_files: { 'prompt.md': 'Published prompt.' },
    config: { role: 'worker' }, use_case_file_id: 'fixture-file', user_edited: false,
  } as any;
  vi.spyOn(AgentDefinitionModel, 'get').mockResolvedValue(current);
  const update = vi.spyOn(AgentDefinitionModel, 'update').mockImplementation(async(_id, patch, _stamp, _publisher, options) => ({
    ...current, ...patch, user_edited: options?.markLinkedOwnerEdited === true,
  }) as any);
  const service = new AgentDefinitionService();

  const selectorOnly = await service.update('agent-id', { config: { role: 'worker', frontDoorChosen: 'tab' } } as any, undefined, { fromEditor: true });
  expect(selectorOnly?.user_edited).toBe(false);

  const systemWrite = await service.update('agent-id', { promptContent: 'Projected prompt.' } as any);
  expect(systemWrite?.user_edited).toBe(false);

  const ownerEdit = await service.update('agent-id', { config: { role: 'reviewer' } } as any, undefined, { fromEditor: true });
  expect(ownerEdit?.user_edited).toBe(true);
  expect(update).toHaveBeenCalledTimes(3);
});
