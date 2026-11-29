// SPDX-License-Identifier: GPL-2.0-or-later
import { AgentDefinitionModel, type AgentDefinition } from '../database/models/AgentDefinitionModel';
import { RETIRED_CODING_MANAGER_SLUGS } from './index';

export interface RetiredCodingManagerSummary {
  archived: number;
  errors: string[];
}

interface WorkerModelBindingRemover {
  removeBindingForDefinition(slug: string, agentId: string): Promise<boolean>;
}

interface WorkerModelRoutingLoader {
  (): Promise<WorkerModelBindingRemover>;
}

/** Retires legacy manager rows while preserving their history and retrying binding cleanup. */
export class RetiredCodingManagerService {
  constructor(
    private readonly definitions: Pick<typeof AgentDefinitionModel, 'findBySlug' | 'update'> = AgentDefinitionModel,
    private readonly loadWorkerModelRouting: WorkerModelRoutingLoader = async() => {
      const { workerModelRouting } = await import('@pkg/agent/services/WorkerModelRouting');
      return workerModelRouting;
    },
  ) {}

  async retire(slugs: readonly string[] = RETIRED_CODING_MANAGER_SLUGS): Promise<RetiredCodingManagerSummary> {
    const summary: RetiredCodingManagerSummary = { archived: 0, errors: [] };
    for (const slug of slugs) {
      let row: AgentDefinition | null;
      try {
        row = await this.definitions.findBySlug(slug);
        if (!row) continue;
        if (row.enabled || row.status !== 'archive') {
          const archived = await this.definitions.update(row.id, { enabled: false, status: 'archive' });
          if (!archived) throw new Error('Could not archive retired agent ' + slug + '.');
          summary.archived++;
        }
      } catch (error) {
        summary.errors.push(slug + ': ' + (error instanceof Error ? error.message : String(error)));
        continue;
      }

      try {
        const workerModelRouting = await this.loadWorkerModelRouting();
        await workerModelRouting.removeBindingForDefinition(slug, row.id);
      } catch (error) {
        summary.errors.push(slug + ' worker binding: ' + (error instanceof Error ? error.message : String(error)));
      }
    }
    return summary;
  }
}

const retiredCodingManagers = new RetiredCodingManagerService();

export const retireLongTailCodingManagers = (
  slugs: readonly string[] = RETIRED_CODING_MANAGER_SLUGS,
): Promise<RetiredCodingManagerSummary> => retiredCodingManagers.retire(slugs);
