// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  SubjectMemoryActor,
  SubjectMemoryNotCurrentError,
  SubjectMemoryNotFoundError,
  SubjectMemorySkillOnlyFieldError,
} from '../../app/Repositories/SubjectMemoryRecords';
import { SubjectMemoryRetireService } from '../../memory/SubjectMemoryRetireService';
import { resetV7SubjectMemoryCache } from '../../memory/V7SubjectMemory';
import { BaseTool, ToolResponse } from '../base';

/** Edits one subject-memory item or skill by superseding it; the old version stays as history. */
export class MemoryEditItemWorker extends BaseTool {
  name = '';
  description = '';

  constructor(private readonly memory = new SubjectMemoryRetireService(undefined, undefined, resetV7SubjectMemoryCache)) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const id = typeof input?.id === 'string' ? input.id.trim() : '';
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!id || !reason) return { successBoolean: false, responseString: 'Missing required fields: id and reason.' };
    const text = this.optionalString(input.text);
    const kind = this.optionalString(input.kind);
    const why = this.optionalString(input.why);
    const scope = this.scopeOf(input);
    const label = this.optionalString(input.label);
    const triggerWhen = this.optionalString(input.trigger_when);
    const triggerActions = this.optionalList(input.trigger_actions);
    const triggerPhrases = this.optionalList(input.trigger_phrases);
    if (!text && !kind && !why && !scope && !label && !triggerWhen && !triggerActions && !triggerPhrases) {
      return {
        successBoolean: false,
        responseString: 'Give at least one of text, kind, why, scope, subject, or (skills only) label, trigger_when, trigger_actions or trigger_phrases to change.',
      };
    }

    try {
      const result = await this.memory.edit({
        id, reason, text, kind, why, scope, label, trigger_when: triggerWhen, trigger_actions: triggerActions, trigger_phrases: triggerPhrases,
        actor: SubjectMemoryActor.describe(this.executionContext, this.state?.metadata?.threadId),
      });
      return { successBoolean: true, responseString: JSON.stringify(result, null, 2) };
    } catch (err: any) {
      if (err instanceof SubjectMemoryNotFoundError || err instanceof SubjectMemoryNotCurrentError || err instanceof SubjectMemorySkillOnlyFieldError) {
        return { successBoolean: false, responseString: err.message };
      }
      return { successBoolean: false, responseString: `Failed to edit memory item: ${ err?.message ?? String(err) }` };
    }
  }

  private optionalString(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  }

  /** An array (an empty one clears the list) or a comma-separated string; undefined when not given. */
  private optionalList(value: unknown): string[] | undefined {
    if (Array.isArray(value)) return value.map(String);
    if (typeof value === 'string' && value.trim()) return value.split(',').map(entry => entry.trim());
    return undefined;
  }

  private scopeOf(input: any): string[] | undefined {
    if (Array.isArray(input.scope) && input.scope.length) return input.scope.map(String);
    if (typeof input.scope === 'string' && input.scope.trim()) return input.scope.split(',').map((slug: string) => slug.trim());
    const subject = this.optionalString(input.subject);
    return subject ? [subject] : undefined;
  }
}
