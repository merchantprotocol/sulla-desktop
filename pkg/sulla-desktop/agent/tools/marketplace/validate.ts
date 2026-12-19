// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import * as fs from 'fs';
import * as path from 'path';

import { FilesBundleValidator, type PackageFilesPlacementEntry } from '@pkg/main/marketplace/FilesBundleValidator';
import { FilesFolderPublishService } from '@pkg/main/marketplace/FilesFolderPublishService';
import { PACKAGE_FILES_ZIP_PREFIX } from '@pkg/main/marketplace/filesBundleTypes';

import { validateExtensionContract } from '../../extensions/manifest';
import { BaseTool, ToolResponse } from '../base';
import { ARTIFACT_KINDS, ArtifactKind, isArtifactKind, normalizeKind, SEARCHABLE_KINDS, toMarketplaceKind } from './types';

export class MarketplaceValidateWorker extends BaseTool {
  name = '';
  description = '';

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const normalized = normalizeKind(input?.kind);

    if (normalized === 'package') {
      return await this.validatePackage(input);
    }

    if (normalized === 'files') {
      return await this.validateFiles(input);
    }

    const kind = normalized ?? (typeof input?.kind === 'string' ? input.kind.trim().toLowerCase() : '');
    const slug = typeof input?.slug === 'string' ? input.slug.trim() : '';

    if (!isArtifactKind(kind)) {
      return { successBoolean: false, responseString: `Missing or invalid "kind". Must be one of: ${ SEARCHABLE_KINDS.join(', ') }.` };
    }
    if (!slug) {
      return { successBoolean: false, responseString: 'Missing required field: slug.' };
    }

    if (kind === 'agent') {
      const { agentDefinitionService } = await import('../../services/AgentDefinitionService');
      const agent = await agentDefinitionService.findBySlug(slug);

      if (!agent) return { successBoolean: false, responseString: `Agent not found in the database: ${ slug }` };
      const manifest = agentDefinitionService.toManifest(agent);
      const issues = [
        !manifest.metadata.title ? 'metadata.title is required' : '',
        !manifest.metadata.version ? 'metadata.version is required' : '',
        typeof manifest.spec.prompt !== 'string' ? 'spec.prompt must be a string' : '',
      ].filter(Boolean);

      return issues.length
        ? { successBoolean: false, responseString: `agent/${ slug } has ${ issues.length } issue(s):\n${ issues.map(issue => `  ✗ ${ issue }`).join('\n') }` }
        : { successBoolean: true, responseString: `✓ agent/${ slug } passes sulla/v3 Agent manifest validation.` };
    }

    const marketplaceKind = toMarketplaceKind(kind);

    if (!marketplaceKind) return { successBoolean: false, responseString: `Unsupported artifact kind: ${ kind }` };
    const { materializeDatabaseArtifact, readDatabaseArtifact } = await import('@pkg/main/marketplace/databaseArtifacts');
    let exported: { dir: string; cleanup: () => void } | null = null;

