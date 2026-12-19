// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import yaml from 'yaml';

import { BaseTool, ToolResponse } from '../base';
import { ARTIFACT_KINDS, ArtifactKind, isArtifactKind, KIND_LAYOUTS, normalizeKind } from './types';

/**
 * Scaffold a new artifact skeleton locally with kind-appropriate starter files.
 * Does NOT touch the marketplace — pure local generator.
 */
export class MarketplaceScaffoldWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const kind = normalizeKind(input.kind) ?? (typeof input.kind === 'string' ? input.kind.trim().toLowerCase() : '');
    const slug = typeof input.slug === 'string' ? input.slug.trim() : '';
    const name = typeof input.name === 'string' ? input.name.trim() : slug;
    const description = typeof input.description === 'string' ? input.description.trim() : '';
    const memoryPack = input.memory_pack === true;
    const runtime = typeof input.runtime === 'string' ? input.runtime.trim().toLowerCase() : 'python'; // function-only
    if (kind === 'function' && !['python', 'node', 'shell'].includes(runtime)) {
      return { successBoolean: false, responseString: `Invalid function runtime "${ runtime }". Choose python or node (shell is also supported).` };
    }

    if (!isArtifactKind(kind)) {
      return { successBoolean: false, responseString: `Missing or invalid "kind". Must be one of: ${ ARTIFACT_KINDS.join(', ') }.` };
    }
    if (!slug || !/^[a-z0-9][a-z0-9-]*$/.test(slug)) {
      return { successBoolean: false, responseString: `Invalid "slug". Use kebab-case: ^[a-z0-9][a-z0-9-]*$` };
    }

    if (kind === 'agent') {
      const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
      if (await agentDefinitionService.findBySlug(slug)) {
        return { successBoolean: false, responseString: `Agent already exists in the database: ${ slug }.` };
      }
      await agentDefinitionService.create({
        slug, name, description, promptContent: '', promptFiles: {}, status: 'draft', sourceKind: 'local',
      });
      return {
        successBoolean: true,
        responseString: `Scaffolded database-backed agent/${ slug }. Edit it in the Agents area, then export its sulla/v3 manifest for marketplace packaging.`,
      };
    }

    if (memoryPack && kind !== 'skill') {
      return { successBoolean: false, responseString: '"memory_pack" is only valid when kind is "skill".' };
    }

    const files = generateSkeleton(kind, { slug, name, description, runtime, memoryPack });

    if (kind === 'files') {
      return {
        successBoolean: true,
        responseString: `Generated Files App skeleton for files/${ slug } (save into Sulla Files under Dashboards/${ slug }, Templates/${ slug }, or Documents/${ slug }):\n\n` +
          Object.entries(files).map(([filePath, content]) => `### ${ filePath }\n\`\`\`\n${ content }\`\`\``).join('\n\n'),
      };
    }

    if (kind === 'workflow') {
      const definition = yaml.parse(files['routine.yaml']);
      const { WorkflowModel } = await import('../../database/models/WorkflowModel');
      if (await WorkflowModel.findById(slug)) return { successBoolean: false, responseString: `Workflow already exists in Postgres: ${ slug }.` };
      await WorkflowModel.upsertFromDefinition(definition, { status: 'draft', changeReason: 'marketplace scaffold' });

      return { successBoolean: true, responseString: `Scaffolded database workflow/${ slug } as a draft.` };
    }

    const { LibraryDraftModel } = await import('../../database/models/LibraryDraftModel');
    const draft = await LibraryDraftModel.create({
      kind,
      slug,
      name,
      manifest_json: { metadata: { name, description, version: '1.0.0', tags: [] } },
      files_json:    files,
    });

    return {
      successBoolean: true,
      responseString: `Scaffolded database draft ${ draft.id } for ${ kind }/${ slug }. Publish the draft locally to commit it to the definition table.`,
    };
  }
}

function yamlScalar(value: string): string {
  return JSON.stringify(value);
}

