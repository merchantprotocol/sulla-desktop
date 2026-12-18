// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InputSchemaDef, ToolOperation } from '../base';
import type { ToolManifest } from '../registry';

interface BirchManifestSpec {
  shortName: string;
  description: string;
  schemaDef: InputSchemaDef;
  operation: ToolOperation;
  loader: () => Promise<unknown>;
}

/**
 * OOP factory constructing lightweight Birch tool manifests without eagerly
 * importing Desktop-only modules, Postgres, or BirchMcpClient at load time.
 * Uses template-literal naming (`birch_${shortName}`) to stay parity-safe
 * prior to sulla-tools image repinning on main.
 */
export class BirchToolManifestFactory {
  private static readonly CATEGORY = 'birch';

  private readonly accountIdField = {
    type:        'string' as const,
    optional:    true,
    description: 'Optional Birch account_id. Omit to use the active Birch account without changing it.',
  };

  buildManifests(): ToolManifest[] {
    const specs: BirchManifestSpec[] = [
      {
        shortName:   'list_accounts',
        description: 'List configured Birch Paid Ads accounts, showing account_id, label, connected status, and which account is active. Works with zero connected accounts.',
        schemaDef:   {},
        operation:   'read',
        loader:      () => import('./BirchListAccountsWorker'),
      },
      {
        shortName:   'status',
        description: 'Check live Birch Paid Ads MCP connectivity, session health, and available tool count for the active or specified Birch account.',
        schemaDef:   {
          account_id: this.accountIdField,
        },
        operation:   'read',
        loader:      () => import('./BirchStatusWorker'),
      },
      {
        shortName:   'list_tools',
        description: 'Discover available Birch Paid Ads MCP tools and input schemas for campaigns, rules, audiences, and reports. Supports optional keyword filtering and cache refresh.',
        schemaDef:   {
          account_id: this.accountIdField,
          query:      {
            type:        'string',
            optional:    true,
            description: 'Optional case-insensitive filter matched against tool name and description.',
          },
          refresh: {
            type:        'boolean',
            optional:    true,
            default:     false,
            description: 'When true, bypass the cached tool list and re-fetch tools/list from Birch MCP.',
          },
        },
        operation:   'read',
        loader:      () => import('./BirchListToolsWorker'),
      },
      {
        shortName:   'call',
        description: 'Invoke any Birch Paid Ads MCP tool (read or write: campaigns, ad sets, rules, audiences, reports) directly on the active or specified Birch account.',
        schemaDef:   {
          tool: {
            type:        'string',
            description: 'Birch MCP tool name to invoke (discover exact names with birch/list_tools).',
          },
          arguments: {
            type:        'object',
            optional:    true,
            default:     {},
            description: 'Plain JSON object of arguments for the Birch MCP tool. Defaults to {}.',
          },
          account_id: this.accountIdField,
          timeout_ms: {
            type:        'number',
            optional:    true,
            description: 'Optional request timeout in milliseconds (integer 1000-300000). Defaults to 120000 (120s).',
          },
          retry_on_rate_limit: {
            type:        'boolean',
            optional:    true,
            description: 'Optional override for bounded 429/502/503/504 retry. Omit to auto-retry only tools annotated readOnlyHint or non-destructive idempotentHint; set true to opt in or false to disable.',
          },
        },
        operation:   'execute',
        loader:      () => import('./BirchCallWorker'),
      },
    ];

    return specs.map(spec => this.createManifest(spec));
  }

  private createManifest(spec: BirchManifestSpec): ToolManifest {
    return {
      name:            `${ BirchToolManifestFactory.CATEGORY }_${ spec.shortName }`,
      category:        BirchToolManifestFactory.CATEGORY,
      description:     spec.description,
      schemaDef:       spec.schemaDef,
      operationTypes:  [spec.operation],
      executionTarget: 'desktop-local',
      loader:          spec.loader,
    };
  }
}

export const birchToolManifests: ToolManifest[] = new BirchToolManifestFactory().buildManifests();
