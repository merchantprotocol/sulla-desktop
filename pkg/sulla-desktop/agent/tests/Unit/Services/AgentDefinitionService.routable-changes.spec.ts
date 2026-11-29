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
