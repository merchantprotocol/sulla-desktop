// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { SkillDefinitionModel } from '../../database/models/SkillDefinitionModel';
import { SkillActivationPolicy } from '../../services/SkillActivationPolicy';
import { BaseTool, ToolResponse } from '../base';

export class SkillListWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly activationPolicy: SkillActivationPolicy = new SkillActivationPolicy()) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const query = String(input.query ?? '').trim();
    const limit = Math.max(1, Math.min(500, Number(input.limit) || 100));
    const rows = query
      ? await SkillDefinitionModel.search(query, limit)
      : (await SkillDefinitionModel.list({ includeDisabled: input.include_disabled === true, includeDeleted: input.include_deleted === true })).slice(0, limit);

    if (rows.length === 0) {
      return { successBoolean: true, responseString: query ? `No skills match "${ query }".` : 'No skills in the database.' };
    }

    const lines = rows.map((row) => {
      const state = row.deleted_at ? ' [deleted]' : row.enabled ? '' : ' [disabled]';
      const explicitOnly = this.activationPolicy.isExplicitOnly(row.frontmatter) ? ' [explicit-only]' : '';
      const triggers = !explicitOnly && row.triggers.length ? ` — use when: ${ row.triggers.slice(0, 6).join('; ') }` : '';
      return `- ${ row.slug }${ state }${ explicitOnly } (${ row.source_kind }): ${ row.title }${ triggers }`;
    });
    return { successBoolean: true, responseString: `${ rows.length } skill(s):\n${ lines.join('\n') }` };
  }
}
