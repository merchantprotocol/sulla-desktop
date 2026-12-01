// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SubjectMemoryItemRepository } from '../app/Repositories/SubjectMemoryItemRepository';
import {
  SubjectMemoryQuery,
  SubjectMemorySkillFields,
  SubjectMemorySkillOnlyFieldError,
  type SubjectMemoryEdit,
  type SubjectMemoryEditResult,
  type SubjectMemoryHit,
  type SubjectMemoryRetire,
  type SubjectMemoryRetireResult,
  type SubjectMemorySearch,
} from '../app/Repositories/SubjectMemoryRecords';
import { SubjectMemorySkillRepository } from '../app/Repositories/SubjectMemorySkillRepository';

type ItemStore = Pick<SubjectMemoryItemRepository, 'search' | 'retire' | 'edit'>;
type SkillStore = Pick<SubjectMemorySkillRepository, 'search' | 'retire' | 'edit'>;

/**
 * One entry point for memory/search_items, memory/retire_item and
 * memory/edit_item: routes `skill:<slug>` ids to skills and every other id to
 * items, merges search results, and invalidates the recall cache after a write.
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

  /** Label and trigger fields only exist on skills; giving them for an item is refused, not ignored. */
  async edit(request: SubjectMemoryEdit): Promise<SubjectMemoryEditResult> {
    const isSkill = SubjectMemorySkillRepository.owns(request.id.trim());
    const skillOnly = SubjectMemorySkillFields.given(request);
    if (!isSkill && skillOnly.length) throw new SubjectMemorySkillOnlyFieldError(request.id.trim(), skillOnly);

    const result = isSkill ? await this.skills.edit(request) : await this.items.edit(request);
    this.resetRecall();
    return result;
  }
}