export function generateSkeleton(
  kind: ArtifactKind,
  ctx: { slug: string; name: string; description: string; runtime: string; memoryPack: boolean },
): Record<string, string> {
  const now = new Date().toISOString();

  switch (kind) {
  case 'skill':
    if (ctx.memoryPack) return {
      [KIND_LAYOUTS.skill.manifest]: `---\nsullaApi: ^1.0.0\nhooks: []\nslug: ${ yamlScalar(ctx.slug) }\nname: ${ JSON.stringify(ctx.name) }\ndescription: ${ JSON.stringify(ctx.description || 'Installable subject memory and operating guidance.') }\nversion: 1.0.0\nmemory_pack: true\ntags: [memory-pack]\n---\n# ${ ctx.name }\n\n${ ctx.description || 'An installable memory pack.' }\n\n## Customize\n\nEdit the files under \`memory/\`, then increment \`memory/manifest.json\` version before syncing or publishing.\n`,
      'memory/manifest.json': JSON.stringify({ version: 1 }, null, 2) + '\n',
      [`memory/subjects/${ ctx.slug }.md`]: `---\nslug: ${ yamlScalar(ctx.slug) }\nkind: system\nname: ${ JSON.stringify(ctx.name) }\nparent: global\naliases: []\n---\n\n## Overview\n\n${ ctx.description || `${ ctx.name } knowledge supplied by an installed memory pack.` }\n`,
      [`memory/skills/${ ctx.slug }.md`]: `---\nslug: ${ yamlScalar(ctx.slug) }\nlabel: ${ JSON.stringify(`Use ${ ctx.name }`) }\ntrigger_when: ${ JSON.stringify(`When the current task needs the knowledge and instructions in ${ ctx.name }.`) }\ntrigger_actions: []\ntrigger_phrases: [${ ctx.slug }]\nscope: [${ ctx.slug }]\n---\n\n**When:** The task needs this memory pack.\n\n**Do:**\n1. Follow the pack's subject facts, rules, and current instructions.\n`,
    };
    return {
      [KIND_LAYOUTS.skill.manifest]: `---\nsullaApi: ^1.0.0\nhooks: []\n---\n# ${ ctx.name }\n\n${ ctx.description || 'One-line description of what this skill does.' }\n\n## When to use this skill\n\n- Trigger condition 1\n- Trigger condition 2\n\n## Instructions\n\nStep-by-step instructions the agent follows when this skill activates.\n`,
    };

  case 'function': {
    const ext = ctx.runtime === 'node' ? 'js' : ctx.runtime === 'shell' ? 'sh' : 'py';
    const handlerLine = ctx.runtime === 'shell' ? 'main.sh' : `main.${ ext }::handler`;
    const yaml = `apiVersion: sulla/v1
sullaApi: ^1.0.0
hooks: []
kind: Function
id: ${ yamlScalar(`function-${ ctx.slug }`) }
slug: ${ yamlScalar(ctx.slug) }
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this function does.') }
schemaversion: 1
spec:
  runtime: ${ ctx.runtime }
  entrypoint: ${ handlerLine }
  inputs:
    example:
      type: string
      description: "TODO: replace with real inputs"
      default: "hello"
      required: false
  outputs:
    result:
      type: string
      description: "TODO: replace with real outputs"
  timeout: 60s
  permissions:
    network: []
`;
    const handler = generateHandler(ctx.runtime);
    const out: Record<string, string> = {
      'function.yaml':   yaml,
      [`main.${ ext }`]: handler,
    };
    if (ctx.runtime === 'python') out['requirements.txt'] = '';
    if (ctx.runtime === 'node') out['package.json'] = JSON.stringify({ name: ctx.slug, version: '1.0.0', type: 'module' }, null, 2) + '\n';
    if (ctx.runtime === 'shell') out['packages.txt'] = '';
    return out;
  }

  case 'workflow':
    return {
      [KIND_LAYOUTS.workflow.manifest]: `sullaApi: ^1.0.0
hooks: []
id: ${ yamlScalar(ctx.slug) }
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this workflow does.') }
version: "1"
enabled: true
createdAt: "${ now }"
updatedAt: "${ now }"
nodes:
  - id: trigger-1
    type: workflow
    position: { x: 100, y: 100 }
    data:
      subtype: manual
      category: trigger
      label: Manual trigger
      config: {}
  - id: agent-1
    type: workflow
    position: { x: 400, y: 100 }
    data:
      subtype: agent
      category: agent
      label: Do the thing
      config:
        agentId: sulla-desktop
        agentName: Sulla
        additionalPrompt: "TODO: describe what this agent should do."
        orchestratorInstructions: ""
        successCriteria: ""
        completionContract: "default"
edges:
  - id: e1
    source: trigger-1
    target: agent-1
    sourceHandle: out
    targetHandle: in
    label: ""
    animated: false
viewport: { x: 0, y: 0, zoom: 1 }
`,
    };

  case 'agent':
    return {
      [KIND_LAYOUTS.agent.manifest]: `id: ${ yamlScalar(ctx.slug) }
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this agent does.') }
model: claude-sonnet-4-6
tools:
  - meta
  - browser
  - github
`,
      'soul.md': `# ${ ctx.name } — Soul\n\n${ ctx.description || "TODO: describe this agent's role, voice, and operating principles." }\n\n## Identity\n\n## Operating principles\n\n## Tools to prefer\n`,
    };

  case 'recipe':
    return {
      [KIND_LAYOUTS.recipe.manifest]: `sullaApi: ^1.0.0
hooks: []
slug: ${ yamlScalar(ctx.slug) }
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this recipe does.') }
version: "1.0.0"
publisher: ""
categories: []
icon: icon.png
compose:
  composeFile: docker-compose.yml
setup: []
commands:
  start: docker compose -f \${COMPOSE_FILE} up -d
  stop: docker compose -f \${COMPOSE_FILE} down
  status: docker compose -f \${COMPOSE_FILE} ps
extra_urls: []
`,
      'docker-compose.yml': `services:
  ${ ctx.slug }:
    image: alpine:3.20
    command: ["sh", "-c", "while true; do sleep 3600; done"]
`,
      'installation.yaml':  `slug: ${ yamlScalar(ctx.slug) }
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this recipe does.') }
version: "1.0.0"
compose:
  composeFile: docker-compose.yml
setup: []
commands:
  start: docker compose -f \${COMPOSE_FILE} up -d
  stop: docker compose -f \${COMPOSE_FILE} down
  status: docker compose -f \${COMPOSE_FILE} ps
`,
    };

  case 'integration': {
    // Integration manifest filename is slug-dependent: <slug>.v1-auth.yaml
    const authFilename = `${ ctx.slug }.v1-auth.yaml`;
    const sampleEndpoint = `${ ctx.slug === 'example' ? 'items' : 'example' }.v1.yaml`;
    return {
      'INTEGRATION.md': `# ${ ctx.name }\n\n${ ctx.description || 'TODO: describe what this integration exposes and when the agent should reach for it.' }\n\n## Auth\n\nTODO: describe the auth model users should know about (OAuth app to create, API key to generate, etc.)\n\n## Endpoints\n\nTODO: list the main endpoints and when to use each.\n`,
      [authFilename]:   `api:\n  name: ${ yamlScalar(ctx.slug) }\n  version: "1"\n  provider: ""\n  base_url: https://api.example.com\n  transport: rest\n\nauth:\n  type: apiKey      # oauth2 | apiKey | bearer\n  header: X-API-Key\n  # For oauth2 instead, set:\n  #   type: oauth2\n  #   flow: authorization_code\n  #   authorization_url: https://.../oauth/authorize\n  #   token_url: https://.../oauth/token\n  #   scopes: ["read", "write"]\n  #   pkce: true\n`,
      [sampleEndpoint]: `endpoint:\n  name: ${ yamlScalar(sampleEndpoint.replace('.v1.yaml', '')) }\n  description: "TODO"\n  path: /v1/${ sampleEndpoint.replace('.v1.yaml', '') }\n  method: GET\n  auth: required\n  # quota_cost: 1\n`,
    };
  }

  case 'files':
    return {
      [KIND_LAYOUTS.files.manifest]: `version: 1
name: ${ yamlScalar(ctx.name) }
description: ${ yamlScalar(ctx.description || 'TODO: describe what this Sulla Files App does.') }
entry: index.html
pages: []
files:
  enabled: true
  read: [".json", ".md"]
  write: [".json"]
chat:
  enabled: false
`,
      '_folder-metadata.yaml': `description: ${ yamlScalar(ctx.description || `${ ctx.name } Sulla Files App bundle.`) }\n`,
      'index.html': `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${ ctx.name }</title>
</head>
<body>
  <main>
    <h1>${ ctx.name }</h1>
    <p>${ ctx.description || 'Ready to customize.' }</p>
  </main>
</body>
</html>
`,
    };
  }
}

function generateHandler(runtime: string): string {
  if (runtime === 'node') {
    return `export async function handler(inputs) {\n  return { result: \`hello, \${ inputs.example ?? 'world' }\` };\n}\n`;
  }
  if (runtime === 'shell') {
    return `#!/usr/bin/env bash\nset -euo pipefail\ninputs=$(cat)\nname=$(echo "$inputs" | jq -r '.example // "world"')\ncat <<JSON\n{ "result": "hello, $name" }\nJSON\n`;
  }
  return `def handler(inputs: dict) -> dict:\n    name = inputs.get("example", "world")\n    return {"result": f"hello, {name}"}\n`;
}
