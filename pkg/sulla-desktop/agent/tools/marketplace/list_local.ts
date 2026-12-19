// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  FunctionDefinitionModel,
  IntegrationDefinitionModel,
  RecipeDefinitionModel,
} from '../../database/models/MarketplaceArtifactModel';
import { WorkflowModel } from '../../database/models/WorkflowModel';
import { InstalledFilesBundleRepository } from '../../database/repositories/InstalledFilesBundleRepository';
import { BaseTool, ToolResponse } from '../base';
import {
  ARTIFACT_KINDS,
  isSearchableKind,
  KINDS_HELP,
  normalizeKind,
  type SearchableKind,
} from './types';

/**
 * Enumerate locally-installed artifacts (including installed Files bundles and
 * packages). Filterable by kind.
 */
export class MarketplaceListLocalWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kindRaw = typeof input.kind === 'string' && input.kind.trim() ? (normalizeKind(input.kind) ?? input.kind.trim().toLowerCase()) : '';
    const kinds: readonly SearchableKind[] = kindRaw
      ? (isSearchableKind(kindRaw) ? [kindRaw] : [])
      : ARTIFACT_KINDS;

    if (kinds.length === 0) {
      return { successBoolean: false, responseString: `Invalid kind "${ kindRaw }". Must be one of: ${ KINDS_HELP }.` };
    }

    const blocks: string[] = [];
    let total = 0;

    for (const kind of kinds) {
      if (kind === 'package') {
        const { listInstalledPackages } = await import('@pkg/main/marketplace/databaseInstaller');
        const packages = await listInstalledPackages();
        total += packages.length;
        blocks.push(packages.length === 0
          ? '### Packages (0)\n  Database — empty'
          : `### Packages (${ packages.length })\n${ packages.map(pkg => `  - ${ pkg.slug } v${ pkg.version } (${ pkg.active ? 'active' : 'inactive' }, ${ pkg.items.length } item(s))`).join('\n') }`);
        continue;
      }
      if (kind === 'files') {
        const bundles = await new InstalledFilesBundleRepository().listAll();
        total += bundles.length;
        blocks.push(bundles.length === 0
          ? '### Files (0)\n  Sulla Files — empty'
          : `### Files (${ bundles.length })\n${ bundles.map(b => `  - ${ b.slug } v${ b.version } → ${ b.targetPath }${ b.isFilesApp ? ' [Files App]' : '' }${ b.packageSlug ? ` (package: ${ b.packageSlug })` : '' }`).join('\n') }`);
        continue;
      }
      if (kind === 'agent') {
        const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
        const agents = (await agentDefinitionService.list()).filter(agent => agent.status !== 'archive');
        total += agents.length;
        blocks.push(agents.length === 0
          ? '### Agents (0)\n  Database — empty'
          : `### Agents (${ agents.length })\n  Database\n${ agents.map(agent => `  - ${ agent.slug } (${ agent.source_kind })`).join('\n') }`);
        continue;
      }
      if (kind === 'skill') {
        const { SkillDefinitionModel } = await import('../../database/models/SkillDefinitionModel');
        const skills = await SkillDefinitionModel.list({ includeDisabled: true });
        total += skills.length;
        blocks.push(skills.length === 0
          ? '### skill (0)\n  Database — empty'
          : `### skill (${ skills.length })\n  Database\n${ skills.map(skill => `  - ${ skill.slug }${ skill.frontmatter.memory_pack === true ? ' [memory pack]' : '' } (${ skill.source_kind }${ skill.enabled ? '' : ', disabled' })`).join('\n') }`);
        continue;
      }
      const databaseSlugs = new Set<string>();
      if (kind === 'function') {
        for (const artifact of await FunctionDefinitionModel.list()) databaseSlugs.add(artifact.slug);
      } else if (kind === 'integration') {
        for (const artifact of await IntegrationDefinitionModel.list()) databaseSlugs.add(artifact.slug);
        const { postgresClient } = await import('../../database/PostgresClient');
        const { IntegrationPackageRepository } = await import('../../app/Repositories/IntegrationPackageRepository');
        for (const id of await new IntegrationPackageRepository(postgresClient).listDistinctIds()) databaseSlugs.add(id);
      } else if (kind === 'recipe') {
        for (const artifact of await RecipeDefinitionModel.list()) databaseSlugs.add(artifact.slug);
      } else if (kind === 'workflow') {
        for (const workflow of await WorkflowModel.listAll()) databaseSlugs.add(workflow.id);
      }

      total += databaseSlugs.size;
      if (databaseSlugs.size === 0) {
        blocks.push(`### ${ kind } (0)\n  Database — empty`);
      } else {
        const lines = [...databaseSlugs].sort().map(slug => `  - ${ slug } (database)`);
        blocks.push(`### ${ kind } (${ lines.length })\n${ lines.join('\n') }`);
      }
    }

    return {
      successBoolean: true,
      responseString: `Locally installed artifacts (${ total } total):\n\n${ blocks.join('\n\n') }`,
    };
  }
}