    try {
      exported = materializeDatabaseArtifact(await readDatabaseArtifact(marketplaceKind as any, slug));
      const names: Record<Exclude<ArtifactKind, 'agent' | 'files'>, string> = {
        skill: 'SKILL.md', workflow: 'routine.yaml', function: 'function.yaml', recipe: 'installation.yaml', integration: 'integration.yaml',
      };
      const manifestPath = path.join(exported.dir, names[kind as Exclude<ArtifactKind, 'agent' | 'files'>]);
      const manifestRaw = fs.readFileSync(manifestPath, 'utf-8');

      return this.formatValidation(kind, slug, await this.validateByKind(kind, slug, exported.dir, manifestRaw, manifestPath));
    } catch (err) {
      return { successBoolean: false, responseString: `Could not validate database artifact: ${ (err as Error).message }` };
    } finally {
      exported?.cleanup();
    }
  }

  private async validateFiles(input: any): Promise<ToolResponse> {
    const slug = this.optionalString(input?.slug);
    const targetPath = this.optionalString(input?.targetPath ?? input?.target_path);
    const sourcePath = this.optionalString(input?.sourcePath ?? input?.source_path ?? input?.folderPath ?? input?.folder_path ?? input?.path);

    if (!slug && !targetPath && !sourcePath) {
      return {
        successBoolean: false,
        responseString: 'Validating kind "files" requires targetPath (e.g. "Dashboards/my-app"), sourcePath, or slug.',
      };
    }

    const service = new FilesFolderPublishService();
    const result = await service.validateFolder({
      slug,
      targetPath,
      sourcePath,
      collectionId: this.optionalString(input?.collectionId ?? input?.collection_id),
      seedOnly:     this.optionalStringArray(input?.seedOnly ?? input?.seed_only),
      exclude:      this.optionalStringArray(input?.exclude),
    });

    if (result.ok) {
      const { prepared, excluded } = result;
      const summary = prepared.filesSummary;
      const details = [
        `${ summary.fileCount } file(s)`,
        `${ summary.totalBytes } bytes`,
        ...(summary.hasAppManifest && summary.app ? [`Files App "${ summary.app.name }" (entry: ${ summary.app.entry })`] : []),
        ...(summary.seedOnly.length > 0 ? [`seedOnly: ${ summary.seedOnly.join(', ') }`] : []),
        ...(excluded.length > 0 ? [`auto-excluded ${ excluded.length } file(s)`] : []),
      ];

      return {
        successBoolean: true,
        responseString: `✓ files/${ prepared.slug } (${ prepared.targetPath }) passes validation (${ details.join(' · ') }).`,
      };
    }

    const label = targetPath ?? sourcePath ?? slug ?? 'files';
    const issues = [
      ...result.findings.map(finding => `${ finding.path }: ${ finding.reason } (${ finding.rule }${ finding.encoded ? ` [${ finding.encoded }]` : '' })`),
      ...result.errors,
    ];

    return {
      successBoolean: false,
      responseString: `files/${ label } has ${ issues.length } issue(s):\n${ issues.map(issue => `  ✗ ${ issue }`).join('\n') }`,
    };
  }

  private async validatePackage(input: any): Promise<ToolResponse> {
    const validator = new FilesBundleValidator();
    const filesService = new FilesFolderPublishService();
    const issues: string[] = [];
    const slug = this.optionalString(input?.slug) ?? '';

    const slugCheck = validator.validateSlug(slug, 'Package slug');

    if (!slugCheck.ok) {
      issues.push(slugCheck.error);
    }

    const rawItems = Array.isArray(input?.items) ? input.items : [];

    if (rawItems.length === 0) {
      issues.push('Package must include a non-empty "items" array.');
    }

    const filesPlacements: PackageFilesPlacementEntry[] = [];
    const { readDatabaseArtifact } = await import('@pkg/main/marketplace/databaseArtifacts');

    for (let index = 0; index < rawItems.length; index++) {
      const raw = rawItems[index];
      const parsedKind = normalizeKind(raw?.kind);
      const marketplaceKind = parsedKind ? toMarketplaceKind(parsedKind) : null;

      if (!marketplaceKind || marketplaceKind === 'package') {
        issues.push(`item[${ index }]: invalid kind "${ String(raw?.kind ?? '') }" (expected one of: ${ ARTIFACT_KINDS.join(', ') }).`);
        continue;
      }

      if (marketplaceKind === 'files') {
        const result = await filesService.validateFolder({
          slug:         this.optionalString(raw?.slug),
          targetPath:   this.optionalString(raw?.targetPath ?? raw?.target_path),
          sourcePath:   this.optionalString(raw?.sourcePath ?? raw?.source_path ?? raw?.folderPath ?? raw?.folder_path ?? raw?.path),
          collectionId: this.optionalString(raw?.collectionId ?? raw?.collection_id),
          seedOnly:     this.optionalStringArray(raw?.seedOnly ?? raw?.seed_only),
          exclude:      this.optionalStringArray(raw?.exclude),
        });

        if (!result.ok) {
          for (const finding of result.findings) {
            issues.push(`item[${ index }] (files): ${ finding.path }: ${ finding.reason } (${ finding.rule })`);
          }
          for (const err of result.errors) {
            issues.push(`item[${ index }] (files): ${ err }`);
          }
        } else {
          filesPlacements.push({
            slug:         result.prepared.slug,
            targetPath:   result.prepared.targetPath,
            bundlePrefix: `${ PACKAGE_FILES_ZIP_PREFIX }${ result.prepared.slug }/`,
          });
        }
        continue;
      }

      const itemSlug = this.optionalString(raw?.slug) ?? '';
      const itemSlugCheck = validator.validateSlug(itemSlug, `item[${ index }] (${ marketplaceKind }) slug`);

      if (!itemSlugCheck.ok) {
        issues.push(itemSlugCheck.error);
        continue;
      }

      try {
        await readDatabaseArtifact(marketplaceKind, itemSlug);
      } catch (err) {
        issues.push(`item[${ index }] (${ marketplaceKind }/${ itemSlug }): ${ (err as Error).message }`);
      }
    }

    if (filesPlacements.length > 0) {
      const placementCheck = validator.validatePackageFilesPlacements(filesPlacements);

      if (!placementCheck.ok) {
        issues.push(...placementCheck.errors);
      }
    }

    if (issues.length === 0) {
      const filesCount = filesPlacements.length;
      const modeNote = filesCount > 0 ? ` · bundleMode=zip · ${ filesCount } files item(s) · where=desktop` : '';

      return {
        successBoolean: true,
        responseString: `✓ package/${ slug } passes validation (${ rawItems.length } item(s)${ modeNote }).`,
      };
    }

    return {
      successBoolean: false,
      responseString: `package/${ slug || '(unnamed)' } has ${ issues.length } issue(s):\n${ issues.map(issue => `  ✗ ${ issue }`).join('\n') }`,
    };
  }

  private optionalString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const trimmed = value.trim();

    return trimmed ? trimmed : undefined;
  }

  private optionalStringArray(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;

    return value.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean);
  }

  private formatValidation(kind: ArtifactKind, slug: string, issues: string[]): ToolResponse {
    // Filter out advisory notes (they aren't failures, just guidance).
    const errors = issues.filter(i => !i.startsWith('Note:'));
    const notes = issues.filter(i => i.startsWith('Note:'));
    const noteSection = notes.length > 0 ? `\n${ notes.map(n => `  ℹ ${ n }`).join('\n') }` : '';

    if (errors.length === 0) {
      return { successBoolean: true, responseString: `✓ ${ kind }/${ slug } passes validation.${ noteSection }` };
    }

    return {
      successBoolean: false,
      responseString: `${ kind }/${ slug } has ${ errors.length } issue(s):\n${ errors.map(i => `  ✗ ${ i }`).join('\n') }${ noteSection }`,
    };
  }

  private async validateByKind(
    kind: ArtifactKind,
    slug: string,
    dir: string,
    manifestRaw: string,
    manifestPath: string,
  ): Promise<string[]> {
    const issues: string[] = [];

    if (kind === 'skill') {
      // Standard skills open with YAML frontmatter; the heading rule applies to the body after it.
      const body = manifestRaw.replace(/^\s*---\r?\n[\s\S]*?\r?\n---\s*(?:\r?\n|$)/, '');
      const frontmatterMatch = /^\s*---\r?\n([\s\S]*?)\r?\n---/.exec(manifestRaw);

      if (frontmatterMatch) {
        try {
          const frontmatter = (await import('yaml')).parse(frontmatterMatch[1]);

          issues.push(...validateExtensionContract(frontmatter, 'SKILL.md frontmatter', 'skill'));
          if (frontmatter?.memory_pack === true) {
            const { validateMemoryPackFormat } = await import('../../memory/MemoryPackFormat');

            issues.push(...validateMemoryPackFormat(dir, slug));
          }
        } catch (err) {
          issues.push(`SKILL.md frontmatter parse error: ${ (err as Error).message }`);
        }
      } else issues.push(...validateExtensionContract({}, 'SKILL.md frontmatter'));
      if (!body.trim().startsWith('#')) issues.push('SKILL.md should start with a level-1 heading (the skill name).');
      if (manifestRaw.trim().length < 50) issues.push('SKILL.md is suspiciously short — needs trigger conditions + instructions.');

      return issues;
    }

    if (kind === 'workflow') {
      // Lightweight shape check; for full validation run `sulla meta/validate_sulla_workflow`.
      try {
        const yaml = await import('yaml');
        const parsed: any = yaml.parse(manifestRaw);

        issues.push(...validateExtensionContract(parsed, 'routine.yaml', 'workflow'));
        if (!parsed?.id) issues.push('routine.yaml: missing required key "id"');
        if (!parsed?.name) issues.push('routine.yaml: missing required key "name"');
        if (!Array.isArray(parsed?.nodes) || parsed.nodes.length === 0) issues.push('routine.yaml: "nodes" must be a non-empty array');
        if (!Array.isArray(parsed?.edges)) issues.push('routine.yaml: "edges" must be an array');
        const triggers = (parsed?.nodes || []).filter((n: any) => n?.data?.category === 'trigger');

        if (triggers.length === 0) issues.push('routine.yaml: at least one trigger node is required');
        issues.push('Note: for full schema/reachability checks, run `sulla meta/validate_sulla_workflow` against this routine.yaml.');
      } catch (err) {
        issues.push(`routine.yaml parse error: ${ (err as Error).message }`);
      }

      return issues;
    }

    if (kind === 'function') {
      let parsed: any;

      try {
        const yaml = await import('yaml');

        parsed = yaml.parse(manifestRaw);
        issues.push(...validateExtensionContract(parsed, 'function.yaml', 'function'));
      } catch (err) {
        issues.push(`function.yaml parse error: ${ (err as Error).message }`);

        return issues;
      }
      const required = ['apiVersion', 'kind', 'id', 'slug', 'spec'];

      for (const k of required) if (!parsed?.[k]) issues.push(`function.yaml: missing required key "${ k }"`);
      if (parsed?.kind && parsed.kind !== 'Function') issues.push(`function.yaml: kind must be "Function", got "${ parsed.kind }"`);
      if (parsed?.slug && parsed.slug !== slug) issues.push(`function.yaml: slug "${ parsed.slug }" must match directory name "${ slug }"`);
      const runtime = parsed?.spec?.runtime;

      if (!['python', 'node', 'shell', 'agent'].includes(runtime)) issues.push(`function.yaml: spec.runtime must be one of python|node|shell|agent (got "${ runtime }")`);
      const entrypoint = parsed?.spec?.entrypoint;

      if (!entrypoint) issues.push('function.yaml: spec.entrypoint is required');
      else {
        const file = entrypoint.split('::')[0];
        const filePath = `${ dir }/${ file }`;

        if (!fs.existsSync(filePath)) issues.push(`function.yaml: entrypoint file ${ file } does not exist on disk`);
      }

      return issues;
    }

    if (kind === 'agent') {
      let parsed: any;

      try {
        const yaml = await import('yaml');

        parsed = yaml.parse(manifestRaw);
      } catch (err) {
        issues.push(`config.yaml parse error: ${ (err as Error).message }`);

        return issues;
      }
      if (!parsed?.id) issues.push('agent config.yaml: missing required key "id"');
      if (parsed?.id && parsed.id !== slug) issues.push(`agent config.yaml: id "${ parsed.id }" must match directory name "${ slug }"`);
      if (!parsed?.name) issues.push('agent config.yaml: missing required key "name"');

      return issues;
    }

    if (kind === 'recipe') {
      let parsed: any;

      try {
        const yaml = await import('yaml');

        parsed = yaml.parse(manifestRaw);
        issues.push(...validateExtensionContract(parsed, 'recipe manifest.yaml', 'recipe'));
      } catch (err) {
        issues.push(`manifest.yaml parse error: ${ (err as Error).message }`);

        return issues;
      }
      if (!parsed?.slug) issues.push('recipe manifest.yaml: missing "slug"');
      if (!parsed?.version) issues.push('recipe manifest.yaml: missing "version"');
      const compose = `${ dir }/docker-compose.yml`;

      if (!fs.existsSync(compose)) issues.push(`recipe: docker-compose.yml is required at ${ compose }`);

      return issues;
    }

    if (kind === 'integration') {
      // 1. Validate the auth manifest (what IntegrationConfigLoader reads).
      const authFilename = path.basename(manifestPath);
      // Expect filename like "<slug>.v<N>-auth.yaml"
      const filenameMatch = /^([a-z0-9][a-z0-9-]*)\.v(\d+)-auth\.yaml$/.exec(authFilename);

      if (!filenameMatch) {
        issues.push(`integration: auth manifest "${ authFilename }" must match <slug>.v<N>-auth.yaml`);
      } else {
        const fileSlug = filenameMatch[1];

        if (fileSlug !== slug) {
          issues.push(`integration: auth file slug "${ fileSlug }" must match directory name "${ slug }"`);
        }
      }

      let parsed: any;

      try {
        const yaml = await import('yaml');

        parsed = yaml.parse(manifestRaw);
      } catch (err) {
        issues.push(`integration auth yaml parse error: ${ (err as Error).message }`);

        return issues;
      }

      // Required top-level shape per IntegrationAuthConfig.
      if (!parsed?.api) issues.push('integration auth: missing required key "api"');
      else {
        if (!parsed.api.name) issues.push('integration auth: missing "api.name"');
        if (!parsed.api.version) issues.push('integration auth: missing "api.version"');
        if (!parsed.api.base_url) issues.push('integration auth: missing "api.base_url"');
        const transport = parsed.api.transport ?? 'rest';

        if (!['rest', 'mcp'].includes(transport)) issues.push(`integration auth: api.transport must be "rest" or "mcp" (got "${ transport }")`);
      }
      if (!parsed?.auth) issues.push('integration auth: missing required key "auth"');
      else {
        const authType = parsed.auth.type;

        if (!['oauth2', 'apiKey', 'bearer'].includes(authType)) {
          issues.push(`integration auth: auth.type must be one of oauth2|apiKey|bearer (got "${ authType }")`);
        }
        if (authType === 'oauth2') {
          if (!parsed.auth.authorization_url) issues.push('integration auth: oauth2 requires auth.authorization_url');
          if (!parsed.auth.token_url) issues.push('integration auth: oauth2 requires auth.token_url');
        }
        if (authType === 'apiKey' && !parsed.auth.header) {
          issues.push('integration auth: apiKey requires auth.header (e.g. "X-API-Key")');
        }
      }

      // 2. Scan sibling *.v<N>.yaml endpoint files and validate their shape.
      const endpointPattern = /^[a-z0-9][a-z0-9-]*\.v\d+\.yaml$/;
      let entries: string[] = [];

      try { entries = fs.readdirSync(dir); } catch { /* already checked existence above */ }
      const endpointFiles = entries.filter(name => endpointPattern.test(name) && name !== authFilename);

      if (endpointFiles.length === 0) {
        issues.push('Note: no endpoint files found (pattern: <name>.v<N>.yaml). Integrations without endpoints are valid but rare.');
      }

      const yaml = await import('yaml');

      for (const ep of endpointFiles) {
        const epPath = path.join(dir, ep);
        let epParsed: any;

        try {
          epParsed = yaml.parse(fs.readFileSync(epPath, 'utf-8'));
        } catch (err) {
          issues.push(`endpoint ${ ep }: yaml parse error: ${ (err as Error).message }`);
          continue;
        }
        if (!epParsed?.endpoint) {
          issues.push(`endpoint ${ ep }: missing required key "endpoint"`);
          continue;
        }
        const ec = epParsed.endpoint;

        for (const k of ['name', 'path', 'method', 'auth']) {
          if (!ec[k]) issues.push(`endpoint ${ ep }: missing required key "endpoint.${ k }"`);
        }
        if (ec.method && !['GET', 'POST', 'PUT', 'DELETE', 'PATCH'].includes(ec.method)) {
          issues.push(`endpoint ${ ep }: endpoint.method must be GET|POST|PUT|DELETE|PATCH (got "${ ec.method }")`);
        }
        if (ec.auth && !['required', 'optional', 'none'].includes(ec.auth)) {
          issues.push(`endpoint ${ ep }: endpoint.auth must be required|optional|none (got "${ ec.auth }")`);
        }
      }

      // 3. INTEGRATION.md is optional but recommended.
      if (!fs.existsSync(path.join(dir, 'INTEGRATION.md'))) {
        issues.push('Note: INTEGRATION.md is missing. Highly recommended — agents read it to understand what the integration does.');
      }

      return issues;
    }

    return issues;
  }
}
