// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryItemRepository } from '../app/Repositories/SubjectMemoryItemRepository';
import { SubjectMemoryQuery, type SubjectMemoryHit, type SubjectMemoryRetire, type SubjectMemoryRetireResult, type SubjectMemorySearch } from '../app/Repositories/SubjectMemoryRecords';
import { SubjectMemorySkillRepository } from '../app/Repositories/SubjectMemorySkillRepository';

type ItemStore = Pick<SubjectMemoryItemRepository, 'search' | 'retire'>;
type SkillStore = Pick<SubjectMemorySkillRepository, 'search' | 'retire'>;

/**
 * One entry point for memory/search_items and memory/retire_item: routes
 * `skill:<slug>` ids to skills and every other id to items, merges search
 * results, and invalidates the recall cache after a real retire.
 */
export class SubjectMemoryRetireService {
  constructor(
    private readonly items: ItemStore = new SubjectMemoryItemRepository(),
    private readonly skills: SkillStore = new SubjectMemorySkillRepository(),
    private readonly resetRecall: () => void = () => undefined,
  ) {}

  async search(request: SubjectMemorySearch): Promise<SubjectMemoryHit[]> {
    const { limit } = new SubjectMemoryQuery(request);
    const [items, skills] = await Promise.all([this.items.search(request), this.skills.search(request)]);

    return [...items, ...skills]
      .sort((left, right) => Number(left.retired) - Number(right.retired) || right.created_at.localeCompare(left.created_at))
      .slice(0, limit);
  }

  async retire(request: SubjectMemoryRetire): Promise<SubjectMemoryRetireResult> {
    const result = SubjectMemorySkillRepository.owns(request.id.trim())
      ? await this.skills.retire(request)
      : await this.items.retire(request);
    if (result.status === 'retired') this.resetRecall();
    return result;
  }
}
